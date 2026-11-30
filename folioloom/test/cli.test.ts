import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { ModelProviderError } from "../src/agents/pi-runtime.js";
import { DesktopSourceService } from "../src/desktop/desktop-source-service.js";
import {
  buildCodexTranslationRuntimeSet,
  buildTranslationRuntimeSet,
  codexFilePolicyForRun,
  cliErrorPayload,
  main,
  parseArgs,
  resolveRunSelection,
  runMetadataForExecutionBackend,
} from "../src/cli.js";
import type { PilotModelConfig } from "../src/config.js";
import { BookContext } from "../src/fullbook/book-context.js";
import { planBookWindows } from "../src/fullbook/window-planner.js";
import { createKnowledgeSnapshot } from "../src/knowledge/snapshot.js";
import { RECOVERY_RULES } from "../src/recovery/registry.js";
import {
  createStoreRecoveryIncident,
  StoreRecoveryKernel,
} from "../src/recovery/recovery-engine.js";
import { auditLosslessBookStore, bookArtifactFileNames } from "../src/report.js";
import { LosslessBookStore } from "../src/storage/lossless-book-store.js";

test("CLI direct recovery requires an explicit bounded release input and supports read-only status", () => {
  const common = ["--store", "book.db", "--run", "fixture"];
  assert.equal(parseArgs(["book", "direct-recovery", "status", ...common]).command, "book-direct-recovery-status");
  assert.equal(parseArgs(["book", "direct-naming", "status", ...common]).command, "book-direct-naming-status");
  assert.throws(() => parseArgs(["book", "direct-naming", "replace", ...common]), /requires status/u);
  assert.equal(parseArgs(["book", "direct-recovery", "release", ...common, "--input", "release.json"]).command, "book-direct-recovery-release");
  assert.throws(() => parseArgs(["book", "direct-recovery", "release", ...common]), /input/u);
  assert.throws(() => parseArgs(["book", "direct-recovery", "reset", ...common]), /direct-recovery/u);
});

test("CLI exposes direct workflow without mixing legacy review policies", () => {
  const run = ["book", "run", "--manifest", "source_manifest.json", "--store", "book.db", "--config", "model.json"];
  assert.equal(parseArgs([...run, "--workflow", "direct"]).workflow, "direct");
  assert.equal(parseArgs([...run, "--workflow", "direct", "--naming-reference", "names.json"]).namingReference, resolve("names.json"));
  assert.throws(() => parseArgs([...run, "--workflow", "supervised", "--naming-reference", "names.json"]), /naming-reference/u);
  assert.equal(parseArgs([...run, "--workflow", "supervised"]).workflow, "supervised");
  assert.throws(() => parseArgs([...run, "--workflow", "direct", "--supervisor", "bounded"]), /direct workflow/u);
  assert.throws(() => parseArgs([...run, "--workflow", "other"]), /workflow/u);
});

test("CLI source planning requires native complete chapter review", () => {
  const run = ["book", "run", "--manifest", "source_manifest.json", "--store", "book.db", "--config", "model.json"];
  assert.equal(parseArgs([...run, "--planning-mode", "source"]).planningMode, "source");
  assert.equal(parseArgs([...run, "--planning-mode", "source"]).chapterReviewMode, "bounded");
  assert.throws(() => parseArgs([...run, "--planning-mode", "source", "--chapter-review", "off"]), /source planning/u);
  assert.throws(() => parseArgs([...run, "--planning-mode", "source", "--supervisor", "off"]), /source planning/u);
  assert.throws(() => parseArgs([...run, "--planning-mode", "unknown"]), /planning-mode/u);
});

test("CLI chapter review is explicit, bounded, and native-supervisor only", () => {
  const run = ["book", "run", "--manifest", "source_manifest.json", "--store", "book.db", "--config", "model.json"];
  assert.equal(parseArgs(run).chapterReviewMode, undefined);
  assert.equal(parseArgs([...run, "--chapter-review", "bounded"]).chapterReviewMode, "bounded");
  assert.equal(parseArgs([...run, "--chapter-review", "off"]).chapterReviewMode, "off");
  assert.throws(() => parseArgs([...run, "--chapter-review", "unlimited"]), /chapter-review/u);
  assert.throws(() => parseArgs([...run, "--chapter-review", "bounded", "--supervisor", "off"]), /chapter review/u);
});

test("CLI accepts explicit delivery policies without changing defaults on resume", () => {
  const run = ["book", "run", "--manifest", "source_manifest.json", "--store", "book.db", "--config", "model.json"];
  assert.equal(parseArgs(run).deliveryMode, undefined);
  for (const mode of ["standard", "strict"]) {
    assert.equal(parseArgs([...run, "--delivery-mode", mode]).deliveryMode, mode);
    assert.equal(parseArgs(["book", "export", "--store", "book.db", "--output", "exports", "--delivery-mode", mode]).deliveryMode, mode);
  }
  assert.throws(() => parseArgs([...run, "--delivery-mode", "unchecked"]), /delivery-mode/u);
});

test("CLI exposes a stable provider failure code without request content", () => {
  assert.deepEqual(
    cliErrorPayload(new ModelProviderError(
      "model provider error: Connection error.",
      "busy",
      true,
    )),
    {
      schema: "v5-book-cli-error-1",
      code: "PROVIDER_BUSY",
      message: "model provider error: Connection error.",
      retryable: true,
    },
  );
});

function sourceManifest(source: string): string {
  const directory = mkdtempSync(join(tmpdir(), "v5-cli-doctor-"));
  const payload = Buffer.from(source, "utf8");
  const hash = createHash("sha256").update(payload).digest("hex");
  writeFileSync(join(directory, "original.txt"), payload);
  writeFileSync(join(directory, "source.txt"), payload);
  const manifest = join(directory, "source_manifest.json");
  writeFileSync(manifest, JSON.stringify({
    schema_version: "v5-source-ledger-1",
    coordinate_unit: "unicode_scalar",
    raw_path: "original.txt",
    raw_size: payload.length,
    raw_sha256: hash,
    source_format: ".txt",
    encoding: "utf-8",
    extractor: "plain-text-v1",
    canonical_path: "source.txt",
    canonical_chars: [...source].length,
    canonical_sha256: hash,
    canonical_segments: [{
      canonical_start: 0,
      canonical_end: [...source].length,
      origin_kind: "decoded_bytes",
      origin_ref: "original.txt",
      raw_start: 0,
      raw_end: payload.length,
      transformation: "decode+newline-normalize",
    }],
    excluded_raw_ranges: [],
  }), "utf8");
  return manifest;
}

function auditStore(manifestPath: string, runId = "run-audit"): string {
  const storePath = join(dirname(manifestPath), "book.db");
  const context = BookContext.openLossless({ manifestPath });
  const store = new LosslessBookStore(storePath);
  try {
    store.registerSource(context.certifiedSource!);
    store.replaceDerivedPlan(context.sourceLedger.sourceVersion, {
      annotations: context.annotations,
      blocks: context.losslessBlocks,
    });
    const initialSnapshot = createKnowledgeSnapshot(runId, []);
    store.createTranslationRun({
      runId,
      sourceVersion: context.sourceLedger.sourceVersion,
      protocolVersion: "lossless-v5-1",
      modelId: "test-model",
      initialSnapshotId: initialSnapshot.id,
      initialSnapshot,
      metadata: { fixture: true },
    });
    store.initializeWindowPlan(runId, planBookWindows(context.losslessBlocks, {
      protocolVersion: "lossless-v5-1",
    }));
  } finally {
    store.close();
    context.close();
  }
  return storePath;
}

function addRun(
  storePath: string,
  manifestPath: string,
  runId: string,
  metadata?: unknown,
): void {
  const context = BookContext.openLossless({ manifestPath });
  const store = new LosslessBookStore(storePath);
  try {
    store.registerSource(context.certifiedSource!);
    store.replaceDerivedPlan(context.sourceLedger.sourceVersion, {
      annotations: context.annotations,
      blocks: context.losslessBlocks,
    });
    const initialSnapshot = createKnowledgeSnapshot(runId, []);
    store.createTranslationRun({
      runId,
      sourceVersion: context.sourceLedger.sourceVersion,
      protocolVersion: "lossless-v5-1",
      modelId: "test-model",
      initialSnapshotId: initialSnapshot.id,
      initialSnapshot,
      ...(metadata === undefined ? {} : { metadata }),
    });
    store.initializeWindowPlan(runId, planBookWindows(context.losslessBlocks, {
      protocolVersion: "lossless-v5-1",
    }));
  } finally {
    store.close();
    context.close();
  }
}

test("CLI parses lossless doctor without model configuration", () => {
  assert.deepEqual(parseArgs([
    "book", "doctor", "--manifest", "source_manifest.json",
  ]), {
    command: "book-doctor",
    manifest: resolve("source_manifest.json"),
  });
});

test("CLI parses lossless audit without model configuration", () => {
  assert.deepEqual(parseArgs([
    "book", "audit", "--store", "book.db", "--run", "run-1",
  ]), {
    command: "book-audit",
    store: resolve("book.db"),
    runId: "run-1",
  });
});

test("CLI parses formal lossless run and optional run selection", () => {
  const run = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--v4-db", "legacy.db",
    "--store", "state.db",
    "--config", "config.yaml",
    "--run", "run-1",
    "--max-windows", "3",
  ]);
  assert.equal(run.command, "book-run");
  assert.equal(run.manifest, resolve("source_manifest.json"));
  assert.equal(run.legacyV4Db, resolve("legacy.db"));
  assert.equal(run.store, resolve("state.db"));
  assert.equal(run.runId, "run-1");
  assert.equal(run.maxWindows, 3);
  assert.equal(parseArgs([
    "book", "status", "--store", "state.db", "--run", "run-1",
  ]).runId, "run-1");
  assert.equal(parseArgs([
    "book", "export", "--store", "state.db", "--output", "out", "--run", "run-1",
  ]).runId, "run-1");
});

test("CLI parses and validates dual-runtime book-run controls", () => {
  const fast = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--run-mode", "fast",
    "--max-in-flight-tokens", "12000",
  ]);
  assert.equal(fast.command, "book-run");
  assert.equal(fast.runMode, "fast");
  assert.equal(fast.maxInFlightTokens, 12_000);
  const quality = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
  ]);
  assert.equal(quality.runMode, "quality");
  assert.throws(
    () => parseArgs([
      "book", "run", "--manifest", "source_manifest.json", "--store", "state.db",
      "--config", "config.yaml", "--run-mode", "turbo",
    ]),
    /--run-mode must be quality or fast/i,
  );
  assert.throws(
    () => parseArgs([
      "book", "run", "--manifest", "source_manifest.json", "--store", "state.db",
      "--config", "config.yaml", "--max-in-flight-tokens", "0",
    ]),
    /--max-in-flight-tokens must be a positive integer/i,
  );
});

test("book run accepts optimization profile and scheduler mode", () => {
  const parsed = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--optimization-profile", "balanced",
    "--scheduler-mode", "active",
    "--runtime-profile-store", "profiles.db",
  ]);

  assert.equal(parsed.optimizationProfile, "balanced");
  assert.equal(parsed.schedulerMode, "active");
  assert.equal(parsed.runtimeProfileStore, resolve("profiles.db"));
});

test("CLI parses native source import for a file-backed project", () => {
  assert.deepEqual(parseArgs([
    "book", "import",
    "--source", "Book of the New Sun.docx",
    "--project", "projects/new-sun",
    "--source-language", "en",
  ]), {
    command: "book-import",
    source: resolve("Book of the New Sun.docx"),
    project: resolve("projects/new-sun"),
    sourceLanguage: "en",
  });
});

test("native book import creates a certified project without the Python control path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v5-cli-import-"));
  const source = join(directory, "source.txt");
  const project = join(directory, "project");
  const raw = Buffer.from("A complete source paragraph.\r\n\r\nA second paragraph. 😀", "utf8");
  writeFileSync(source, raw);
  const originalLog = console.log;
  let output = "";
  console.log = (value?: unknown) => {
    output += String(value ?? "");
  };
  try {
    await main([
      "book", "import",
      "--source", source,
      "--project", project,
      "--source-language", "en",
    ]);
    const result = JSON.parse(output);
    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    const canonical = raw.toString("utf8").replaceAll("\r\n", "\n");
    assert.equal(manifest.schema_version, "v5-source-ledger-1");
    assert.equal(manifest.coordinate_unit, "unicode_scalar");
    assert.equal(manifest.raw_path, "source/original.txt");
    assert.deepEqual(readFileSync(join(project, manifest.raw_path)), raw);
    assert.equal(manifest.raw_sha256, createHash("sha256").update(raw).digest("hex"));
    assert.equal(manifest.canonical_path, "source.txt");
    assert.equal(readFileSync(join(project, manifest.canonical_path), "utf8"), canonical);
    assert.equal(manifest.canonical_chars, [...canonical].length);
    assert.equal(result.canonicalChars, manifest.canonical_chars);
    assert.equal(manifest.canonical_sha256, createHash("sha256").update(canonical).digest("hex"));
    assert.equal(manifest.source_scope.path, "source_scope.json");
    assert.equal(manifest.source_scope.sha256, createHash("sha256").update(readFileSync(join(project, manifest.source_scope.path))).digest("hex"));
    const desktop = new DesktopSourceService({ projectsRoot: join(directory, "desktop") });
    const imported = await desktop.importSource({ sourcePath: source, sourceLanguage: "en" });
    assert.equal(imported.status, "ready");
    assert.deepEqual(JSON.parse(readFileSync(imported.manifestPath, "utf8")), manifest);
  } finally {
    console.log = originalLog;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("book run parses a config-free single Codex worker", () => {
  const parsed = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--worker", "codex",
    "--codex-model", "gpt-test",
    "--codex-context-window", "200000",
    "--codex-max-output-tokens", "24000",
    "--codex-executable", "C:\\tools\\codex.exe",
  ]);

  assert.equal(parsed.worker, "codex");
  assert.equal(parsed.config, undefined);
  assert.equal(parsed.codexModel, "gpt-test");
  assert.equal(parsed.codexContextWindow, 200_000);
  assert.equal(parsed.codexMaxOutputTokens, 24_000);
  assert.equal(parsed.codexExecutable, resolve("C:\\tools\\codex.exe"));
  assert.equal(parsed.maxConcurrency, 1);
});

test("Codex worker parsing rejects ambiguous backends and non-sequential execution", () => {
  const base = [
    "book", "run", "--manifest", "source_manifest.json", "--store", "state.db",
    "--worker", "codex",
  ];
  assert.throws(
    () => parseArgs([...base]),
    /--codex-model is required/u,
  );
  assert.throws(
    () => parseArgs([...base, "--codex-model", "gpt-test", "--config", "config.yaml"]),
    /--worker codex cannot be combined with --config/u,
  );
  assert.throws(
    () => parseArgs([
      ...base, "--codex-model", "gpt-test", "--opencode-auth", "auth.json",
    ]),
    /--worker codex cannot be combined with --opencode-auth/u,
  );
  assert.throws(
    () => parseArgs([
      ...base, "--codex-model", "gpt-test", "--max-concurrency", "2",
    ]),
    /Codex worker requires --max-concurrency 1/u,
  );
  assert.throws(
    () => parseArgs([
      ...base, "--codex-model", "gpt-test", "--run-mode", "fast",
    ]),
    /Codex worker currently supports only quality run mode/u,
  );
  assert.throws(
    () => parseArgs([
      "book", "run", "--manifest", "source_manifest.json", "--store", "state.db",
      "--config", "config.yaml", "--codex-model", "gpt-test",
    ]),
    /--codex-model requires --worker codex/u,
  );
});

test("execution backend metadata prevents provider and Codex runs from mixing", () => {
  assert.deepEqual(
    runMetadataForExecutionBackend({ fixture: true }, "codex-exec", false),
    { fixture: true, executionBackend: "codex-exec" },
  );
  assert.throws(
    () => runMetadataForExecutionBackend({ fixture: true }, "codex-exec", true),
    /cannot resume a provider run with the Codex worker/u,
  );
  assert.throws(
    () => runMetadataForExecutionBackend(
      { executionBackend: "codex-exec" },
      "provider-api",
      true,
    ),
    /requires --worker codex/u,
  );
});

test("new Codex runs opt into file policy while legacy resumes preserve old behavior", () => {
  assert.deepEqual(codexFilePolicyForRun({ fixture: true }, false), {
    metadata: { fixture: true, codexExecutionPolicy: "codex-file-v1" },
    executionPolicy: "codex-file-v1",
  });
  assert.deepEqual(codexFilePolicyForRun({
    fixture: true,
    executionBackend: "codex-exec",
  }, true), {
    metadata: { fixture: true, executionBackend: "codex-exec" },
  });
  assert.deepEqual(codexFilePolicyForRun({
    executionBackend: "codex-exec",
    codexExecutionPolicy: "codex-file-v1",
  }, true), {
    metadata: {
      executionBackend: "codex-exec",
      codexExecutionPolicy: "codex-file-v1",
    },
    executionPolicy: "codex-file-v1",
  });
  assert.throws(
    () => codexFilePolicyForRun({ codexExecutionPolicy: "future-policy" }, true),
    /unsupported Codex execution policy/u,
  );

  const runtimeSet = buildCodexTranslationRuntimeSet({
    modelId: "gpt-test",
    executionPolicy: "codex-file-v1",
  }, () => ({
    model: {
      id: "gpt-test",
      provider: "codex-cli",
      contextWindow: 256_000,
      maxTokens: 32_768,
    } as never,
    streamFn: (() => undefined) as never,
  }));
  assert.equal(runtimeSet.primary.executionPolicy, "codex-file-v1");
  assert.equal(runtimeSet.escalation.executionPolicy, "codex-file-v1");
});

test("book run wires one injected Codex runtime without constructing an API provider", async () => {
  const manifest = sourceManifest("Gregor woke from uneasy dreams.");
  const storePath = join(dirname(manifest), "codex-worker.db");
  let apiProviderConstructions = 0;
  let codexOptions: Record<string, unknown> | undefined;
  let received: Record<string, unknown> | undefined;
  const originalLog = console.log;
  console.log = () => undefined;
  try {
    await main([
      "book", "run",
      "--manifest", manifest,
      "--store", storePath,
      "--worker", "codex",
      "--codex-model", "gpt-test",
    ], {
      createModel: (() => {
        apiProviderConstructions += 1;
        throw new Error("API provider must not be constructed");
      }) as never,
      createCodexRuntime: ((options: Record<string, unknown>) => {
        codexOptions = options;
        const model = {
          id: "gpt-test",
          provider: "codex-cli",
          contextWindow: 256_000,
          maxTokens: 32_768,
        };
        const streamFn = () => {
          throw new Error("stream is not used by this wiring test");
        };
        return { model, streamFn };
      }) as never,
      runBook: (async (options: unknown) => {
        received = options as Record<string, unknown>;
        return { artifacts: null } as never;
      }) as never,
    });
  } finally {
    console.log = originalLog;
  }

  assert.equal(apiProviderConstructions, 0);
  assert.equal(codexOptions?.modelId, "gpt-test");
  assert.equal(received?.maxConcurrency, 1);
  const runtimeSet = received?.runtimeSet as {
    primary?: {
      effort?: string;
      thinkingLevel?: string;
      executionPolicy?: string;
      model?: { id?: string };
    };
    escalation?: unknown;
  };
  assert.equal(runtimeSet.primary?.model?.id, "gpt-test");
  assert.equal(runtimeSet.primary?.effort, "high");
  assert.equal(runtimeSet.primary?.thinkingLevel, "high");
  assert.equal(runtimeSet.primary?.executionPolicy, "codex-file-v1");
  assert.equal(runtimeSet.primary, runtimeSet.escalation);
  const runMeta = received?.runMeta as { modelId?: string; metadata?: Record<string, unknown> };
  assert.equal(runMeta.modelId, "gpt-test");
  assert.equal(runMeta.metadata?.executionBackend, "codex-exec");
  assert.equal(runMeta.metadata?.codexExecutionPolicy, "codex-file-v1");
});

test("legacy quality mode maps to balanced when no profile is supplied", () => {
  const parsed = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
  ]);

  assert.equal(parsed.runMode, "quality");
  assert.equal(parsed.optimizationProfile, "balanced");
  assert.equal(parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--run-mode", "quality",
    "--optimization-profile", "economy",
  ]).optimizationProfile, "economy");
  assert.throws(
    () => parseArgs([
      "book", "run",
      "--manifest", "source_manifest.json",
      "--store", "state.db",
      "--config", "config.yaml",
      "--run-mode", "quality",
      "--optimization-profile", "speed",
    ]),
    /optimization profile speed conflicts with run mode quality/u,
  );
});

test("dual runtime keeps quality effort and creates a non-thinking fast primary", () => {
  const source: PilotModelConfig = {
    provider: "deepseek",
    model: "deepseek-v4-flash",
    baseUrl: "https://example.invalid/v1",
    timeoutMs: 1_000,
    reasoningEffort: "high",
    apiKeyForRuntime: () => "test-only-key",
    toJSON: () => ({ apiKeyConfigured: true }),
  };
  const createdEfforts: string[] = [];
  const factories = {
    createModel: (config: PilotModelConfig) => {
      createdEfforts.push(config.reasoningEffort);
      return { id: source.model } as never;
    },
    createStreamFn: () => (() => {
      throw new Error("stream is not used by this unit test");
    }) as never,
  };
  const fast = buildTranslationRuntimeSet(source, "fast", factories);
  assert.deepEqual(
    createdEfforts,
    ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(fast.mode, "fast");
  assert.equal(fast.primary.effort, "off");
  assert.equal(fast.primary.thinkingLevel, "off");
  assert.equal(fast.escalation.effort, "high");
  assert.equal(fast.escalation.thinkingLevel, "high");
  assert.equal(source.reasoningEffort, "high");

  createdEfforts.length = 0;
  const quality = buildTranslationRuntimeSet(source, "quality", factories);
  assert.deepEqual(
    createdEfforts,
    ["high"],
  );
  assert.equal(quality.mode, "quality");
  assert.equal(quality.primary, quality.escalation);
  assert.equal(quality.primary.effort, "high");
  assert.deepEqual(
    quality.variants?.map((candidate) => candidate.effort),
    ["high"],
  );
});

test("book run passes the selected runtime set and in-flight token cap to the runner", async () => {
  const manifest = sourceManifest("Runtime wiring source.");
  const storePath = join(dirname(manifest), "runtime-wiring.db");
  const runtimeProfileStorePath = join(
    dirname(manifest),
    "runtime-profiles.db",
  );
  const configPath = resolve("test/fixtures/config.yaml");
  const createdEfforts: string[] = [];
  let received: Record<string, unknown> | undefined;
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main([
      "book", "run",
      "--manifest", manifest,
      "--store", storePath,
      "--config", configPath,
      "--optimization-profile", "speed",
      "--scheduler-mode", "active",
      "--runtime-profile-store", runtimeProfileStorePath,
      "--max-in-flight-tokens", "4096",
    ], {
      createModel: (config: PilotModelConfig) => {
        createdEfforts.push(config.reasoningEffort);
        return { id: config.model } as never;
      },
      createStreamFn: () => (() => {
        throw new Error("stream is not used by this wiring test");
      }) as never,
      runBook: (async (options: unknown) => {
        received = options as Record<string, unknown>;
        return { artifacts: null } as never;
      }) as never,
    });
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual(
    createdEfforts,
    ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(received?.maxInFlightTokens, 4_096);
  assert.equal(received?.optimizationProfile, "speed");
  assert.equal(received?.schedulerMode, "active");
  const runtimeSet = received?.runtimeSet as {
    mode?: string;
    primary?: { effort?: string; thinkingLevel?: string; model?: { id?: string } };
    escalation?: { effort?: string; thinkingLevel?: string; model?: { id?: string } };
  };
  assert.equal(runtimeSet.mode, "fast");
  assert.equal(runtimeSet.primary?.effort, "off");
  assert.equal(runtimeSet.primary?.thinkingLevel, "off");
  assert.equal(runtimeSet.primary?.model?.id, "deepseek-v4-flash");
  assert.equal(runtimeSet.escalation?.effort, "high");
  assert.equal(runtimeSet.escalation?.thinkingLevel, "high");
  assert.equal(runtimeSet.escalation?.model?.id, "deepseek-v4-flash");
  assert.equal(output.join("\n").includes("secret-test-key"), false);
});

test("CLI parses a style profile and a bounded style prompt for book run", () => {
  const run = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--style-profile", "style.yaml",
    "--prompt", "对白避免网络流行语",
  ]);
  assert.equal(run.command, "book-run");
  assert.equal(run.styleProfile, resolve("style.yaml"));
  assert.equal(run.prompt, "对白避免网络流行语");
});

test("CLI parses a JSON glossary for lossless doctor and book run", () => {
  const doctor = parseArgs([
    "book", "doctor", "--manifest", "source_manifest.json", "--glossary", "terms.json",
  ]);
  assert.equal(doctor.command, "book-doctor");
  assert.equal(doctor.glossary, resolve("terms.json"));
  const run = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--glossary", "terms.json",
  ]);
  assert.equal(run.command, "book-run");
  assert.equal(run.glossary, resolve("terms.json"));
});

test("CLI parses book recover with a strict structured incident", () => {
  assert.deepEqual(parseArgs([
    "book", "recover", "--store", "state.db", "--run", "run-1",
    "--incident", "RUNNING_AFTER_CRASH",
  ]), {
    command: "book-recover",
    store: resolve("state.db"),
    runId: "run-1",
    incidentCode: "RUNNING_AFTER_CRASH",
  });
  assert.throws(
    () => parseArgs(["book", "recover", "--store", "state.db", "--run", "run-1"]),
    /missing --incident/,
  );
  assert.throws(
    () => parseArgs([
      "book", "recover", "--store", "state.db", "--run", "run-1",
      "--incident", "NOT_REGISTERED",
    ]),
    /unknown recovery incident code/i,
  );
  assert.throws(
    () => parseArgs([
      "book", "recover", "--store", "state.db", "--run", "run-1",
      "--incident", "RUNNING_AFTER_CRASH", "--db", "source.db",
    ]),
    /unknown flag for book recover: --db/,
  );
  assert.throws(
    () => parseArgs([
      "book", "recover", "--store", "state.db", "--run", "run-1",
      "--incident", "SOURCE_SPAN_GAP",
    ]),
    /--manifest is required for SOURCE_SPAN_GAP recovery/,
  );
  assert.equal(parseArgs([
    "book", "recover", "--store", "state.db", "--run", "run-1",
    "--incident", "SOURCE_SPAN_GAP", "--manifest", "source.json",
  ]).manifest, resolve("source.json"));
});

test("CLI rejects duplicate, missing-value, and unknown flags", () => {
  assert.throws(
    () => parseArgs([
      "book", "doctor", "--manifest", "one.json", "--manifest", "two.json",
    ]),
    /duplicate flag: --manifest/,
  );
  assert.throws(
    () => parseArgs(["book", "doctor", "--manifest"]),
    /missing value for --manifest/,
  );
  assert.throws(
    () => parseArgs(["book", "doctor", "--manifest", "source.json", "--config", "x"]),
    /unknown flag for book doctor: --config/,
  );
});

test("legacy preview parsing remains compatible", () => {
  const preview = parseArgs([
    "preview", "--db", "source.db", "--config", "config.yaml",
    "--output", "out", "--global-index", "3-4", "--preflight-only",
  ]);
  assert.equal(preview.command, "preview");
  assert.deepEqual(preview.globalIndexes, [3, 4]);
  assert.equal(preview.preflightOnly, true);
});

test("run omission creates with zero, resumes one unfinished run, and rejects many", () => {
  const manifest = sourceManifest("Selection source.");
  const storePath = join(dirname(manifest), "selection.db");
  let store = new LosslessBookStore(storePath);
  assert.equal(resolveRunSelection(store, undefined, "run"), undefined);
  assert.throws(
    () => resolveRunSelection(store, undefined, "read"),
    /requires --run when the store contains 0 candidate runs/,
  );
  store.close();

  addRun(storePath, manifest, "run-one");
  store = new LosslessBookStore(storePath);
  assert.equal(resolveRunSelection(store, undefined, "run"), "run-one");
  assert.equal(resolveRunSelection(store, undefined, "read"), "run-one");
  store.close();

  addRun(storePath, manifest, "run-two");
  store = new LosslessBookStore(storePath);
  assert.throws(
    () => resolveRunSelection(store, undefined, "run"),
    /multiple unfinished runs.*--run/,
  );
  assert.throws(
    () => resolveRunSelection(store, undefined, "read"),
    /requires --run when the store contains 2 candidate runs/,
  );
  assert.equal(resolveRunSelection(store, "run-two", "read"), "run-two");
  store.close();
});

test("incomplete book artifacts use explicit partial names", () => {
  const partial = bookArtifactFileNames(false);
  assert.ok(Object.values(partial).every((name) => name.startsWith("folioloom_book_")));
  assert.ok(Object.values(partial).every((name) => name.includes(".partial.")));
  const complete = bookArtifactFileNames(true);
  assert.ok(Object.values(complete).every((name) => name.startsWith("folioloom_book_")));
  assert.ok(Object.values(complete).every((name) => !name.includes(".partial.")));
});

test("book doctor audits the lossless pipeline without constructing a provider", async () => {
  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main(["book", "doctor", "--manifest", sourceManifest("Alpha.\n\nBeta.")], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("provider must not be constructed");
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const report = JSON.parse(output.at(-1) ?? "") as Record<string, unknown>;
  assert.equal(report.schema, "v5-book-doctor-1");
  assert.equal(report.sourceChars, 13);
  assert.equal(report.coveredChars, 13);
  assert.deepEqual(report.incidentCodes, []);
  assert.equal(report.modelCallsAllowed, false);
  assert.deepEqual(report.sourceAnomalies, {
    schema: "v5-source-anomaly-1",
    counts: {
      CONTROL_CHARACTER: 0,
      EXTREME_LONG_LINE: 0,
      REPEATED_FRONTMATTER_LINE: 0,
      REPLACEMENT_CHARACTER: 0,
      SPACED_HYPHENATION: 0,
    },
    findings: [],
  });
  assert.ok(Number(report.blockCount) > 0);
  assert.ok(Number(report.windowCount) > 0);
});

test("book doctor returns deterministic glossary evidence without constructing a provider", async () => {
  const manifest = sourceManifest("Typhon watched.");
  const glossaryPath = join(dirname(manifest), "glossary.json");
  writeFileSync(glossaryPath, JSON.stringify({ Typhon: "提丰" }), "utf8");
  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main(["book", "doctor", "--manifest", manifest, "--glossary", glossaryPath], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("provider must not be constructed");
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const report = JSON.parse(output.at(-1) ?? "") as {
    glossary?: { matchedTerms?: number; terms?: Array<{ source: string; occurrenceCount: number }> };
  };
  assert.equal(report.glossary?.matchedTerms, 1);
  assert.deepEqual(report.glossary?.terms, [{
    source: "Typhon",
    target: "提丰",
    policy: "preferred",
    forms: ["Typhon"],
    occurrenceCount: 1,
    globalIndexes: [0],
    unmatchedForms: [],
  }]);
});

test("book run rejects a malformed glossary before constructing a provider", async () => {
  const manifest = sourceManifest("Typhon watched.");
  const directory = dirname(manifest);
  const glossaryPath = join(directory, "glossary.json");
  writeFileSync(glossaryPath, JSON.stringify({ schema: "folioloom-glossary-1", terms: "bad" }), "utf8");
  let providerConstructions = 0;
  await assert.rejects(
    main([
      "book", "run",
      "--manifest", manifest,
      "--store", join(directory, "book.db"),
      "--config", join(directory, "missing-config.yaml"),
      "--glossary", glossaryPath,
    ], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("provider must not be constructed");
      },
    }),
    /glossary\.terms must be an array/i,
  );
  assert.equal(providerConstructions, 0);
});

test("book run refuses to resume with a missing or changed glossary before constructing a provider", async () => {
  const manifest = sourceManifest("Typhon watched.");
  const directory = dirname(manifest);
  const storePath = join(directory, "resume.db");
  const glossaryPath = join(directory, "glossary.json");
  writeFileSync(glossaryPath, JSON.stringify({ Typhon: "提丰" }), "utf8");
  addRun(storePath, manifest, "run-missing-glossary", { glossaryHash: "known" });
  addRun(storePath, manifest, "run-changed-glossary", { glossaryHash: "different" });
  let providerConstructions = 0;
  const dependencies = {
    createModel: () => {
      providerConstructions += 1;
      throw new Error("provider must not be constructed");
    },
  };
  await assert.rejects(
    main([
      "book", "run", "--manifest", manifest, "--store", storePath,
      "--config", join(directory, "missing-config.yaml"), "--run", "run-missing-glossary",
    ], dependencies),
    /requires the same --glossary/i,
  );
  await assert.rejects(
    main([
      "book", "run", "--manifest", manifest, "--store", storePath,
      "--config", join(directory, "missing-config.yaml"), "--run", "run-changed-glossary",
      "--glossary", glossaryPath,
    ], dependencies),
    /requires the same glossary content/i,
  );
  assert.equal(providerConstructions, 0);
});

test("book run validates a style profile before constructing a provider", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v5-cli-style-"));
  const styleProfile = join(directory, "style.yaml");
  writeFileSync(styleProfile, "style:\n  unsupported: no\n", "utf8");
  let providerConstructions = 0;
  await assert.rejects(
    main([
      "book", "run",
      "--manifest", join(directory, "missing-source-manifest.json"),
      "--store", join(directory, "book.db"),
      "--config", join(directory, "missing-config.yaml"),
      "--style-profile", styleProfile,
    ], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("provider must not be constructed");
      },
    }),
    /unknown style field: unsupported/i,
  );
  assert.equal(providerConstructions, 0);
});

test("book doctor manifest failures exit nonzero with structured stable errors", () => {
  const manifest = sourceManifest("Hash protected.");
  writeFileSync(join(dirname(manifest), "source.txt"), "Hash tampered!", "utf8");
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "src/cli.ts", "book", "doctor", "--manifest", manifest,
  ], {
    cwd: resolve("."),
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  const payloadText = result.stderr.split(/\r?\n/u)
    .find((line) => line.startsWith('{"schema":"v5-book-cli-error-1"'));
  assert.ok(payloadText);
  const payload = JSON.parse(payloadText) as Record<string, unknown>;
  assert.equal(payload.code, "CANONICAL_HASH_MISMATCH");
});

test("book audit recomputes persisted integrity and missing blocks without a provider", async () => {
  const manifest = sourceManifest("Alpha.\n\nBeta.");
  const storePath = auditStore(manifest);
  const database = new DatabaseSync(storePath);
  database.prepare("UPDATE logical_blocks SET source_text=? WHERE global_index=0")
    .run("Tampered source");
  database.close();
  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await assert.rejects(
      main(["book", "audit", "--store", storePath, "--run", "run-audit"], {
        createModel: () => {
          providerConstructions += 1;
          throw new Error("provider must not be constructed");
        },
      }),
      /BOOK_AUDIT_FAILED/,
    );
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const report = JSON.parse(output.at(-1) ?? "") as Record<string, unknown>;
  assert.equal(report.schema, "v5-book-store-audit-1");
  assert.equal(report.runId, "run-audit");
  assert.equal(report.protocolVersion, "lossless-v5-1");
  assert.equal(report.modelId, "test-model");
  assert.equal(report.complete, false);
  assert.equal(report.structurallyComplete, false);
  assert.equal(report.knowledgeConverged, true);
  assert.equal(report.strictExportable, false);
  assert.deepEqual(report.revalidation, {
    pending: 0,
    validating: 0,
    stale: 0,
    warningStale: 0,
    coverageMissing: 0,
    resolvedNoop: 0,
    repaired: 0,
    retranslated: 0,
  });
  assert.ok(Number(report.missingBlockCount) > 0);
  assert.ok((report.incidentCodes as string[]).includes("SOURCE_HASH_MISMATCH"));
});

test("book recover returns a structured quarantine and does not construct a provider when no policy is allowed", async () => {
  const manifest = sourceManifest("Encoding must remain human-certified.");
  const storePath = auditStore(manifest, "run-recover");
  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main([
      "book", "recover", "--store", storePath, "--run", "run-recover",
      "--incident", "ENCODING_AMBIGUOUS",
    ], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("provider must not be constructed");
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const result = JSON.parse(output.at(-1) ?? "") as Record<string, unknown>;
  assert.equal(result.schema, "v5-book-recovery-1");
  assert.equal(result.incidentCode, "ENCODING_AMBIGUOUS");
  assert.equal(result.status, "quarantined");
  assert.equal(result.modelCalls, 0);
  assert.equal(result.attempts, 0);
  const database = new DatabaseSync(storePath);
  const recovery = database.prepare(`
    SELECT state, strategy, before_hash, after_hash, parameters_json, result_json
    FROM recovery_runs WHERE run_id=?
  `).get("run-recover") as Record<string, unknown> | undefined;
  database.close();
  assert.equal(recovery?.state, "quarantined");
  assert.equal(recovery?.strategy, "none");
  assert.ok(typeof recovery?.before_hash === "string");
  assert.equal(recovery?.after_hash, null);
  assert.match(String(recovery?.parameters_json), /ENCODING_AMBIGUOUS/);
  assert.match(String(recovery?.result_json), /human_certification_required/);
  const quarantinedStore = new LosslessBookStore(storePath);
  assert.equal(
    quarantinedStore.listTranslationRuns().find((run) => run.runId === "run-recover")?.status,
    "quarantined",
  );
  quarantinedStore.close();
});

test("book recover promotes an audited interrupted-window shadow with zero Pi calls", async () => {
  const manifest = sourceManifest("Interrupted state must recover without touching source.");
  const storePath = auditStore(manifest, "run-interrupted");
  let store = new LosslessBookStore(storePath);
  const windowId = store.allWindows("run-interrupted")[0]?.windowId;
  assert.ok(windowId);
  store.claimWindow("run-interrupted", windowId);
  const sourceHashBefore = store.auditState("run-interrupted").canonicalSha256;
  store.close();

  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main([
      "book", "recover", "--store", storePath, "--run", "run-interrupted",
      "--incident", "RUNNING_AFTER_CRASH",
    ], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("deterministic recovery must not construct a provider");
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const result = JSON.parse(output.at(-1) ?? "") as Record<string, unknown>;
  assert.equal(result.status, "resumed");
  assert.equal(result.strategy, "reset_interrupted_windows");
  assert.equal(result.modelCalls, 0);
  assert.equal(result.attempts, 1);

  store = new LosslessBookStore(storePath);
  assert.equal(store.allWindows("run-interrupted")[0]?.status, "pending");
  assert.equal(store.auditState("run-interrupted").canonicalSha256, sourceHashBefore);
  store.close();
  const database = new DatabaseSync(storePath);
  const recovery = database.prepare(`
    SELECT state, strategy, before_hash, after_hash, result_json
    FROM recovery_runs WHERE run_id=?
  `).get("run-interrupted") as Record<string, unknown> | undefined;
  database.close();
  assert.equal(recovery?.state, "resumed");
  assert.equal(recovery?.strategy, "reset_interrupted_windows");
  assert.ok(typeof recovery?.before_hash === "string");
  assert.ok(typeof recovery?.after_hash === "string");
  assert.match(String(recovery?.result_json), /completed_translations_unchanged/);
});

test("recovery promotion rolls back when formal state changes after shadow audit", async () => {
  const source = Array.from({ length: 8 }, (_, index) =>
    `${String.fromCharCode(65 + index)}${"x".repeat(4_999)}.`).join("\n\n");
  const manifest = sourceManifest(source);
  const storePath = auditStore(manifest, "run-race");
  const store = new LosslessBookStore(storePath);
  const windows = store.allWindows("run-race");
  assert.ok(windows.length >= 2);
  store.claimWindow("run-race", windows[0]!.windowId);
  const incident = createStoreRecoveryIncident(store, "run-race", "RUNNING_AFTER_CRASH");
  const kernel = new StoreRecoveryKernel(store, storePath);
  const shadow = await kernel.createShadow(incident, "reset_interrupted_windows", {});
  await kernel.applyStrategy(shadow);
  const audit = await kernel.auditShadow(
    shadow,
    RECOVERY_RULES.RUNNING_AFTER_CRASH.requiredAudits,
  );
  assert.equal(audit.ok, true);

  store.claimWindow("run-race", windows[1]!.windowId);
  await assert.rejects(
    kernel.promoteRecovery(shadow),
    /precondition changed after shadow audit/,
  );
  const after = store.allWindows("run-race");
  assert.equal(after.find((window) => window.windowId === windows[0]!.windowId)?.status, "running");
  assert.equal(after.find((window) => window.windowId === windows[1]!.windowId)?.status, "running");
  await kernel.discardRecovery(shadow, "fault_injection");
  store.close();
});

test("book recover rebuilds a source-gap plan without editing old source or translations", async () => {
  const manifest = sourceManifest("Alpha paragraph.\n\nBeta paragraph.");
  const storePath = auditStore(manifest, "run-source-gap");
  const database = new DatabaseSync(storePath);
  const oldBlock = database.prepare(`
    SELECT block_id, source_text FROM logical_blocks
    WHERE source_version=(SELECT source_version FROM translation_runs WHERE run_id=?)
    ORDER BY global_index LIMIT 1
  `).get("run-source-gap") as { block_id: string; source_text: string };
  database.prepare(`
    UPDATE logical_blocks SET canonical_start=1 WHERE block_id=?
  `).run(oldBlock.block_id);
  database.close();

  const output: string[] = [];
  let providerConstructions = 0;
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main([
      "book", "recover", "--store", storePath, "--run", "run-source-gap",
      "--incident", "SOURCE_SPAN_GAP", "--manifest", manifest,
    ], {
      createModel: () => {
        providerConstructions += 1;
        throw new Error("deterministic source recovery must not construct a provider");
      },
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(providerConstructions, 0);
  const result = JSON.parse(output.at(-1) ?? "") as Record<string, unknown>;
  assert.equal(result.status, "resumed");
  assert.equal(result.strategy, "flat_partition_rebuild");
  assert.equal(result.modelCalls, 0);
  const recoveredRunId = String(result.replacementRunId);
  assert.match(recoveredRunId, /^recovery-run-/);
  assert.equal(result.runId, recoveredRunId);
  assert.equal(result.recoveredFromRunId, "run-source-gap");
  assert.match(String(result.replacementSourceVersion), /:recovery:/);

  const store = new LosslessBookStore(storePath);
  const oldState = store.auditState("run-source-gap");
  assert.equal(oldState.blocks[0]?.canonicalStart, 1);
  assert.equal(oldState.blocks[0]?.sourceText, oldBlock.source_text);
  const recoveredAudit = auditLosslessBookStore(store, recoveredRunId);
  assert.deepEqual(recoveredAudit.incidentCodes, []);
  assert.notEqual(recoveredAudit.sourceVersion, oldState.sourceVersion);
  assert.equal(recoveredAudit.sourceVersion.startsWith(`${oldState.sourceVersion}:recovery:`), true);
  assert.equal(
    store.listTranslationRuns().find((run) => run.runId === "run-source-gap")?.status,
    "quarantined",
  );
  assert.equal(resolveRunSelection(store, undefined, "run"), recoveredRunId);
  store.close();
});

test("lossless export writes partial names, missing IDs, and run metadata", async () => {
  const manifest = sourceManifest("Partial source.");
  const storePath = auditStore(manifest, "run-partial");
  const outputDirectory = join(dirname(manifest), "artifacts");
  const output: string[] = [];
  const originalLog = console.log;
  console.log = (...values: unknown[]) => output.push(values.join(" "));
  try {
    await main([
      "book", "export", "--store", storePath, "--run", "run-partial",
      "--output", outputDirectory, "--allow-incomplete",
    ]);
  } finally {
    console.log = originalLog;
  }
  const paths = JSON.parse(output.at(-1) ?? "") as Record<string, string>;
  assert.ok(Object.values(paths).every((path) => path.includes(".partial.")));
  const audit = JSON.parse(readFileSync(paths.audit!, "utf8")) as Record<string, unknown>;
  assert.equal(audit.complete, false);
  assert.ok(Number(audit.missingBlockCount) > 0);
  assert.ok(Array.isArray(audit.missingBlockIds));
  assert.equal((audit.runMetadata as Record<string, unknown>).fixture, true);
});

test("CLI parses full-book preflight, run, status, and export commands", () => {
  assert.equal(parseArgs([
    "book", "preflight", "--db", "source.db",
  ]).command, "book-preflight");
  const run = parseArgs([
    "book", "run",
    "--manifest", "source_manifest.json",
    "--store", "state.db",
    "--config", "config.yaml",
    "--max-windows", "3",
    "--max-concurrency", "2",
  ]);
  assert.equal(run.command, "book-run");
  assert.equal(run.maxWindows, 3);
  assert.equal(run.maxConcurrency, 2);
  assert.equal(parseArgs([
    "book", "status", "--store", "state.db",
  ]).command, "book-status");
  assert.equal(parseArgs([
    "book", "export", "--store", "state.db", "--output", "output",
    "--allow-incomplete",
  ]).command, "book-export");
});

test("CLI parses live terminology and audited retrofit control commands", () => {
  assert.deepEqual(parseArgs([
    "book", "knowledge", "term-upsert",
    "--store", "book.db", "--run", "run-a", "--input", "rule.json",
  ]), {
    command: "book-knowledge-term-upsert",
    store: resolve("book.db"),
    runId: "run-a",
    input: resolve("rule.json"),
  });
  assert.deepEqual(parseArgs([
    "book", "knowledge", "queue-status",
    "--store", "book.db", "--run", "run-a",
  ]), {
    command: "book-knowledge-queue-status",
    store: resolve("book.db"),
    runId: "run-a",
  });
  assert.deepEqual(parseArgs([
    "book", "retrofit", "plan", "--store", "book.db", "--run", "run-a",
    "--revision", "revision-a", "--request", "request-a",
  ]), {
    command: "book-retrofit-plan",
    store: resolve("book.db"),
    runId: "run-a",
    revisionId: "revision-a",
    requestId: "request-a",
  });
  assert.deepEqual(parseArgs([
    "book", "retrofit", "apply", "--store", "book.db", "--run", "run-a",
    "--job", "job-a", "--plan-hash", "a".repeat(64),
  ]), {
    command: "book-retrofit-apply",
    store: resolve("book.db"),
    runId: "run-a",
    jobId: "job-a",
    planHash: "a".repeat(64),
  });
});
