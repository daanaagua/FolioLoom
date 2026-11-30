import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

export async function localEndpoint(test: TestContext) {
  const requests: { path: string; authorization?: string; body: Record<string, unknown> }[] = [];
  const reply = JSON.stringify({ paragraphs: [[0, "好"]] });
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = request.url!;
    requests.push({ path, authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
    if (path.startsWith("/redirect/")) {
      response.writeHead(307, { location: path.replace("/redirect/", "/other/") }).end();
      return;
    }
    if (path.endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
      return;
    }
    const item = { type: "message", id: "msg_fixture", role: "assistant", content: [{ type: "output_text", text: reply }] };
    const events = path.endsWith("/responses") ? [
      { type: "response.created", response: { id: "resp_fixture" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: reply },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item],
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } } },
    ] : [{ choices: [{ index: 0, delta: { content: reply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }];
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  test.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}
