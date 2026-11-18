import type { Usage } from "@earendil-works/pi-ai";

type ProviderCounts = Partial<Record<"prompt_tokens" | "completion_tokens" | "total_tokens" | "reasoning_tokens" | "cached_tokens" | "cache_write_tokens", number>>;
type ChatUsage = Usage & { providerUsage?: ProviderCounts; providerUsageReconciled?: boolean };

export function providerUsageReconciled(usage: Usage): boolean {
  return (usage as ChatUsage).providerUsageReconciled !== false;
}

function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Observe the same frames Pi consumes. Keep only the last accounting fields, never streamed text. */
export class ChatUsageReceipt {
  private counts?: ProviderCounts;
  private valid = true;

  private observe(data: string): void {
    if (!data.includes('"usage"')) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    const raw = event?.usage ?? event?.choices?.[0]?.usage;
    if (!raw || typeof raw !== "object") return;
    this.valid = true;
    this.counts = {};
    const fields = {
      prompt_tokens: raw.prompt_tokens, completion_tokens: raw.completion_tokens, total_tokens: raw.total_tokens,
      reasoning_tokens: raw.completion_tokens_details?.reasoning_tokens,
      cached_tokens: raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens,
      cache_write_tokens: raw.prompt_tokens_details?.cache_write_tokens,
    };
    for (const key of Object.keys(fields) as (keyof ProviderCounts)[]) {
      if (fields[key] === undefined) continue;
      if (counter(fields[key])) this.counts[key] = fields[key];
      else this.valid = false;
    }
  }

  observeResponse(response: Response): Response {
    if (!response.ok || !response.body) return response;
    const decoder = new TextDecoder();
    let line = "";
    let data: string[] = [];
    let endedWithCR = false;
    const dispatch = () => {
      if (data.length) this.observe(data.join("\n"));
      data = [];
    };
    const consumeLine = (value: string) => {
      if (!value) dispatch();
      else if (value.startsWith("data:")) data.push(value.slice(5).replace(/^ /u, ""));
    };
    const consume = (text: string) => {
      if (!text) return;
      if (endedWithCR && text.startsWith("\n")) text = text.slice(1);
      endedWithCR = text.endsWith("\r");
      const lines = (line + text).split(/\r\n|\r|\n/u);
      line = lines.pop()!;
      for (const complete of lines) consumeLine(complete);
    };
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { consume(decoder.decode(chunk, { stream: true })); controller.enqueue(chunk); },
      flush() { consume(decoder.decode()); consumeLine(line); dispatch(); },
    }));
    return new Response(stream, { headers: response.headers, status: response.status, statusText: response.statusText });
  }

  normalize(usage: Usage): ChatUsage {
    const counts = this.counts;
    if (!counts) return { ...usage, providerUsageReconciled: false };
    const { prompt_tokens: input, completion_tokens: completion, total_tokens: total, reasoning_tokens: reasoning = 0 } = counts;
    const captured = { ...usage, providerUsage: counts };
    if (this.valid && input !== undefined && completion !== undefined
      && input === usage.input + usage.cacheRead + usage.cacheWrite && completion === usage.output
      && reasoning === (usage.reasoning ?? 0)) {
      const sum = input + completion;
      if (total === sum + reasoning && reasoning > 0) {
        return { ...captured, output: completion + reasoning, totalTokens: total, providerUsageReconciled: true };
      }
      if ((total === sum || (total === undefined && reasoning === 0)) && reasoning <= completion) {
        return { ...captured, providerUsageReconciled: true };
      }
    }
    return { ...captured, providerUsageReconciled: false };
  }
}
