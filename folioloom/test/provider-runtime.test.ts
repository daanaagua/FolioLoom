import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";

import {
  createConfiguredModel,
  createDeepSeekModel,
  createDeepSeekStreamFn,
} from "../src/agents/pi-runtime.js";
import { ChatUsageReceipt, providerUsageReconciled } from "../src/providers/chat-usage.js";
import { createProviderRuntime } from "../src/providers/runtime.js";

test("DeepSeek generation ceilings use the provider's documented token field", async () => {
  const runtime = createProviderRuntime({ providerId: "deepseek", modelId: "deepseek-flash", reasoningEffort: "high" }, "fixture-secret");
  let payload: Record<string, unknown> | undefined;
  const stream = await runtime.streamFn(runtime.model, {
    messages: [{ role: "user", content: "A deterministic wire fixture.", timestamp: 0 }],
  }, { maxTokens: 8192, onPayload(value) { payload = value as Record<string, unknown>; throw new Error("stop before network"); } });
  await stream.result();
  assert.equal(payload?.max_tokens, 8192);
  assert.equal(payload?.max_completion_tokens, undefined);
  assert.equal(payload?.reasoning_effort, "high");
});

async function qwenPayload(reasoningEffort: "off" | "on"): Promise<Record<string, unknown>> {
  const runtime = createProviderRuntime({
    providerId: "bailian",
    modelId: "qwen-plus",
    reasoningEffort,
  }, "qwen-runtime-fixture-secret");
  let captured: Record<string, unknown> | undefined;
  const stream = await runtime.streamFn(runtime.model, {
    messages: [{ role: "user", content: "Reply with a payload fixture.", timestamp: 0 }],
  }, {
    onPayload(payload) {
      captured = payload as Record<string, unknown>;
      throw new Error("stop after payload capture");
    },
  });
  await stream.result();
  if (captured === undefined) {
    throw new Error("Qwen payload was not captured");
  }
  return captured;
}

test("provider runtime maps DeepSeek raw max without serializing the credential", () => {
  const credential = "provider-runtime-fixture-secret";
  const runtime = createProviderRuntime({
    providerId: "deepseek",
    modelId: "deepseek-v4-pro",
    reasoningEffort: "max",
  }, credential);

  assert.equal(runtime.model.api, "openai-completions");
  assert.equal(runtime.model.thinkingLevelMap?.xhigh, "max");
  if (runtime.model.api !== "openai-completions") {
    throw new TypeError("expected the DeepSeek runtime to use chat completions");
  }
  const model = runtime.model as Model<"openai-completions">;
  assert.equal(model.compat?.thinkingFormat, "deepseek");
  assert.equal(model.compat?.maxTokensField, "max_tokens");
  assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, true);
  assert.equal(JSON.stringify(runtime.model).includes(credential), false);
});

test("provider runtime does not replay DeepSeek reasoning when the effort is off", () => {
  const runtime = createProviderRuntime({
    providerId: "deepseek",
    modelId: "deepseek-v4-flash",
    reasoningEffort: "off",
  }, "provider-runtime-fixture-secret");

  if (runtime.model.api !== "openai-completions") {
    throw new TypeError("expected the DeepSeek runtime to use chat completions");
  }
  const model = runtime.model as Model<"openai-completions">;
  assert.equal(model.compat?.requiresReasoningContentOnAssistantMessages, false);
  assert.equal(model.thinkingLevelMap, undefined);
});

test("provider runtime uses the OpenAI Responses API without exposing credentials", () => {
  const credential = "openai-runtime-fixture-secret";
  const runtime = createProviderRuntime({
    providerId: "openai",
    modelId: "gpt-5-mini",
    reasoningEffort: "high",
  }, credential);

  assert.equal(runtime.model.api, "openai-responses");
  assert.equal(runtime.model.baseUrl, "https://api.openai.com/v1");
  assert.equal(JSON.stringify(runtime).includes(credential), false);
});

test("Bailian runtime sends the Qwen thinking toggle without a synthetic raw effort", async () => {
  const on = await qwenPayload("on");
  const off = await qwenPayload("off");

  assert.equal(on.enable_thinking, true);
  assert.equal(off.enable_thinking, false);
  assert.equal("reasoning_effort" in on, false);
  assert.equal("reasoning_effort" in off, false);
});

test("legacy DeepSeek CLI wrappers delegate to the provider runtime", () => {
  const config = {
    provider: "deepseek",
    model: "deepseek-v4-flash",
    baseUrl: "https://example.invalid/v1",
    timeoutMs: 30_000,
    reasoningEffort: "max",
    apiKeyForRuntime: () => "legacy-wrapper-secret",
    toJSON: () => ({ apiKeyConfigured: true }),
  };

  const model = createDeepSeekModel(config);
  const streamFn = createDeepSeekStreamFn(config);

  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, "https://example.invalid/v1");
  assert.equal(model.thinkingLevelMap?.xhigh, "max");
  assert.equal(typeof streamFn, "function");
});

test("DeepSeek canonical and compatibility IDs reach the Pi wire unchanged", async () => {
  for (const modelId of ["deepseek-flash", "deepseek-v4-flash"]) {
    const runtime = createProviderRuntime({providerId: "deepseek", modelId, reasoningEffort: "high"},
      "offline-payload-fixture-secret");
    let captured: Record<string, unknown> | undefined;
    const stream = await runtime.streamFn(runtime.model, {
      messages: [{role: "user", content: "Offline payload fixture.", timestamp: 0}],
    }, {onPayload(payload) {
      captured = payload as Record<string, unknown>;
      throw new Error("stop before network dispatch");
    }});
    await stream.result();
    assert.equal(captured?.model, modelId);
    assert.equal(captured?.reasoning_effort, "high");
    assert.deepEqual(captured?.thinking, {type: "enabled"});
  }
});

test("chat usage retains provider counts and reconciles both reasoning conventions", async () => {
  const original = globalThis.fetch;
  const runtime = createProviderRuntime({ providerId: "openai-compatible", customBaseUrl: "https://fixture.invalid/v1", modelId: "route-high" }, "fixture");
  try {
    // The smaller reasoning count also fits inside completion, so only the wire total can distinguish it.
    for (const [total, reasoning, output] of [[200, 20, 100], [180, 20, 80], [600, 420, 500]]) {
      const usage = { prompt_tokens: 100, completion_tokens: 80, total_tokens: total, completion_tokens_details: { reasoning_tokens: reasoning } };
      const chunk = { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage };
      globalThis.fetch = async () => new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      const message = await (await runtime.streamFn(runtime.model, { messages: [] })).result();
      assert.equal(message.usage.output, output);
      assert.equal(message.usage.totalTokens, total);
      assert.equal((message.usage as any).providerUsage.completion_tokens, 80);
    }
  } finally { globalThis.fetch = original; }
});

test("CLI model factories honor Responses and named chat-compatible routes", () => {
  const config = {provider: "openai", model: "fixture", baseUrl: "https://fixture.invalid/v1",
    timeoutMs: 1000, reasoningEffort: "high", apiKeyForRuntime: () => "fixture", toJSON: () => ({})};
  assert.equal(createConfiguredModel(config).api, "openai-responses");
  const model = createConfiguredModel({...config, provider: "relay"});
  assert.equal(model.provider, "folioloom-openai-compatible");
  assert.equal(model.baseUrl, config.baseUrl);
  assert.equal(model.api, "openai-completions");
});

test("fragmented SSE preserves cached input and flags contradictory or missing counters", async () => {
  const base = {input: 70, cacheRead: 30, cacheWrite: 0, output: 80, reasoning: 20, totalTokens: 180,
    cost: {input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0}};
  for (const [total, expected] of [[200, true], [201, false], [undefined, false]] as const) {
    const receipt = new ChatUsageReceipt();
    const chunk = {choices: [{usage: {prompt_tokens: 100, completion_tokens: 80, total_tokens: total,
      prompt_tokens_details: {cached_tokens: 30}, completion_tokens_details:{reasoning_tokens:20}}}]};
    const bytes = new TextEncoder().encode("data: " + JSON.stringify(chunk) + "\r\n\ndata: [DONE]\n\n");
    const original = new Response(new ReadableStream({start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }}));
    assert.deepEqual(new Uint8Array(await receipt.observeResponse(original).arrayBuffer()), bytes);
    const normalized = receipt.normalize(base);
    assert.equal(providerUsageReconciled(normalized), expected);
    assert.equal(normalized.cacheRead, 30);
    if (expected) assert.equal(normalized.totalTokens, total);
  }
});
