import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DesktopCredentialStore } from "../src/desktop/desktop-credential-store.js";
import { DesktopModelService } from "../src/desktop/desktop-model-service.js";
import { DesktopPreferences } from "../src/desktop/desktop-preferences.js";
import { buildDesktopRuntimePlan, serializeDesktopRuntimeFingerprint } from "../src/desktop/desktop-runtime-plan.js";
import { createDesktopProviderRegistryAdapter, createDesktopRuntimeResolver } from "../src/desktop/main/provider-model-adapter.js";
import { preflightProviderStream } from "../src/providers/preflight.js";
import type { ModelProfile } from "../src/providers/types.js";
import { localEndpoint } from "./helpers/custom-endpoint.js";

function desktop(context: TestContext, encrypted = true) {
  const directory = mkdtempSync(join(tmpdir(), "folioloom-endpoint-store-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "keys.json");
  const preferences = new DesktopPreferences(join(directory, "prefs.json"));
  function start() {
    const credentials = new DesktopCredentialStore({ path, secretBox: { isEncryptionAvailable: () => encrypted,
      encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
    const service = new DesktopModelService({ providers: createDesktopProviderRegistryAdapter(), preferences, credentials });
    return { credentials, service, runtime: createDesktopRuntimeResolver(preferences, credentials) };
  }
  return { start, preferences, path };
}

function profile(customBaseUrl: string): ModelProfile {
  return { providerId: "openai-compatible", modelId: "fixture-model", customBaseUrl };
}

test("desktop scopes status, discovery, probe, restart, derived and formal runtimes to the full endpoint", async context => {
  const first = await localEndpoint(context);
  const otherPort = await localEndpoint(context);
  const fixture = desktop(context);
  const { service } = fixture.start();
  const alpha = profile(first.origin + "/alpha/v1");
  const beta = profile(first.origin + "/beta/v1");
  const gamma = profile(otherPort.origin + "/alpha/v1");
  const tested = await service.testAndSave({ ...alpha, apiKey: "key-alpha" });
  assert.equal(tested.report.status, "ready", JSON.stringify(tested.report));
  assert.equal(service.customCredentialStatus({ ...alpha, customBaseUrl: alpha.customBaseUrl + "/" }), "available");
  for (const target of [beta, gamma]) {
    assert.equal(service.customCredentialStatus(target), "missing");
    await assert.rejects(service.discoverModels(target), /输入 API Key/);
    await assert.rejects(service.testAndSave(target), /输入 API Key/);
  }
  assert.equal(first.requests.length, 1);
  assert.equal(otherPort.requests.length, 0);
  assert.equal((await service.testAndSave({ ...beta, apiKey: "key-beta" })).report.status, "ready");
  const restarted = fixture.start();
  await Promise.all([restarted.service.discoverModels(alpha), restarted.service.discoverModels(beta)]);
  const active = await restarted.runtime.resolve("direct");
  assert.ok(active);
  assert.throws(() => active.createWithProfile(alpha), /endpoint/);
  await preflightProviderStream(active.streamFn);
  assert.equal((await (await active.streamFn(active.model, { messages: [] })).result()).stopReason, "stop");
  for (const call of first.requests) assert.equal(call.authorization, call.path.startsWith("/alpha/") ? "Bearer key-alpha" : "Bearer key-beta");
  const noAuth = { ...beta, apiFamily: "openai-responses" as const, noAuth: true, reasoningEffort: "low" as const };
  const before = first.requests.length;
  await restarted.service.discoverModels({ ...noAuth, apiKey: "ignore-supplied" });
  const saved = await restarted.service.testAndSave({ ...noAuth, apiKey: "ignore-supplied" });
  assert.equal(saved.report.status, "ready");
  assert.equal(saved.snapshot.providers.find(provider => provider.id === beta.providerId)?.credentialStatus, "missing");
  const anonymous = await fixture.start().runtime.resolve("direct");
  assert.ok(anonymous);
  const plan = buildDesktopRuntimePlan("fast", anonymous);
  assert.deepEqual(plan.fingerprint.primary, noAuth);
  const run = plan.runtimeSet.primary;
  await preflightProviderStream(run.streamFn);
  assert.equal((await (await run.streamFn(run.model, { messages: [] })).result()).stopReason, "stop");
  assert.deepEqual(first.requests.slice(before).map(call => call.path), ["/models", "/responses", "/models", "/responses"].map(path => "/beta/v1" + path));
  assert.ok(first.requests.slice(before).every(call => call.authorization === undefined));
  for (const call of first.requests.slice(before).filter(call => call.path.endsWith("/responses"))) {
    assert.equal((call.body.reasoning as { effort: string }).effort, "low");
  }
  assert.doesNotMatch(serializeDesktopRuntimeFingerprint(plan.fingerprint) + JSON.stringify(saved), /key-alpha|key-beta|ignore-supplied/);
  restarted.service.forgetCredential(alpha.providerId, alpha);
  assert.equal(restarted.service.customCredentialStatus(alpha), "missing");
  assert.equal(restarted.service.customCredentialStatus(beta), "available");
  assert.deepEqual(fixture.preferences.loadState().activeModelProfile, { ...noAuth, directOnly: true });
});

test("legacy ciphertext migrates once only for an already saved custom endpoint; ambiguous slots cannot bind later", context => {
  const alpha = profile("https://ONE.example:443/tenant/v1/");
  const canonical = profile("https://one.example/tenant/v1");
  const beta = profile("https://one.example/other/v1");
  for (const active of [alpha, undefined, { providerId: "openai" as const, modelId: "fixture" }]) {
    const fixture = desktop(context);
    fixture.preferences.saveState({ activeModelProfile: active });
    writeFileSync(fixture.path, JSON.stringify({ schema: "folioloom-desktop-credentials-1", credentials: {
      "openai-compatible": Buffer.from("legacy-secret").toString("base64"), openai: Buffer.from("preset-secret").toString("base64"),
    } }));
    const { credentials, service } = fixture.start();
    assert.equal(service.customCredentialStatus(beta), "missing");
    const result = credentials.read(canonical);
    assert.deepEqual(result, active === alpha ? { status: "available", credential: "legacy-secret", persistence: "encrypted" } : { status: "missing" });
    assert.equal(credentials.read("openai").status, "available");
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(fixture.path, "utf8")).credentials, "openai-compatible"), false);
    fixture.preferences.saveState({ activeModelProfile: beta });
    assert.equal(fixture.start().service.customCredentialStatus(beta), "missing");
  }
});

test("custom credentials remain session-only and isolated without system encryption", context => {
  const fixture = desktop(context, false);
  const { credentials, service } = fixture.start();
  const alpha = profile("https://one.example:8443/v1");
  credentials.save(alpha, "session-key");
  assert.equal(credentials.read(alpha).status, "available");
  assert.equal(service.customCredentialStatus(profile("https://one.example:9443/v1")), "missing");
  assert.equal(existsSync(fixture.path), false);
  assert.equal(fixture.start().service.customCredentialStatus(alpha), "missing");
});
