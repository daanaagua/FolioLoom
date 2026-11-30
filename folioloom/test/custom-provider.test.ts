import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stringify } from "yaml";
import { createConfiguredModel, createConfiguredStreamFn } from "../src/agents/pi-runtime.js";
import { buildTranslationRuntimeSet, main } from "../src/cli.js";
import { loadPilotConfig } from "../src/config.js";
import { probeProviderCapabilities } from "../src/providers/capability-probe.js";
import { preflightProviderStream } from "../src/providers/preflight.js";
import { providerRegistry, validateCustomOpenAICompatibleBaseUrl } from "../src/providers/registry.js";
import { createProviderRuntime } from "../src/providers/runtime.js";
import type { ModelProfile } from "../src/providers/types.js";
import { localEndpoint } from "./helpers/custom-endpoint.js";
import { importSource } from "../src/source/source-importer.js";
import { LosslessBookStore } from "../src/storage/lossless-book-store.js";

const messages = [{ role: "user" as const, content: "fixture", timestamp: 0 }];
const factories = { createModel: createConfiguredModel, createStreamFn: createConfiguredStreamFn };

test("CLI completes and resumes a synthetic direct book over anonymous Responses without rewriting evidence", async context => {
  const server = await localEndpoint(context);
  const directory = mkdtempSync(join(tmpdir(), "folioloom-custom-book-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "sample.txt"), config = join(directory, "config.yaml"), store = join(directory, "book.db");
  writeFileSync(source, "It is good.", "utf8");
  const project = await importSource({ sourcePath: source, projectDirectory: join(directory, "project"), sourceLanguage: "en" });
  const provider = { base_url: server.origin + "/book/v1", api_family: "openai-responses", no_auth: true, models: { draft: "fixture-model" } };
  const saveConfig = () => writeFileSync(config, stringify({ llm: { active_provider: "local", providers: { local: provider } } }));
  saveConfig();
  const args = ["book", "run", "--manifest", project.manifestPath, "--store", store, "--config", config,
    "--runtime-profile-store", join(directory, "profiles.db"), "--max-attempts", "1", "--workflow", "direct"];
  await main(args);
  function evidence() {
    const database = LosslessBookStore.openReadOnly(store);
    try {
      const run = database.listTranslationRuns()[0]!;
      assert.equal(database.allWindows(run.runId).filter(window => window.status === "completed").length, 1);
      return { run, records: database.directRecords(run.runId), ledger: database.loadTokenLedgerEvents(run.runId) };
    } finally { database.close(); }
  }
  const before = evidence();
  assert.equal(server.requests.filter(call => call.path.endsWith("/responses")).length, 1);
  await main([...args, "--run", before.run.runId]);
  assert.deepEqual(evidence(), before);
  assert.equal(server.requests.filter(call => call.path.endsWith("/responses")).length, 1);
  assert.ok(server.requests.every(call => call.authorization === undefined));
  provider.api_family = "openai-chat";
  saveConfig();
  await assert.rejects(main([...args, "--run", before.run.runId]), /identity mismatch/);
});

test("YAML, discovery, preflight, streaming probe and actual Pi transport agree on each custom wire mode", async context => {
  const server = await localEndpoint(context);
  const directory = mkdtempSync(join(tmpdir(), "folioloom-custom-config-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "config.yaml");
  const settings: Partial<ModelProfile>[] = [{}, { outputTokenField: "max_tokens", reasoningEffort: "low", noAuth: true },
    { apiFamily: "openai-responses", noAuth: true }, { apiFamily: "openai-responses", reasoningEffort: "high" }];
  for (const options of settings) {
    const baseUrl = server.origin + "/tenant/v1";
    const profile: ModelProfile = { providerId: "openai-compatible", modelId: "fixture-model", customBaseUrl: baseUrl, ...options };
    writeFileSync(path, stringify({ llm: { active_provider: "local-alias", providers: { "local-alias": {
      base_url: baseUrl, api_key: "fixture-key", models: { draft: profile.modelId }, api_family: options.apiFamily,
      output_token_field: options.outputTokenField, no_auth: options.noAuth,
      request_options: { draft: { reasoning_effort: options.reasoningEffort } },
    } } } }));
    const config = loadPilotConfig(path, "draft", options.noAuth ? { openCodeAuthPath: join(directory, "must-not-read.json") } : {});
    assert.equal(config.apiKeyForRuntime(), options.noAuth ? "" : "fixture-key");
    assert.doesNotMatch(JSON.stringify(config), /fixture-key/);
    if (!Object.keys(options).length) assert.deepEqual(config.toJSON(), { provider: "local-alias", model: "fixture-model",
      baseUrl, timeoutMs: 1800000, reasoningEffort: "off", apiKeyConfigured: true });
    const { primary } = buildTranslationRuntimeSet(config, "fast", factories);
    const start = server.requests.length;
    assert.deepEqual(await providerRegistry.discoverModels({ profile, credential: "fixture-key" }), [{ id: "fixture-model", source: "live" }]);
    await preflightProviderStream(primary.streamFn);
    const report = await probeProviderCapabilities({ profile, credential: "fixture-key", workflow: "direct" });
    assert.equal(report.status, "ready", JSON.stringify(report));
    const result = await (await primary.streamFn(primary.model, { messages }, { maxTokens: 128, reasoning: "high" })).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.usage.totalTokens, 5);
    const calls = server.requests.slice(start);
    const responses = options.apiFamily === "openai-responses";
    const suffix = responses ? "/responses" : "/chat/completions";
    assert.deepEqual(calls.map(call => call.path), ["/models", "/models", suffix, suffix].map(route => "/tenant/v1" + route));
    for (const call of calls) assert.equal(call.authorization, options.noAuth ? undefined : "Bearer fixture-key");
    for (const { body } of calls.slice(2)) {
      const expected = responses ? "max_output_tokens" : options.outputTokenField ?? "max_completion_tokens";
      assert.deepEqual(Object.keys(body).filter(key => ["max_output_tokens", "max_tokens", "max_completion_tokens"].includes(key)), [expected]);
      assert.equal(body.stream, true);
      assert.equal(body.reasoning_effort, responses ? undefined : options.reasoningEffort);
      assert.equal((body.reasoning as { effort?: string } | undefined)?.effort, responses ? options.reasoningEffort : undefined);
    }
  }
});

test("custom requests never follow redirects to another tenant on the same origin", async context => {
  const server = await localEndpoint(context);
  for (const apiFamily of ["openai-chat", "openai-responses"] as const) {
    const profile: ModelProfile = { providerId: "openai-compatible", modelId: "fixture", customBaseUrl: server.origin + "/redirect", apiFamily };
    const runtime = createProviderRuntime(profile, "fixture-key");
    await assert.rejects(providerRegistry.discoverModels({ profile, credential: "fixture-key" }));
    await assert.rejects(runtime.preflight());
    assert.equal((await probeProviderCapabilities({ profile, credential: "fixture-key", workflow: "direct" })).status, "failed");
    assert.equal((await (await runtime.streamFn(runtime.model, { messages })).result()).stopReason, "error");
    assert.throws(() => createProviderRuntime(profile, "fixture-key", { trustedBaseUrl: server.origin + "/other" }), /different base URL/);
  }
  assert.equal(server.requests.length, 8);
  assert.ok(server.requests.every(call => call.path.startsWith("/redirect/") && call.authorization === "Bearer fixture-key"));
});

test("only explicitly enabled private addresses accept LAN HTTP; public endpoints cannot disable authentication", () => {
  for (const host of ["10.255.0.1", "172.16.0.1", "172.31.255.255", "192.168.7.11", "inference.local"]) {
    const url = `http://${host}:8181/tenant/v1`;
    assert.throws(() => validateCustomOpenAICompatibleBaseUrl(url));
    assert.equal(validateCustomOpenAICompatibleBaseUrl(url, { allowLanHttp: true, noAuth: true }), url);
  }
  for (const host of ["api.example", "inference.local.example", "8.8.8.8", "172.32.1.2", "169.254.169.254", "10.0.0.1.example"]) {
    assert.throws(() => validateCustomOpenAICompatibleBaseUrl(`http://${host}/v1`, { allowLanHttp: true }));
    assert.throws(() => validateCustomOpenAICompatibleBaseUrl(`https://${host}`, { noAuth: true }));
  }
  assert.throws(() => providerRegistry.resolve({ providerId: "openai", modelId: "fixture", noAuth: true }));
  assert.throws(() => createProviderRuntime({ providerId: "openai-compatible", modelId: "fixture", customBaseUrl: "http://localhost" }, ""));
});
