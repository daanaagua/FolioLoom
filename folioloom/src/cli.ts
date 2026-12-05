import { createHash, randomUUID } from "node:crypto";
import { loadNamingReferences } from "./fullbook/direct-compact.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { summarizeSupervision, type SupervisionMode } from "./domain/supervision.js";
import {
  createConfiguredModel,
  createConfiguredStreamFn,
  PiRuntime,
} from "./agents/pi-runtime.js";
import {
  createCodexExecRuntime,
  type CodexExecRuntimeOptions,
} from "./agents/codex-exec-stream.js";
import { RecoveryAgent } from "./agents/recovery-agent.js";
import { createExternalWorkerRuntime, loadWorkerProfile, workerRunMetadata } from "./agents/external-worker.js";
import {
  loadPilotConfig,
  withReasoningEffort,
  type PilotModelConfig,
} from "./config.js";
import {
  LOSSLESS_BOOK_PROTOCOL_VERSION,
  preflightBook,
  runBook,
  type LosslessBookRunOptions,
  type LosslessBookRunResult,
} from "./fullbook/book-runner.js";
import { BookContext } from "./fullbook/book-context.js";
import type {
  TranslationExecutionPolicy,
  TranslationRunMode,
  TranslationRuntimeSet,
} from "./fullbook/types.js";
import {
  optimizationPolicy,
  profileFromLegacyRunMode,
  validateRuntimeVariants,
  type OptimizationProfile,
  type SchedulerMode,
} from "./fullbook/optimization-policy.js";
import {
  loadGlossary,
  type GlossaryImportReport,
  type LoadedGlossary,
} from "./glossary/glossary-profile.js";
import { planBookWindows, type WindowPlanOptions } from "./fullbook/window-planner.js";
import { preflightPilot, runPilot } from "./pilot-runner.js";
import { BudgetLedger } from "./kernel/budget.js";
import { configuredProviderId, providerRegistry, toInternalThinking } from "./providers/registry.js";
import type { ProviderEffort } from "./providers/types.js";
import { projectRecoveryRule, isIncidentCode } from "./recovery/registry.js";
import {
  createStoreRecoveryIncident,
  loadAttemptedRecoveryStrategies,
  RecoveryEngine,
  StoreRecoveryKernel,
} from "./recovery/recovery-engine.js";
import type { IncidentCode } from "./recovery/types.js";
import {
  auditLosslessBookStore,
  auditLosslessBookExport,
  type BookArtifactPaths,
  losslessBookArtifactPaths,
  writeLosslessBookArtifacts,
} from "./report.js";
import { verifyExport } from "./export/export-verifier.js";
import { AutomaticRecovery } from "./fullbook/automatic-recovery.js";
import { QualityQueue, type QualityReworkRequest } from "./fullbook/delivery-policy.js";
import { importLegacyV1 } from "./migration/v1-importer.js";
import { auditSourceCoverage } from "./source/auditor.js";
import {
  analyzeSourceAnomalies,
  type SourceAnomalyReport,
} from "./source/anomaly-report.js";
import { buildLosslessBlocks } from "./source/block-builder.js";
import { SourceIntegrityError, SourceLedger } from "./source/source-ledger.js";
import { importSource } from "./source/source-importer.js";
import { createScopePlan, type SourceScopePlan, type SourceScopeCertificate } from "./source/source-scope.js";
import { buildOmissionReviewPlan, validateOmissionReviewPlan, type OmissionReviewPlan } from "./fullbook/omission-review.js";
import { polishStatus, runOverviewPolish, scanOverviewPolish } from "./fullbook/overview-polish-runner.js";
import type { PolishLimits } from "./fullbook/polish-budget.js";
import { loadOmissionReviewInput, readOmissionReviewStatus, runOmissionReview } from "./fullbook/omission-review-runner.js";
import { annotateStructure } from "./source/structure-annotator.js";
import { LosslessBookStore } from "./storage/lossless-book-store.js";
import { RuntimeProfileStore } from "./storage/runtime-profile-store.js";
import { directRecoveryStatus, releaseDirectTransportRecovery, extendDirectTokenBudget } from "./fullbook/direct-recovery.js";
import { directNamingStatus } from "./fullbook/direct-name-revisions.js";
import { validateCommitKnowledgeCommandsRequest } from "./knowledge/knowledge-commands.js";
import { TerminologyControlService } from "./knowledge/terminology-control-service.js";
import {
  loadStyleProfile,
  type LoadedStyleProfile,
} from "./style/style-profile.js";

export type CliCommand =
  | "book-direct-recovery-status"
  | "book-direct-naming-status"
  | "book-direct-recovery-release"
  | "book-direct-recovery-extend-budget"
  | "book-supervisor-status"
  | "book-supervisor-release"
  | "book-quality-status"
  | "book-quality-rework"
  | "preview"
  | "book-import"
  | "book-preflight"
  | "book-doctor"
  | "book-audit"
  | "book-scope"
  | "book-polish-scan" | "book-polish-run" | "book-polish-status"
  | "book-review-scan"
  | "book-review-run"
  | "book-review-status"
  | "book-recover"
  | "book-verify-export"
  | "book-migrate-v1"
  | "book-run"
  | "book-status"
  | "book-export"
  | "book-knowledge-list"
  | "book-knowledge-term-upsert"
  | "book-knowledge-queue-status"
  | "book-knowledge-queue-cancel"
  | "book-retrofit-plan"
  | "book-retrofit-apply"
  | "book-retrofit-status"
  | "book-retrofit-rollback";

export interface CliOptions {
  directProtocolVersion?: LosslessBookRunOptions["directProtocolVersion"];
  postPolish?: "off" | "report" | "auto";
  polishLimits?: PolishLimits;
  reviewMaxCandidates?: number;
  reviewSamples?: number;
  reviewSeed?: string;
  reviewMaxCalls?: number;
  reviewMaxTokens?: number;
  reviewMaxOutputTokens?: number;
  originalManifest?: string;
  scopePlan?: string;
  workflow?: "direct" | "supervised";
  planningMode?: "supervised" | "source";
  supervisorMode?: SupervisionMode;
  chapterReviewMode?: "off" | "bounded";
  deliveryMode?: "standard" | "strict";
  taskContextFile?: string;
  supervisorReason?: string;
  command: CliCommand;
  source?: string;
  project?: string;
  sourceLanguage?: string;
  sourceEncoding?: string;
  db?: string;
  manifest?: string;
  legacyV4Db?: string;
  legacyStore?: string;
  runId?: string;
  incidentCode?: IncidentCode;
  config?: string;
  output?: string;
  epub?: string;
  store?: string;
  globalIndexes?: number[];
  preflightOnly?: boolean;
  allowIncomplete?: boolean;
  openCodeAuth?: string;
  maxWindows?: number;
  maxConcurrency?: number;
  maxAttempts?: number;
  maxBlocks?: number;
  maxSourceTokens?: number;
  hardDeadlineMs?: number;
  styleProfile?: string;
  prompt?: string;
  glossary?: string;
  namingReference?: string;
  runMode?: TranslationRunMode;
  optimizationProfile?: OptimizationProfile;
  schedulerMode?: SchedulerMode;
  runtimeProfileStore?: string;
  maxInFlightTokens?: number;
  worker?: "codex" | "external";
  workerProfile?: string;
  codexModel?: string;
  codexContextWindow?: number;
  codexMaxOutputTokens?: number;
  codexExecutable?: string;
  input?: string;
  requestId?: string;
  revisionId?: string;
  jobId?: string;
  planHash?: string;
}

export interface BookDoctorReport {
  sourceScope?: SourceScopeCertificate;
  schema: "v5-book-doctor-1";
  sourceVersion: string;
  sourceChars: number;
  coveredChars: number;
  annotationCount: number;
  blockCount: number;
  windowCount: number;
  incidentCodes: string[];
  sourceAnomalies: SourceAnomalyReport;
  modelCallsAllowed: false;
  glossary?: GlossaryImportReport;
}

type RuntimeAwareBookRunOptions = LosslessBookRunOptions & {
  runtimeSet: TranslationRuntimeSet;
};

export interface CliRuntimeDependencies {
  createModel: typeof createConfiguredModel;
  createStreamFn: typeof createConfiguredStreamFn;
  createCodexRuntime?: (
    options: CodexExecRuntimeOptions,
  ) => ReturnType<typeof createCodexExecRuntime>;
  createRuntimeProfileStore?: (path: string) => RuntimeProfileStore;
  runBook?: (options: RuntimeAwareBookRunOptions) => Promise<LosslessBookRunResult>;
}

export interface CliErrorPayload {
  schema: "v5-book-cli-error-1";
  code: string;
  message: string;
  retryable?: boolean;
}

class CliCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "CliCommandError";
    this.code = code;
  }
}

export function cliErrorPayload(error: unknown): CliErrorPayload {
  const structured = error !== null && typeof error === "object"
    ? error as { code?: unknown; retryable?: unknown }
    : {};
  const code = typeof structured.code === "string" && structured.code.trim().length > 0
    ? structured.code
    : error instanceof SourceIntegrityError || error instanceof CliCommandError
      ? error.code
      : "CLI_ERROR";
  return {
    schema: "v5-book-cli-error-1",
    code,
    message: error instanceof Error ? error.message : String(error),
    ...(typeof structured.retryable === "boolean"
      ? { retryable: structured.retryable }
      : {}),
  };
}

export function doctorBook(
  manifestPath: string,
  windowOptions: WindowPlanOptions = {},
  glossaryPath?: string,
): BookDoctorReport {
  const ledger = SourceLedger.open(manifestPath);
  const annotations = annotateStructure(ledger, ledger.sourceVersion, ledger.languageProfile);
  const blocks = buildLosslessBlocks(ledger, annotations, {
    sourceVersion: ledger.sourceVersion,
  });
  const audit = auditSourceCoverage(ledger, blocks, {
    sourceVersion: ledger.sourceVersion,
  });
  const windows = planBookWindows(blocks, windowOptions);
  return {
    schema: "v5-book-doctor-1",
    ...(ledger.scope === undefined ? {} : { sourceScope: ledger.scope }),
    sourceVersion: ledger.sourceVersion,
    sourceChars: audit.sourceChars,
    coveredChars: audit.coveredChars,
    annotationCount: annotations.length,
    blockCount: blocks.length,
    windowCount: windows.length,
    incidentCodes: [...new Set(audit.incidents.map((incident) => incident.code))].sort(),
    sourceAnomalies: analyzeSourceAnomalies(ledger.sourceText),
    modelCallsAllowed: false,
    ...(glossaryPath === undefined ? {} : {
      glossary: loadGlossary({
        glossaryPath,
        blocks,
        profile: ledger.languageProfile,
      }).report,
    }),
  };
}

function loadGlossaryForManifest(options: {
  manifestPath: string;
  legacyV4DbPath?: string;
  glossaryPath: string;
}): LoadedGlossary {
  const context = BookContext.openLossless({
    manifestPath: options.manifestPath,
    ...(options.legacyV4DbPath === undefined
      ? {}
      : { legacyV4DbPath: options.legacyV4DbPath }),
  });
  try {
    return loadGlossary({
      glossaryPath: options.glossaryPath,
      blocks: context.losslessBlocks,
      profile: context.languageProfile,
      existingStableTerms: context.stableTerms,
    });
  } finally {
    context.close();
  }
}

export function resolveRunSelection(
  store: LosslessBookStore,
  explicitRunId: string | undefined,
  mode: "run" | "read",
): string | undefined {
  const runs = store.listTranslationRuns();
  if (explicitRunId !== undefined) {
    if (!runs.some((run) => run.runId === explicitRunId)) {
      throw new Error(`unknown translation run ${explicitRunId}`);
    }
    return explicitRunId;
  }
  if (mode === "run") {
    const unfinished = runs.filter((run) => run.status === "created" || run.status === "running");
    if (unfinished.length === 0) {
      return undefined;
    }
    if (unfinished.length === 1) {
      return unfinished[0]!.runId;
    }
    throw new Error("multiple unfinished runs require explicit --run");
  }
  if (runs.length !== 1) {
    throw new Error(
      `status/export requires --run when the store contains ${runs.length} candidate runs`,
    );
  }
  return runs[0]!.runId;
}

function parseIndexes(value: string): number[] {
  const result: number[] = [];
  for (const part of value.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(part.trim());
    if (match === null) {
      throw new Error(`invalid --global-index value: ${value}`);
    }
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (end < start || end - start > 10_000) {
      throw new Error(`invalid --global-index range: ${part}`);
    }
    for (let index = start; index <= end; index += 1) {
      result.push(index);
    }
  }
  return [...new Set(result)].sort((left, right) => left - right);
}

function positiveFlag(
  values: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  const raw = values.get(name);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function polishLimits(values: ReadonlyMap<string, string>): PolishLimits {
  const limit = (flag: string) => {
    const raw = values.get(flag);
    if (!raw || !/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(flag + " must be an explicit nonnegative integer");
    return Number(raw);
  };
  return { maxCalls: limit("--max-calls"), maxTokens: limit("--max-tokens") };
}

function runModeFlag(
  values: ReadonlyMap<string, string>,
  name: string,
): TranslationRunMode {
  const raw = values.get(name);
  if (raw === undefined) {
    return "quality";
  }
  if (raw !== "quality" && raw !== "fast") {
    throw new Error(`${name} must be quality or fast`);
  }
  return raw;
}

function optimizationProfileFlag(
  values: ReadonlyMap<string, string>,
  name: string,
): OptimizationProfile | undefined {
  const raw = values.get(name);
  if (raw === undefined) return undefined;
  if (raw !== "economy" && raw !== "balanced" && raw !== "speed") {
    throw new Error(`${name} must be economy, balanced, or speed`);
  }
  return raw;
}

function schedulerModeFlag(
  values: ReadonlyMap<string, string>,
  name: string,
): SchedulerMode {
  const raw = values.get(name);
  if (raw === undefined) return "off";
  if (raw !== "off" && raw !== "shadow" && raw !== "active") {
    throw new Error(`${name} must be off, shadow, or active`);
  }
  return raw;
}

function runModeForProfile(profile: OptimizationProfile): TranslationRunMode {
  return profile === "speed" ? "fast" : "quality";
}

function parseFlags(
  argv: readonly string[],
  context: string,
  valueNames: readonly string[],
  booleanNames: readonly string[] = [],
): {
  values: Map<string, string>;
  booleans: Set<string>;
} {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const allowedValues = new Set(valueNames);
  const allowedBooleans = new Set(booleanNames);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    if (!argument.startsWith("--")) {
      throw new Error(`unexpected argument: ${argument}`);
    }
    if (!allowedValues.has(argument) && !allowedBooleans.has(argument)) {
      throw new Error(`unknown flag for ${context}: ${argument}`);
    }
    if (seen.has(argument)) {
      throw new Error(`duplicate flag: ${argument}`);
    }
    seen.add(argument);
    if (allowedBooleans.has(argument)) {
      booleans.add(argument);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`missing value for ${argument}`);
    }
    values.set(argument, value);
    index += 1;
  }
  return { values, booleans };
}

function identifierValue(
  values: ReadonlyMap<string, string>,
  name: string,
  required = false,
): string | undefined {
  const value = values.get(name);
  if (value === undefined) {
    if (required) {
      throw new Error(`missing ${name}`);
    }
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new Error(`${name} must be nonempty`);
  }
  return value;
}

function incidentCodeValue(
  values: ReadonlyMap<string, string>,
  name: string,
): IncidentCode {
  const value = identifierValue(values, name, true) as string;
  if (!isIncidentCode(value)) {
    throw new Error(`unknown recovery incident code: ${value}`);
  }
  return value;
}

function pathValue(
  values: ReadonlyMap<string, string>,
  name: string,
  required = true,
): string | undefined {
  const value = values.get(name);
  if (value === undefined) {
    if (required) {
      throw new Error(`missing ${name}`);
    }
    return undefined;
  }
  return resolve(value);
}

function metadataRecord(metadata: unknown): Record<string, unknown> {
  if (metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)) {
    return { ...(metadata as Record<string, unknown>) };
  }
  return metadata === undefined ? {} : { userMetadata: metadata };
}

function hasStyleProfileMetadata(metadata: unknown): boolean {
  return metadata !== null
    && typeof metadata === "object"
    && !Array.isArray(metadata)
    && typeof (metadata as Record<string, unknown>).styleProfileHash === "string";
}

function glossaryHashFromMetadata(metadata: unknown): string | undefined {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const value = (metadata as Record<string, unknown>).glossaryHash;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function runMetadataForStyle(
  style: LoadedStyleProfile,
  previousMetadata: unknown | undefined,
): unknown {
  if (previousMetadata === undefined) {
    return {
      createdBy: "book-cli",
      ...(style.profileHash === undefined ? {} : {
        styleProfileHash: style.profileHash,
        styleProfileSource: style.source,
      }),
    };
  }
  if (style.profileHash === undefined) {
    if (hasStyleProfileMetadata(previousMetadata)) {
      throw new Error(
        "resuming a style-configured run requires the same --style-profile and/or --prompt",
      );
    }
    return previousMetadata;
  }
  return {
    ...metadataRecord(previousMetadata),
    styleProfileHash: style.profileHash,
    styleProfileSource: style.source,
  };
}

function glossarySummary(glossary: LoadedGlossary): Record<string, unknown> {
  return {
    schema: glossary.report.schema,
    termCount: glossary.report.totalTerms,
    formCount: glossary.report.totalForms,
    matchedTerms: glossary.report.matchedTerms,
    unmatchedTerms: glossary.report.unmatchedTerms,
    sourceLanguage: glossary.report.sourceLanguage,
  };
}

function runMetadataForGlossary(
  glossary: LoadedGlossary | undefined,
  previousMetadata: unknown | undefined,
): unknown {
  const previousHash = glossaryHashFromMetadata(previousMetadata);
  if (previousMetadata === undefined) {
    return {
      createdBy: "book-cli",
      ...(glossary === undefined ? {} : {
        glossaryHash: glossary.hash,
        glossarySummary: glossarySummary(glossary),
      }),
    };
  }
  if (glossary === undefined) {
    if (previousHash !== undefined) {
      throw new Error("resuming a glossary-configured run requires the same --glossary");
    }
    return previousMetadata;
  }
  if (previousHash === undefined) {
    throw new Error("resuming a run without a glossary cannot add --glossary");
  }
  if (previousHash !== glossary.hash) {
    throw new Error("resuming a glossary-configured run requires the same glossary content");
  }
  return {
    ...metadataRecord(previousMetadata),
    glossaryHash: glossary.hash,
    glossarySummary: glossarySummary(glossary),
  };
}

function runMetadataForScheduler(
  metadata: unknown,
  profile: OptimizationProfile,
  schedulerMode: SchedulerMode,
  resuming: boolean,
): unknown {
  const existing = metadataRecord(metadata);
  const storedProfile = existing.optimizationProfile;
  const storedMode = existing.schedulerMode;
  if (resuming && storedProfile === undefined && storedMode === undefined) {
    if (schedulerMode !== "off") {
      throw new Error(
        "legacy translation runs can only resume with scheduler mode off",
      );
    }
    return metadata;
  }
  if (storedProfile !== undefined && storedProfile !== profile) {
    throw new Error(
      `translation run optimization profile is ${String(storedProfile)}, not ${profile}`,
    );
  }
  if (storedMode !== undefined && storedMode !== schedulerMode) {
    throw new Error(
      `translation run scheduler mode is ${String(storedMode)}, not ${schedulerMode}`,
    );
  }
  return {
    ...existing,
    optimizationProfile: profile,
    schedulerMode,
  };
}

export type TranslationExecutionBackend = "provider-api" | "codex-exec" | "external-worker";

export function runMetadataForExecutionBackend(
  metadata: unknown,
  backend: TranslationExecutionBackend,
  resuming: boolean,
): unknown {
  const existing = metadataRecord(metadata);
  const stored = existing.executionBackend;
  if (backend === "external-worker") {
    if (resuming && stored !== backend) throw new Error("cannot resume another backend with an external worker");
    return {...existing, executionBackend: backend};
  }
  if (stored === "external-worker") throw new Error("external worker run requires --worker external and the original profile");
  if (backend === "codex-exec") {
    if (resuming && stored !== "codex-exec") {
      throw new Error("cannot resume a provider run with the Codex worker");
    }
    return { ...existing, executionBackend: "codex-exec" };
  }
  if (stored === "codex-exec") {
    throw new Error("a Codex worker run requires --worker codex");
  }
  return metadata;
}

export function codexFilePolicyForRun(
  metadata: unknown,
  resuming: boolean,
): {
  metadata: unknown;
  executionPolicy?: TranslationExecutionPolicy;
} {
  const existing = metadataRecord(metadata);
  const stored = existing.codexExecutionPolicy;
  if (resuming && stored === undefined) {
    return { metadata };
  }
  if (stored !== undefined && stored !== "codex-file-v1") {
    throw new Error(`unsupported Codex execution policy: ${String(stored)}`);
  }
  return {
    metadata: { ...existing, codexExecutionPolicy: "codex-file-v1" },
    executionPolicy: "codex-file-v1",
  };
}

export function parseArgs(argv: readonly string[]): CliOptions {
  if (argv[0] === "preview") {
    const { values, booleans } = parseFlags(
      argv.slice(1),
      "preview",
      ["--db", "--config", "--output", "--global-index", "--opencode-auth"],
      ["--preflight-only"],
    );
    return {
      command: "preview",
      db: pathValue(values, "--db"),
      config: pathValue(values, "--config"),
      output: pathValue(values, "--output"),
      globalIndexes: parseIndexes(values.get("--global-index") ?? ""),
      preflightOnly: booleans.has("--preflight-only"),
      ...(pathValue(values, "--opencode-auth", false) === undefined
        ? {}
        : { openCodeAuth: pathValue(values, "--opencode-auth", false) }),
    };
  }
  if (argv[0] !== "book" || argv[1] === undefined) {
    throw new Error(
      "usage: pilot preview ... | pilot book preflight|doctor|audit|recover|verify-export|migrate-v1|run|status|export ...",
    );
  }
  const action = argv[1];
  if (action === "knowledge") {
    const operation = argv[2];
    if (operation === "list" || operation === "queue-status") {
      const { values } = parseFlags(
        argv.slice(3),
        `book knowledge ${operation}`,
        ["--store", "--run"],
      );
      return {
        command: operation === "list"
          ? "book-knowledge-list"
          : "book-knowledge-queue-status",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
      };
    }
    if (operation === "term-upsert") {
      const { values } = parseFlags(
        argv.slice(3),
        "book knowledge term-upsert",
        ["--store", "--run", "--input"],
      );
      return {
        command: "book-knowledge-term-upsert",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        input: pathValue(values, "--input"),
      };
    }
    if (operation === "queue-cancel") {
      const { values } = parseFlags(
        argv.slice(3),
        "book knowledge queue-cancel",
        ["--store", "--run", "--request"],
      );
      return {
        command: "book-knowledge-queue-cancel",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        requestId: identifierValue(values, "--request", true),
      };
    }
    throw new Error(`unknown book knowledge action: ${String(operation)}`);
  }
  if (action === "retrofit") {
    const operation = argv[2];
    if (operation === "plan") {
      const { values } = parseFlags(
        argv.slice(3),
        "book retrofit plan",
        ["--store", "--run", "--revision", "--request"],
      );
      return {
        command: "book-retrofit-plan",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        revisionId: identifierValue(values, "--revision", true),
        requestId: identifierValue(values, "--request", true),
      };
    }
    if (operation === "apply") {
      const { values } = parseFlags(
        argv.slice(3),
        "book retrofit apply",
        ["--store", "--run", "--job", "--plan-hash"],
      );
      return {
        command: "book-retrofit-apply",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        jobId: identifierValue(values, "--job", true),
        planHash: identifierValue(values, "--plan-hash", true),
      };
    }
    if (operation === "status") {
      const { values } = parseFlags(
        argv.slice(3),
        "book retrofit status",
        ["--store", "--run", "--job"],
      );
      return {
        command: "book-retrofit-status",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        jobId: identifierValue(values, "--job"),
      };
    }
    if (operation === "rollback") {
      const { values } = parseFlags(
        argv.slice(3),
        "book retrofit rollback",
        ["--store", "--run", "--job"],
      );
      return {
        command: "book-retrofit-rollback",
        store: pathValue(values, "--store"),
        runId: identifierValue(values, "--run", true),
        jobId: identifierValue(values, "--job", true),
      };
    }
    throw new Error(`unknown book retrofit action: ${String(operation)}`);
  }
  if (action === "polish") {
    const sub = argv[2];
    if (!["scan", "report", "run", "status"].includes(sub ?? "")) throw new Error("book polish requires scan, report, run or status");
    const flags = sub === "status" ? ["--output"] : ["--manifest", "--store", "--run", "--output"];
    if (sub === "report" || sub === "run") flags.push("--config", "--opencode-auth", "--max-calls", "--max-tokens");
    const { values } = parseFlags(argv.slice(3), "book polish " + sub, flags);
    const output = pathValue(values, "--output", sub !== "scan");
    if (sub === "status") return { command: "book-polish-status", output };
    const common = { manifest: pathValue(values, "--manifest"), store: pathValue(values, "--store"), runId: identifierValue(values, "--run", true), output };
    if (sub === "scan") return { command: "book-polish-scan", ...common };
    return { command: "book-polish-run", ...common, postPolish: sub === "report" ? "report" : "auto", polishLimits: polishLimits(values),
      config: pathValue(values, "--config"), openCodeAuth: pathValue(values, "--opencode-auth", false) };
  }
  if (action === "review") {
    const sub = argv[2];
    if (!["scan", "run", "status"].includes(sub ?? "")) throw new Error("book review requires scan, run or status");
    const flags = sub === "status" ? ["--output"] : sub === "scan"
      ? ["--store", "--run", "--output", "--max-candidates", "--samples", "--seed"]
      : ["--store", "--run", "--input", "--output", "--config", "--opencode-auth", "--max-calls", "--max-tokens", "--max-output-tokens", "--hard-deadline-ms"];
    const { values } = parseFlags(argv.slice(3), `book review ${sub}`, flags);
    if (sub === "status") return { command: "book-review-status", output: pathValue(values, "--output") };
    const common = { store: pathValue(values, "--store"), runId: identifierValue(values, "--run", true), output: pathValue(values, "--output") };
    if (sub === "scan") {
      const reviewSamples = values.has("--samples") ? Number(values.get("--samples")) : 3;
      const reviewMaxCandidates = positiveFlag(values, "--max-candidates") ?? 20;
      if (!Number.isSafeInteger(reviewSamples) || reviewSamples < 0 || reviewSamples > reviewMaxCandidates) throw new Error("invalid --samples count");
      return { command: "book-review-scan", ...common, reviewMaxCandidates, reviewSamples, reviewSeed: identifierValue(values, "--seed") ?? "omission-review-1" };
    }
    const reviewMaxCalls = positiveFlag(values, "--max-calls"), reviewMaxTokens = positiveFlag(values, "--max-tokens"), reviewMaxOutputTokens = positiveFlag(values, "--max-output-tokens");
    if (reviewMaxCalls === undefined || reviewMaxTokens === undefined || reviewMaxOutputTokens === undefined) throw new Error("review run requires explicit --max-calls, --max-tokens and --max-output-tokens budgets");
    return { command: "book-review-run", ...common, input: pathValue(values, "--input"), config: pathValue(values, "--config"),
      openCodeAuth: pathValue(values, "--opencode-auth", false), reviewMaxCalls, reviewMaxTokens, reviewMaxOutputTokens,
      hardDeadlineMs: positiveFlag(values, "--hard-deadline-ms") };
  }
  if (action === "scope") {
    const { values } = parseFlags(argv.slice(2), "book scope", ["--manifest", "--output"]);
    return { command: "book-scope", manifest: pathValue(values, "--manifest"), output: pathValue(values, "--output", false) };
  }
  if (action === "import") {
    const { values } = parseFlags(
      argv.slice(2),
      "book import",
      ["--source", "--project", "--source-language", "--encoding", "--original-manifest", "--scope-plan"],
    );
    const sourceEncoding = identifierValue(values, "--encoding");
    const originalManifest = pathValue(values, "--original-manifest", false), scopePlan = pathValue(values, "--scope-plan", false);
    if ((originalManifest === undefined) !== (scopePlan === undefined)) throw new Error("--original-manifest and --scope-plan must be supplied together");
    return {
      command: "book-import",
      source: pathValue(values, "--source"),
      project: pathValue(values, "--project"),
      sourceLanguage: identifierValue(values, "--source-language", true),
      ...(originalManifest === undefined ? {} : { originalManifest, scopePlan }),
      ...(sourceEncoding === undefined ? {} : { sourceEncoding }),
    };
  }
  if (action === "preflight") {
    const { values } = parseFlags(
      argv.slice(2),
      "book preflight",
      ["--db", "--max-blocks", "--max-source-tokens"],
    );
    return {
      command: "book-preflight",
      db: pathValue(values, "--db"),
      maxBlocks: positiveFlag(values, "--max-blocks"),
      maxSourceTokens: positiveFlag(values, "--max-source-tokens"),
    };
  }
  if (action === "direct-recovery") {
    const operation = argv[2];
    if (operation !== "status" && operation !== "release" && operation !== "extend-budget") throw new Error("book direct-recovery requires status, release or extend-budget");
    const { values } = parseFlags(argv.slice(3), `book direct-recovery ${operation}`,
      operation === "status" ? ["--store", "--run", "--max-attempts"] : ["--store", "--run", "--input"]);
    return { command: operation === "status" ? "book-direct-recovery-status" : operation === "release" ? "book-direct-recovery-release" : "book-direct-recovery-extend-budget",
      store: pathValue(values, "--store"), runId: identifierValue(values, "--run", true),
      ...(operation !== "status" ? { input: pathValue(values, "--input") } : { maxAttempts: positiveFlag(values, "--max-attempts") }) };
  }
  if (action === "direct-naming") {
    if (argv[2] !== "status") throw new Error("book direct-naming requires status");
    const { values } = parseFlags(argv.slice(3), "book direct-naming status", ["--store", "--run"]);
    return { command: "book-direct-naming-status", store: pathValue(values, "--store"), runId: identifierValue(values, "--run", true) };
  }
  if (action === "doctor") {
    const { values } = parseFlags(
      argv.slice(2),
      "book doctor",
      ["--manifest", "--max-blocks", "--max-source-tokens", "--glossary"],
    );
    const maxBlocks = positiveFlag(values, "--max-blocks");
    const maxSourceTokens = positiveFlag(values, "--max-source-tokens");
    return {
      command: "book-doctor",
      manifest: pathValue(values, "--manifest"),
      ...(maxBlocks === undefined ? {} : { maxBlocks }),
      ...(maxSourceTokens === undefined ? {} : { maxSourceTokens }),
      ...(pathValue(values, "--glossary", false) === undefined
        ? {}
        : { glossary: pathValue(values, "--glossary", false) }),
    };
  }
  if (action === "audit") {
    const { values } = parseFlags(
      argv.slice(2),
      "book audit",
      ["--store", "--run", "--delivery-mode"],
    );
    return {
      command: "book-audit",
      ...(values.has("--delivery-mode") ? { deliveryMode: deliveryModeFlag(values) } : {}),
      store: pathValue(values, "--store"),
      runId: identifierValue(values, "--run", true),
    };
  }
  if (action === "recover") {
    const { values } = parseFlags(
      argv.slice(2),
      "book recover",
      [
        "--store", "--run", "--incident", "--manifest", "--config",
        "--opencode-auth", "--hard-deadline-ms",
      ],
    );
    const config = pathValue(values, "--config", false);
    const openCodeAuth = pathValue(values, "--opencode-auth", false);
    const hardDeadlineMs = positiveFlag(values, "--hard-deadline-ms");
    const incidentCode = incidentCodeValue(values, "--incident");
    const manifest = pathValue(values, "--manifest", false);
    const planStrategies = new Set([
      "flat_partition_rebuild",
      "rebuild_affected_span",
      "rebuild_window_membership",
      "replan_affected_windows",
      "split_window_boundaries",
    ]);
    const recoveryRule = projectRecoveryRule(incidentCode);
    if ((recoveryRule.deterministic !== null
      && planStrategies.has(recoveryRule.deterministic))
      || recoveryRule.allowed.some((strategy) => planStrategies.has(strategy))) {
      if (manifest === undefined) {
        throw new Error(`--manifest is required for ${incidentCode} recovery`);
      }
    }
    if (openCodeAuth !== undefined && config === undefined) {
      throw new Error("--opencode-auth requires --config for book recover");
    }
    return {
      command: "book-recover",
      store: pathValue(values, "--store"),
      runId: identifierValue(values, "--run", true),
      incidentCode,
      ...(manifest === undefined ? {} : { manifest }),
      ...(config === undefined ? {} : { config }),
      ...(openCodeAuth === undefined ? {} : { openCodeAuth }),
      ...(hardDeadlineMs === undefined ? {} : { hardDeadlineMs }),
    };
  }
  if (action === "verify-export") {
    const { values } = parseFlags(
      argv.slice(2),
      "book verify-export",
      ["--store", "--run", "--output", "--epub", "--delivery-mode"],
    );
    const epub = pathValue(values, "--epub", false);
    return {
      command: "book-verify-export",
      ...(values.has("--delivery-mode") ? { deliveryMode: deliveryModeFlag(values) } : {}),
      store: pathValue(values, "--store"),
      runId: identifierValue(values, "--run", true),
      output: pathValue(values, "--output"),
      ...(epub === undefined ? {} : { epub }),
    };
  }
  if (action === "migrate-v1") {
    const { values } = parseFlags(
      argv.slice(2),
      "book migrate-v1",
      ["--legacy-store", "--manifest", "--store"],
    );
    return {
      command: "book-migrate-v1",
      legacyStore: pathValue(values, "--legacy-store"),
      manifest: pathValue(values, "--manifest"),
      store: pathValue(values, "--store"),
    };
  }
  if (action === "supervisor") {
    const sub = argv[2];
    if (sub !== "status" && sub !== "release") throw new Error("book supervisor requires status or release");
    const { values } = parseFlags(argv.slice(3), `book supervisor ${sub}`, ["--store", "--run", "--request", "--reason"]);
    return { command: sub === "status" ? "book-supervisor-status" : "book-supervisor-release",
      store: pathValue(values, "--store"), runId: identifierValue(values, "--run"),
      requestId: identifierValue(values, "--request"), supervisorReason: identifierValue(values, "--reason") };
  }
  if (action === "quality") {
    const sub = argv[2];
    if (sub !== "status" && sub !== "rework") throw new Error("book quality requires status or rework");
    const { values } = parseFlags(argv.slice(3), `book quality ${sub}`, sub === "status" ? ["--store", "--run"] : ["--store", "--run", "--input"]);
    return { command: sub === "status" ? "book-quality-status" : "book-quality-rework",
      store: pathValue(values, "--store"), runId: identifierValue(values, "--run"),
      ...(sub === "rework" ? { input: pathValue(values, "--input") } : {}) };
  }
  if (action === "run") {
    const { values } = parseFlags(
      argv.slice(2),
      "book run",
      [
        "--manifest", "--v4-db", "--store", "--config", "--output",
        "--opencode-auth", "--run", "--max-windows", "--max-concurrency",
        "--max-attempts", "--max-blocks", "--max-source-tokens",
        "--hard-deadline-ms", "--style-profile", "--prompt",
        "--glossary", "--naming-reference", "--run-mode", "--max-in-flight-tokens",
        "--optimization-profile", "--scheduler-mode",
        "--runtime-profile-store",
        "--worker", "--codex-model", "--codex-context-window",
        "--codex-max-output-tokens", "--codex-executable", "--worker-profile",
        "--supervisor", "--task-context-file", "--delivery-mode", "--chapter-review", "--planning-mode", "--workflow", "--direct-protocol", "--post-polish", "--max-calls", "--max-tokens",
      ],
    );
    const explicitProfile = optimizationProfileFlag(
      values,
      "--optimization-profile",
    );
    const explicitRunMode = values.has("--run-mode");
    const runMode = explicitRunMode
      ? runModeFlag(values, "--run-mode")
      : explicitProfile === undefined
        ? "quality"
        : runModeForProfile(explicitProfile);
    const legacyProfile = profileFromLegacyRunMode(runMode);
    if (explicitRunMode
      && explicitProfile !== undefined
      && runModeForProfile(explicitProfile) !== runMode) {
      throw new Error(
        `optimization profile ${explicitProfile} conflicts with run mode ${runMode}`,
      );
    }
    const rawWorker = identifierValue(values, "--worker");
    if (rawWorker !== undefined && rawWorker !== "codex" && rawWorker !== "external") {
      throw new Error("--worker must be codex or external");
    }
    const worker = rawWorker as "codex" | "external" | undefined;
    const workflow = identifierValue(values, "--workflow");
    if (workflow !== undefined && workflow !== "direct" && workflow !== "supervised") throw new Error("--workflow must be direct or supervised");
    const protocol = identifierValue(values, "--direct-protocol");
    if (protocol && !/^(?:direct-translation-)?[1-8]$/u.test(protocol)) throw new Error("invalid --direct-protocol");
    const directProtocolVersion = protocol ? ("direct-translation-" + protocol.at(-1)) as CliOptions["directProtocolVersion"] : undefined;
    const postPolish = identifierValue(values, "--post-polish");
    if (postPolish !== undefined && postPolish !== "off" && postPolish !== "report" && postPolish !== "auto") throw new Error("invalid --post-polish");
    const polishEnabled = postPolish === "report" || postPolish === "auto";
    if (!polishEnabled && (values.has("--max-calls") || values.has("--max-tokens"))) throw new Error("polish budgets require --post-polish report or auto");
    if ((directProtocolVersion || polishEnabled) && (workflow === "supervised" || worker || values.has("--planning-mode") ||
      values.get("--supervisor") === "bounded" || values.get("--chapter-review") === "bounded")) throw new Error("polish and direct protocols require native direct translation");
    if (polishEnabled && protocol && Number(protocol.at(-1)) < 4) throw new Error("polish requires protocol 4 or later");
    const namingReference = pathValue(values, "--naming-reference", false);
    if (namingReference && (workflow === "supervised" || worker !== undefined || values.has("--planning-mode")
      || values.get("--supervisor") === "bounded" || values.get("--chapter-review") === "bounded"))
      throw new Error("--naming-reference requires native direct translation");
    const planningMode = identifierValue(values, "--planning-mode");
    if (planningMode !== undefined && planningMode !== "source" && planningMode !== "supervised") throw new Error("--planning-mode must be source or supervised");
    const supervisorMode = identifierValue(values, "--supervisor");
    if (supervisorMode !== undefined && supervisorMode !== "bounded" && supervisorMode !== "off") throw new Error("--supervisor must be bounded or off");
    if (worker !== undefined && supervisorMode === "bounded") throw new Error("bounded supervisor requires native Pi; do not combine it with --worker");
    const chapterReviewMode = identifierValue(values, "--chapter-review") ?? (planningMode === "source" ? "bounded" : undefined);
    if (planningMode === "source" && (worker !== undefined || supervisorMode === "off" || chapterReviewMode !== "bounded")) {
      throw new Error("source planning requires native bounded supervision and chapter review");
    }
    if (chapterReviewMode !== undefined && chapterReviewMode !== "off" && chapterReviewMode !== "bounded") throw new Error("--chapter-review must be bounded or off");
    if (chapterReviewMode === "bounded" && (worker !== undefined || supervisorMode === "off")) throw new Error("chapter review requires the native bounded supervisor");
    if (workflow === "direct" && (worker !== undefined || supervisorMode === "bounded" || chapterReviewMode === "bounded" || planningMode !== undefined))
      throw new Error("direct workflow requires native generation without legacy planning or review options");
    const workerProfile = pathValue(values, "--worker-profile", false);
    if (worker === "external" && workerProfile === undefined) throw new Error("--worker-profile is required with --worker external");
    if (worker !== "external" && workerProfile !== undefined) throw new Error("--worker-profile requires --worker external");
    const config = pathValue(values, "--config", worker === undefined);
    const openCodeAuth = pathValue(values, "--opencode-auth", false);
    const codexModel = identifierValue(values, "--codex-model");
    const codexContextWindow = positiveFlag(values, "--codex-context-window");
    const codexMaxOutputTokens = positiveFlag(values, "--codex-max-output-tokens");
    const codexExecutable = pathValue(values, "--codex-executable", false);
    const requestedConcurrency = positiveFlag(values, "--max-concurrency");
    const hasCodexOnlyOption = codexModel !== undefined
      || codexContextWindow !== undefined
      || codexMaxOutputTokens !== undefined
      || codexExecutable !== undefined;
    if (worker === "codex") {
      if (config !== undefined) {
        throw new Error("--worker codex cannot be combined with --config");
      }
      if (openCodeAuth !== undefined) {
        throw new Error("--worker codex cannot be combined with --opencode-auth");
      }
      if (codexModel === undefined) {
        throw new Error("--codex-model is required with --worker codex");
      }
      if (requestedConcurrency !== undefined && requestedConcurrency !== 1) {
        throw new Error("Codex worker requires --max-concurrency 1");
      }
      if (runMode !== "quality") {
        throw new Error("Codex worker currently supports only quality run mode");
      }
    } else if (hasCodexOnlyOption) {
      throw new Error("--codex-model requires --worker codex");
    }
    if (worker === "external") {
      if (config !== undefined || openCodeAuth !== undefined) throw new Error("--worker external cannot be combined with --config or --opencode-auth");
      if (requestedConcurrency !== undefined && requestedConcurrency !== 1) throw new Error("external worker requires --max-concurrency 1");
      if (runMode !== "quality") throw new Error("external worker supports quality run mode");
    }
    return {
      command: "book-run",
      ...(directProtocolVersion ? { directProtocolVersion } : {}), ...(postPolish ? { postPolish } : {}),
      ...(polishEnabled ? { polishLimits: polishLimits(values) } : {}),
      ...(namingReference === undefined ? {} : { namingReference }),
      ...(workflow === undefined ? {} : { workflow }),
      ...(planningMode === undefined ? {} : { planningMode }),
      deliveryMode: deliveryModeFlag(values),
      ...(supervisorMode === undefined ? {} : { supervisorMode }),
      ...(chapterReviewMode === undefined ? {} : { chapterReviewMode }),
      taskContextFile: pathValue(values, "--task-context-file", false),
      manifest: pathValue(values, "--manifest"),
      legacyV4Db: pathValue(values, "--v4-db", false),
      store: pathValue(values, "--store"),
      ...(config === undefined ? {} : { config }),
      output: pathValue(values, "--output", false),
      ...(openCodeAuth === undefined ? {} : { openCodeAuth }),
      runId: identifierValue(values, "--run"),
      maxWindows: positiveFlag(values, "--max-windows"),
      maxConcurrency: worker === undefined ? requestedConcurrency : 1,
      runMode,
      optimizationProfile: explicitProfile ?? legacyProfile,
      schedulerMode: schedulerModeFlag(values, "--scheduler-mode"),
      runtimeProfileStore: pathValue(
        values,
        "--runtime-profile-store",
        false,
      ),
      maxInFlightTokens: positiveFlag(values, "--max-in-flight-tokens"),
      maxAttempts: positiveFlag(values, "--max-attempts"),
      hardDeadlineMs: positiveFlag(values, "--hard-deadline-ms"),
      maxBlocks: positiveFlag(values, "--max-blocks"),
      maxSourceTokens: positiveFlag(values, "--max-source-tokens"),
      styleProfile: pathValue(values, "--style-profile", false),
      prompt: identifierValue(values, "--prompt"),
      glossary: pathValue(values, "--glossary", false),
      ...(worker === undefined ? {} : { worker }),
      ...(workerProfile === undefined ? {} : { workerProfile }),
      ...(codexModel === undefined ? {} : { codexModel }),
      ...(codexContextWindow === undefined ? {} : { codexContextWindow }),
      ...(codexMaxOutputTokens === undefined ? {} : { codexMaxOutputTokens }),
      ...(codexExecutable === undefined ? {} : { codexExecutable }),
    };
  }
  if (action === "status") {
    const { values } = parseFlags(
      argv.slice(2),
      "book status",
      ["--store", "--run"],
    );
    return {
      command: "book-status",
      store: pathValue(values, "--store"),
      runId: identifierValue(values, "--run"),
    };
  }
  if (action === "export") {
    const { values, booleans } = parseFlags(
      argv.slice(2),
      "book export",
      ["--store", "--output", "--run", "--delivery-mode"],
      ["--allow-incomplete"],
    );
    return {
      command: "book-export",
      deliveryMode: deliveryModeFlag(values),
      store: pathValue(values, "--store"),
      output: pathValue(values, "--output"),
      runId: identifierValue(values, "--run"),
      allowIncomplete: booleans.has("--allow-incomplete"),
    };
  }
  throw new Error(`unknown book action: ${action}`);
}

function deliveryModeFlag(values: ReadonlyMap<string, string>): "standard" | "strict" | undefined {
  const mode = values.get("--delivery-mode");
  if (mode !== undefined && mode !== "standard" && mode !== "strict") throw new Error("--delivery-mode must be standard or strict");
  return mode;
}

function requireOption(options: CliOptions, name: keyof CliOptions): string {
  const value = options[name];
  if (typeof value !== "string") {
    throw new Error(`missing ${String(name)}`);
  }
  return value;
}

function loadRuntimeConfig(options: CliOptions, legacyDeepSeek = false) {
  return loadPilotConfig(requireOption(options, "config"), "draft", {
    legacyDeepSeek, openCodeAuthPath: options.openCodeAuth,
  });
}

/**
 * Project one credential-bearing config into the immutable runtime choices for
 * a translation run.  Only model/stream closures enter this object; it is not
 * serialized or persisted by the CLI.
 */
export function buildTranslationRuntimeSet(
  config: PilotModelConfig,
  mode: TranslationRunMode,
  factories: Pick<CliRuntimeDependencies, "createModel" | "createStreamFn">,
): TranslationRuntimeSet {
  const makeRuntime = (candidate: PilotModelConfig) => ({
    // `withReasoningEffort` is the validation boundary for both source and
    // derived configs, so this narrow cast cannot introduce an unchecked wire value.
    effort: candidate.reasoningEffort as ProviderEffort,
    model: factories.createModel(candidate),
    streamFn: factories.createStreamFn(candidate),
    thinkingLevel: candidate.reasoningEffort === "off"
      ? "off" as const
      : toInternalThinking(candidate.reasoningEffort as ProviderEffort),
  });
  const qualityConfig = withReasoningEffort(config, config.reasoningEffort);
  const provider = providerRegistry.get(configuredProviderId(config.provider));
  const supportedEfforts = provider.capabilities.efforts;
  // Some routes encode effort in the model ID and accept no effort parameter.
  if (!supportedEfforts.length) {
    const primary = makeRuntime(qualityConfig);
    return { mode, primary, escalation: primary, variants: [primary] };
  }
  if (!supportedEfforts.includes(
    qualityConfig.reasoningEffort as ProviderEffort,
  )) {
    throw new TypeError(
      `${provider.id} does not support reasoning effort: ${qualityConfig.reasoningEffort}`,
    );
  }
  const variantsByEffort = new Map(
    (mode === "quality" ? [qualityConfig.reasoningEffort as ProviderEffort] : supportedEfforts).map((effort) => [
      effort,
      makeRuntime(withReasoningEffort(qualityConfig, effort)),
    ]),
  );
  const primaryEffort = mode === "fast"
    ? supportedEfforts[0]!
    : qualityConfig.reasoningEffort as ProviderEffort;
  const primary = variantsByEffort.get(primaryEffort);
  const escalation = variantsByEffort.get(
    qualityConfig.reasoningEffort as ProviderEffort,
  );
  if (primary === undefined || escalation === undefined) {
    throw new TypeError("translation runtime variants are incomplete");
  }
  return {
    mode,
    primary,
    escalation,
    variants: validateRuntimeVariants([...variantsByEffort.values()]),
  };
}

export function buildCodexTranslationRuntimeSet(
  options: CodexExecRuntimeOptions & {
    readonly executionPolicy?: TranslationExecutionPolicy;
  },
  factory: (
    runtimeOptions: CodexExecRuntimeOptions,
  ) => ReturnType<typeof createCodexExecRuntime> = createCodexExecRuntime,
): TranslationRuntimeSet {
  const { executionPolicy, ...runtimeOptions } = options;
  const created = factory({ ...runtimeOptions, reasoningEffort: "high" });
  const runtime = {
    effort: "high" as const,
    thinkingLevel: "high" as const,
    model: created.model,
    streamFn: created.streamFn,
    ...(executionPolicy === undefined ? {} : { executionPolicy }),
  };
  return {
    mode: "quality",
    primary: runtime,
    escalation: runtime,
    variants: validateRuntimeVariants([runtime]),
  };
}

export async function main(
  argv = process.argv.slice(2),
  dependencyOverrides: Partial<CliRuntimeDependencies> = {},
): Promise<void> {
  const options = parseArgs(argv);
  if (options.command === "book-polish-status") {
    console.log(JSON.stringify(polishStatus(requireOption(options, "output")), null, 2)); return;
  }
  if (options.command === "book-polish-scan" || options.command === "book-polish-run") {
    const base = { storePath: requireOption(options, "store"), runId: requireOption(options, "runId"), manifestPath: requireOption(options, "manifest") };
    if (options.command === "book-polish-scan") {
      const result = JSON.stringify(await scanOverviewPolish(base), null, 2);
      if (options.output) writeFileSync(options.output, result + "\n", { flag: "wx" });
      console.log(result); return;
    }
    const primary = buildTranslationRuntimeSet(loadRuntimeConfig(options), "quality", {
      createModel: dependencyOverrides.createModel ?? createConfiguredModel, createStreamFn: dependencyOverrides.createStreamFn ?? createConfiguredStreamFn,
    }).primary;
    const report = await runOverviewPolish({ ...base, output: requireOption(options, "output"), mode: options.postPolish === "report" ? "report" : "auto",
      runtime: primary, limits: options.polishLimits! });
    console.log(JSON.stringify(report, null, 2)); return;
  }
  if (options.command === "book-review-status") {
    console.log(JSON.stringify(readOmissionReviewStatus(requireOption(options, "output")), null, 2)); return;
  }
  if (options.command === "book-review-scan" || options.command === "book-review-run") {
    const currentInput = () => loadOmissionReviewInput(requireOption(options, "store"), requireOption(options, "runId"));
    if (options.command === "book-review-scan") {
      const plan = buildOmissionReviewPlan(currentInput(), { maxCandidates: options.reviewMaxCandidates!, sampleCount: options.reviewSamples!, seed: options.reviewSeed! });
      writeFileSync(requireOption(options, "output"), `${JSON.stringify(plan, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      console.log(JSON.stringify({ ...plan, modelCalls: 0 }, null, 2)); return;
    }
    const plan = JSON.parse(readFileSync(requireOption(options, "input"), "utf8")) as OmissionReviewPlan;
    validateOmissionReviewPlan(plan);
    if (buildOmissionReviewPlan(currentInput(), plan.options).planHash !== plan.planHash) throw new Error("stale review plan: source or translation changed");
    const runtime = buildTranslationRuntimeSet(loadRuntimeConfig(options), "quality", {
      createModel: dependencyOverrides.createModel ?? createConfiguredModel, createStreamFn: dependencyOverrides.createStreamFn ?? createConfiguredStreamFn,
    }).primary;
    const result = await runOmissionReview({ plan, currentInput, model: runtime.model, streamFn: runtime.streamFn,
      thinkingLevel: runtime.thinkingLevel, outputDirectory: requireOption(options, "output"),
      limits: { maxCalls: options.reviewMaxCalls!, maxTokens: options.reviewMaxTokens!, maxOutputTokens: options.reviewMaxOutputTokens! }, deadlineMs: options.hardDeadlineMs });
    console.log(JSON.stringify(result, null, 2));
    if (!["complete", "budget_exhausted"].includes(result.stoppedReason)) throw new CliCommandError("OMISSION_REVIEW_STOPPED", result.stoppedReason);
    return;
  }
  if (options.command === "book-quality-status" || options.command === "book-quality-rework") {
    const store = options.command === "book-quality-status"
      ? LosslessBookStore.openReadOnly(requireOption(options, "store")) : new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = requireOption(options, "runId");
      if (options.command === "book-quality-rework") {
        const request = JSON.parse(readFileSync(requireOption(options, "input"), "utf8")) as QualityReworkRequest;
        store.requestQualityRework(runId, request);
      }
      console.log(JSON.stringify({ schema: "folioloom-quality-status-1", runId, items: new QualityQueue(runId, store).items() }, null, 2));
    } finally { store.close(); }
    return;
  }
  if (options.command === "book-supervisor-status" || options.command === "book-supervisor-release") {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = requireOption(options, "runId");
      if (options.command === "book-supervisor-release") store.releaseSupervisionPause(runId, requireOption(options, "requestId"), requireOption(options, "supervisorReason"));
      console.log(JSON.stringify({ schema: "folioloom-supervision-status-1", runId, records: store.supervisionRecords(runId) }, null, 2));
    } finally { store.close(); }
    return;
  }
  if (options.command.startsWith("book-knowledge-")
    || options.command.startsWith("book-retrofit-")) {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = requireOption(options, "runId");
      const control = new TerminologyControlService(store, runId);
      if (options.command === "book-knowledge-list") {
        console.log(JSON.stringify({
          schema: "folioloom-knowledge-list-1",
          state: store.knowledgeState(runId),
          records: store.knowledgeQuerySource(runId).listKnowledgeRecords(),
        }, null, 2));
        return;
      }
      if (options.command === "book-knowledge-term-upsert") {
        const raw = JSON.parse(
          readFileSync(requireOption(options, "input"), "utf8"),
        ) as unknown;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("term-upsert input must be a JSON object");
        }
        const request = validateCommitKnowledgeCommandsRequest({
          ...(raw as Record<string, unknown>),
          runId,
        });
        if (request.commands.some((command) =>
          command.type !== "upsert" || command.objectType !== "term")) {
          throw new Error("term-upsert input accepts only term upsert commands");
        }
        const { runId: _runId, ...localRequest } = request;
        console.log(JSON.stringify(control.submit(localRequest), null, 2));
        return;
      }
      if (options.command === "book-knowledge-queue-status") {
        console.log(JSON.stringify({
          schema: "folioloom-knowledge-queue-1",
          items: control.queue(),
        }, null, 2));
        return;
      }
      if (options.command === "book-knowledge-queue-cancel") {
        console.log(JSON.stringify({
          requestId: requireOption(options, "requestId"),
          cancelled: control.cancelQueued(requireOption(options, "requestId")),
        }, null, 2));
        return;
      }
      if (options.command === "book-retrofit-plan") {
        const state = store.knowledgeState(runId);
        console.log(JSON.stringify(control.planRetrofit({
          requestId: requireOption(options, "requestId"),
          ruleRevisionId: requireOption(options, "revisionId"),
          expectedGeneration: state.generation,
          expectedSnapshotId: state.snapshotId,
        }), null, 2));
        return;
      }
      if (options.command === "book-retrofit-apply") {
        console.log(JSON.stringify(control.applyRetrofit(
          requireOption(options, "jobId"),
          requireOption(options, "planHash"),
        ), null, 2));
        return;
      }
      if (options.command === "book-retrofit-status") {
        console.log(JSON.stringify(
          options.jobId === undefined
            ? { schema: "folioloom-term-retrofit-jobs-1", items: control.retrofits() }
            : control.retrofit(options.jobId),
          null,
          2,
        ));
        return;
      }
      console.log(JSON.stringify(control.rollbackRetrofit(
        requireOption(options, "jobId"),
      ), null, 2));
      return;
    } finally {
      store.close();
    }
  }
  if (options.command === "book-scope") {
    const ledger = SourceLedger.open(requireOption(options, "manifest"));
    const plan = createScopePlan(ledger);
    if (options.output) writeFileSync(options.output, `${JSON.stringify(plan, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    console.log(JSON.stringify({ scope: ledger.scope ?? null, sourceVersion: ledger.sourceVersion,
      sections: ledger.canonicalSegments, plan }, null, 2));
    return;
  }
  if (options.command === "book-import") {
    const result = await importSource({
      sourcePath: requireOption(options, "source"),
      projectDirectory: requireOption(options, "project"),
      sourceLanguage: requireOption(options, "sourceLanguage"),
      ...(options.originalManifest === undefined ? {} : { originalManifestPath: options.originalManifest }),
      ...(options.scopePlan === undefined ? {} : { scopePlan: JSON.parse(readFileSync(options.scopePlan, "utf8")) as SourceScopePlan }),
      ...(options.sourceEncoding === undefined
        ? {}
        : { explicitEncoding: options.sourceEncoding }),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (options.command === "book-preflight") {
    console.log(JSON.stringify(preflightBook(requireOption(options, "db"), {
      maxBlocks: options.maxBlocks,
      maxSourceTokens: options.maxSourceTokens,
    }), null, 2));
    return;
  }
  if (options.command === "book-doctor") {
    console.log(JSON.stringify(doctorBook(requireOption(options, "manifest"), {
      maxBlocks: options.maxBlocks,
      maxSourceTokens: options.maxSourceTokens,
    }, options.glossary), null, 2));
    return;
  }
  if (options.command === "book-audit") {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const report = auditLosslessBookExport(
        store,
        requireOption(options, "runId"),
      ).audit;
      console.log(JSON.stringify(report, null, 2));
      if (report.incidentCodes.length > 0 && !((options.deliveryMode ?? report.deliveryMode) === "standard" && report.deliveryReady)) {
        throw new CliCommandError(
          "BOOK_AUDIT_FAILED",
          `integrity incidents: ${report.incidentCodes.join(",")}`,
        );
      }
    } finally {
      store.close();
    }
    return;
  }
  if (options.command === "book-migrate-v1") {
    console.log(JSON.stringify(importLegacyV1({
      legacyStorePath: requireOption(options, "legacyStore"),
      manifestPath: requireOption(options, "manifest"),
      storePath: requireOption(options, "store"),
    }), null, 2));
    return;
  }
  if (options.command === "book-verify-export") {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = requireOption(options, "runId");
      const audit = auditLosslessBookExport(store, runId).audit;
      const deliveryMode = options.deliveryMode ?? audit.deliveryMode;
      const paths = losslessBookArtifactPaths(
        requireOption(options, "output"),
        deliveryMode === "standard" ? audit.deliveryReady : audit.complete,
        undefined,
        deliveryMode,
      );
      const result = verifyExport(
        options.epub === undefined ? paths : { ...paths, epub: options.epub },
        store,
        runId,
        deliveryMode,
      );
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) {
        throw new CliCommandError(
          "BOOK_EXPORT_VERIFICATION_FAILED",
          `export incidents: ${result.incidentCodes.join(",")}`,
        );
      }
    } finally {
      store.close();
    }
    return;
  }
  if (options.command === "book-direct-recovery-release" || options.command === "book-direct-recovery-extend-budget") {
    const request = JSON.parse(readFileSync(requireOption(options, "input"), "utf8").replace(/^\uFEFF/u, ""));
    const apply = options.command === "book-direct-recovery-release" ? releaseDirectTransportRecovery : extendDirectTokenBudget;
    console.log(JSON.stringify(apply(requireOption(options, "store"), requireOption(options, "runId"), request), null, 2));
    return;
  }
  if (options.command === "book-direct-recovery-status") {
    const store = LosslessBookStore.openReadOnly(requireOption(options, "store"));
    try { console.log(JSON.stringify(directRecoveryStatus(store, requireOption(options, "runId"), options.maxAttempts), null, 2)); }
    finally { store.close(); }
    return;
  }
  if (options.command === "book-direct-naming-status") {
    const store = LosslessBookStore.openReadOnly(requireOption(options, "store"));
    try { console.log(JSON.stringify(directNamingStatus(store, requireOption(options, "runId")), null, 2)); }
    finally { store.close(); }
    return;
  }
  if (options.command === "book-recover") {
    const storePath = requireOption(options, "store");
    const runId = requireOption(options, "runId");
    const incidentCode = options.incidentCode;
    if (incidentCode === undefined) {
      throw new Error("missing incidentCode");
    }
    const store = new LosslessBookStore(storePath);
    let recoveryContext: BookContext | undefined;
    try {
      const incident = createStoreRecoveryIncident(
        store,
        runId,
        incidentCode,
        loadAttemptedRecoveryStrategies(storePath, runId, incidentCode),
      );
      const rule = projectRecoveryRule(incidentCode, incident.attemptedStrategies);
      if (options.manifest !== undefined) {
        recoveryContext = BookContext.openLossless({ manifestPath: options.manifest });
      }
      let planner: RecoveryAgent | undefined;
      if (rule.deterministic === null
        && rule.allowed.length > 0
        && rule.maxAttempts === 1
        && options.config !== undefined) {
        const recoveryRuntime: CliRuntimeDependencies = {
          createModel: dependencyOverrides.createModel ?? createConfiguredModel,
          createStreamFn: dependencyOverrides.createStreamFn ?? createConfiguredStreamFn,
        };
        const config = loadRuntimeConfig(options);
        planner = new RecoveryAgent(new PiRuntime(), {
          model: recoveryRuntime.createModel(config),
          streamFn: recoveryRuntime.createStreamFn(config),
          budget: new BudgetLedger({
            modelCalls: 1,
            recoveryTurns: 1,
            recoveryToolCalls: 5,
          }),
          deadlineMs: options.hardDeadlineMs,
        });
      }
      const result = await new RecoveryEngine({
        kernel: new StoreRecoveryKernel(store, storePath, recoveryContext === undefined
          ? undefined
          : {
              sourceText: recoveryContext.sourceLedger.sourceText,
              certifiedSource: recoveryContext.certifiedSource!,
              annotations: recoveryContext.annotations,
              rawHashVerified: true,
            }),
        ...(planner === undefined ? {} : { planner }),
      }).recover(incident);
      console.log(JSON.stringify(result, null, 2));
    } finally {
      recoveryContext?.close();
      store.close();
    }
    return;
  }
  if (options.command === "book-status") {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = resolveRunSelection(store, options.runId, "read") as string;
      const state = store.auditState(runId);
      console.log(JSON.stringify({
        schema: "v5-book-status-1",
        runId,
        sourceVersion: state.sourceVersion,
        protocolVersion: state.protocolVersion,
        modelId: state.modelId,
        deliveryMode: store.deliveryMode(runId) ?? "strict",
        quality: new QualityQueue(runId, store).items(),
        automaticRecovery: store.recoveryRecords(runId),
        runMetadata: state.runMetadata,
        status: store.statusSummary(runId),
        supervision: summarizeSupervision((state.runMetadata as { supervision?: { mode?: string } } | undefined)?.supervision?.mode === "bounded" ? "bounded" : "off", store.supervisionRecords(runId), store.allWindows(runId), store.activeTranslations(runId)),
        windows: store.allWindows(runId),
      }, null, 2));
    } finally {
      store.close();
    }
    return;
  }
  if (options.command === "book-export") {
    const store = new LosslessBookStore(requireOption(options, "store"));
    try {
      const runId = resolveRunSelection(store, options.runId, "read") as string;
      const recovery = new AutomaticRecovery({ runId, store });
      console.log(JSON.stringify(await recovery.exportStep(`export:${resolve(requireOption(options, "output"))}:text`, () => writeLosslessBookArtifacts(
        store,
        runId,
        requireOption(options, "output"),
        { allowIncomplete: options.allowIncomplete, deliveryMode: options.deliveryMode },
      )), null, 2));
    } finally {
      store.close();
    }
    return;
  }

  const runtime: CliRuntimeDependencies = {
    createModel: dependencyOverrides.createModel ?? createConfiguredModel,
    createStreamFn: dependencyOverrides.createStreamFn ?? createConfiguredStreamFn,
  };
  if (options.command === "book-run") {
    const selectionStore = new LosslessBookStore(requireOption(options, "store"));
    let selectedRunId: string | undefined;
    let selectedRun: ReturnType<LosslessBookStore["listTranslationRuns"]>[number] | undefined;
    try {
      selectedRunId = resolveRunSelection(selectionStore, options.runId, "run");
      selectedRun = selectionStore.listTranslationRuns()
        .find((run) => run.runId === selectedRunId);
    } finally {
      selectionStore.close();
    }
    const taskContext = options.taskContextFile === undefined ? undefined
      : new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(options.taskContextFile));
    const workflow = options.workflow ?? (selectedRun
      ? (selectedRun.metadata as { workflow?: { name?: string } } | undefined)?.workflow?.name === "direct" ? "direct" : "supervised"
      : options.worker || options.planningMode || options.supervisorMode === "bounded" || options.chapterReviewMode === "bounded" ? "supervised" : "direct");
    const supervisorMode = options.supervisorMode ?? (selectedRun === undefined
      ? workflow === "direct" || options.worker !== undefined ? "off" : "bounded"
      : (selectedRun.metadata as { supervision?: { mode?: string } } | undefined)?.supervision?.mode === "bounded" ? "bounded" : "off");
    const planningMode = options.planningMode ?? ((selectedRun?.metadata as { sourceExecutionPlan?: unknown } | undefined)?.sourceExecutionPlan
      ? "source" : "supervised");
    const chapterReviewMode = options.chapterReviewMode
      ?? (planningMode === "source" || (selectedRun?.metadata as { chapterReview?: { mode?: string } } | undefined)?.chapterReview?.mode === "bounded" ? "bounded" : "off");
    if ((options.directProtocolVersion || options.polishLimits) && workflow !== "direct") throw new Error("selected run requires supervised workflow");
    if (options.namingReference && workflow !== "direct") throw new Error("--naming-reference requires native direct translation");
    const namingReferences = options.namingReference ? loadNamingReferences(options.namingReference) : undefined;
    const style = loadStyleProfile({
      ...(options.styleProfile === undefined ? {} : { profilePath: options.styleProfile }),
      ...(options.prompt === undefined ? {} : { cliPrompt: options.prompt }),
    });
    const glossary = options.glossary === undefined
      ? undefined
      : loadGlossaryForManifest({
        manifestPath: requireOption(options, "manifest"),
        ...(options.legacyV4Db === undefined
          ? {}
          : { legacyV4DbPath: options.legacyV4Db }),
        glossaryPath: options.glossary,
      });
    const baseRunMetadata = runMetadataForStyle(
      style,
      runMetadataForGlossary(glossary, selectedRun?.metadata),
    );
    const optimizationProfile = options.optimizationProfile
      ?? profileFromLegacyRunMode(options.runMode ?? "quality");
    const schedulerMode = options.schedulerMode ?? "off";
    const schedulerMetadata = runMetadataForScheduler(
      baseRunMetadata,
      optimizationProfile,
      schedulerMode,
      selectedRun !== undefined,
    );
    const executionBackendMetadata = runMetadataForExecutionBackend(
      schedulerMetadata,
      options.worker === "codex" ? "codex-exec" : options.worker === "external" ? "external-worker" : "provider-api",
      selectedRun !== undefined,
    );
    const codexPolicy = options.worker === "codex"
      ? codexFilePolicyForRun(
        executionBackendMetadata,
        selectedRun !== undefined,
      )
      : { metadata: executionBackendMetadata };
    const externalProfile = options.worker === "external" ? loadWorkerProfile(requireOption(options, "workerProfile")) : undefined;
    const runMetadata = externalProfile === undefined ? codexPolicy.metadata : workerRunMetadata(codexPolicy.metadata, externalProfile, selectedRun !== undefined);
    const savedNative = selectedRun?.metadata as {
      createdBy?: string;
      cliEndpoint?: { provider: string; urlHash: string };
      workflow?: { version?: string };
      translationRuntime?: { primary?: { provider?: string } };
    } | undefined;
    // Older CLI aliases used the DeepSeek wire adapter. Keep its identity when resuming them.
    const legacyDeepSeek = savedNative?.cliEndpoint === undefined && (
      (!["direct-translation-6", "direct-translation-7", "direct-translation-8"].includes(savedNative?.workflow?.version ?? "")
        && savedNative?.translationRuntime?.primary?.provider === "folioloom-deepseek")
      || (workflow === "supervised" && savedNative?.createdBy === "book-cli")
    );
    const runtimeSet = options.worker === "codex"
      ? buildCodexTranslationRuntimeSet({
        modelId: requireOption(options, "codexModel"),
        ...(codexPolicy.executionPolicy === undefined
          ? {}
          : { executionPolicy: codexPolicy.executionPolicy }),
        ...(options.codexContextWindow === undefined
          ? {}
          : { contextWindow: options.codexContextWindow }),
        ...(options.codexMaxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: options.codexMaxOutputTokens }),
        ...(options.codexExecutable === undefined
          ? {}
          : { executable: options.codexExecutable }),
      }, dependencyOverrides.createCodexRuntime ?? createCodexExecRuntime)
      : externalProfile !== undefined
        ? (() => {
          const created = createExternalWorkerRuntime(externalProfile);
          const variant = {...created, effort: "off" as const, thinkingLevel: "off" as const};
          return {mode: "quality" as const, primary: variant, escalation: variant, variants: validateRuntimeVariants([variant])};
        })()
      : buildTranslationRuntimeSet(
        loadRuntimeConfig(options, legacyDeepSeek),
        options.runMode ?? "quality",
        runtime,
      );
    const model = runtimeSet.primary.model;
    const cliEndpoint = { provider: model.provider, urlHash: createHash("sha256").update(model.baseUrl ?? "").digest("hex") };
    if (savedNative?.cliEndpoint && (savedNative.cliEndpoint.provider !== cliEndpoint.provider
      || savedNative.cliEndpoint.urlHash !== cliEndpoint.urlHash)) {
      throw new Error("translation runtime endpoint mismatch; resume requires the original provider");
    }
    const bookRunner = dependencyOverrides.runBook
      ?? ((runOptions: RuntimeAwareBookRunOptions) => runBook(runOptions));
    const runId = selectedRunId ?? randomUUID();
    const profileStorePath = options.runtimeProfileStore
      ?? join(homedir(), ".folioloom", "runtime-profiles.db");
    mkdirSync(dirname(profileStorePath), { recursive: true });
    const runtimeProfileStore =
      dependencyOverrides.createRuntimeProfileStore?.(profileStorePath)
      ?? new RuntimeProfileStore(profileStorePath);
    let result: LosslessBookRunResult;
    try {
      result = await bookRunner({
        workflow,
        ...(options.directProtocolVersion ? { directProtocolVersion: options.directProtocolVersion } : {}),
        planningMode,
        supervisorMode,
        chapterReviewMode,
        deliveryMode: options.deliveryMode,
        ...(taskContext === undefined ? {} : { taskContext }),
        manifestPath: requireOption(options, "manifest"),
        ...(options.legacyV4Db === undefined ? {} : { legacyV4DbPath: options.legacyV4Db }),
        storePath: requireOption(options, "store"),
        runMeta: selectedRun === undefined
          ? {
              runId,
              protocolVersion: LOSSLESS_BOOK_PROTOCOL_VERSION,
              modelId: runtimeSet.primary.model.id,
              metadata: workflow === "supervised" && options.worker === undefined ? { ...runMetadata as object, cliEndpoint } : runMetadata,
            }
          : {
              runId,
              protocolVersion: selectedRun.protocolVersion,
              modelId: selectedRun.modelId,
              metadata: runMetadata,
            },
        model: runtimeSet.primary.model,
        streamFn: runtimeSet.primary.streamFn,
        runtimeSet,
        optimizationProfile,
        schedulerMode,
        runtimeProfileStore,
        styleState: style.styleState,
        ...(namingReferences === undefined ? {} : { namingReferences }),
        ...(glossary === undefined ? {} : { glossary }),
        windowOptions: {
          maxBlocks: options.maxBlocks,
          maxSourceTokens: options.maxSourceTokens,
        },
        maxWindows: options.maxWindows,
        maxConcurrency: options.maxConcurrency,
        maxInFlightTokens: options.maxInFlightTokens,
        maxAttempts: options.maxAttempts,
        hardDeadlineMs: options.hardDeadlineMs,
      });
    } finally {
      runtimeProfileStore.close();
    }
    if (result.scheduler !== undefined) {
      const schedulerStore = new LosslessBookStore(
        requireOption(options, "store"),
      );
      try {
        const durableScheduler = schedulerStore.loadSchedulerMetrics(runId, {
          mode: schedulerMode,
          profile: optimizationProfile,
          tokenIncreaseCap:
            optimizationPolicy(optimizationProfile).tokenIncreaseCap,
          enforceDispatchLifecycle: true,
        });
        if (durableScheduler !== undefined) {
          result = {
            ...result,
            scheduler: durableScheduler,
          };
        }
      } finally {
        schedulerStore.close();
      }
    }
    const polish = options.polishLimits && (result.outcome === "completed" || result.outcome === "completed_with_warnings")
      ? await runOverviewPolish({ storePath: requireOption(options, "store"), manifestPath: requireOption(options, "manifest"), runId,
        mode: options.postPolish === "auto" ? "auto" : "report", limits: options.polishLimits, runtime: runtimeSet.primary,
        output: join(options.output ?? dirname(requireOption(options, "store")), "polish-" + createHash("sha256").update(runId).digest("hex").slice(0,12) + "-" + options.postPolish) }) : undefined;
    let artifacts: BookArtifactPaths | null = result.artifacts;
    if (options.output !== undefined) {
      const store = new LosslessBookStore(requireOption(options, "store"));
      try {
        artifacts = writeLosslessBookArtifacts(store, runId, options.output, {
          allowIncomplete: true,
          scheduler: result.scheduler,
        });
      } finally {
        store.close();
      }
    }
    console.log(JSON.stringify({ ...result, artifacts, ...(polish ? { polish } : {}) }, null, 2));
    return;
  }

  const config = loadRuntimeConfig(options);
  const model = runtime.createModel(config);
  const streamFn = runtime.createStreamFn(config);
  const db = requireOption(options, "db");
  const indexes = options.globalIndexes ?? [];
  const preflight = preflightPilot(db, indexes);
  console.log(JSON.stringify({
    mode: "cold-preview",
    ...preflight,
    model: config.toJSON(),
  }, null, 2));
  if (options.preflightOnly) {
    return;
  }
  const result = await runPilot({
    dbPath: db,
    outputDir: requireOption(options, "output"),
    globalIndexes: indexes,
    model,
    streamFn,
  });
  console.log(JSON.stringify({
    status: result.status,
    translations: result.translations.length,
    metrics: result.metrics,
    artifacts: result.artifacts,
  }, null, 2));
}

const entry = process.argv[1] === undefined
  ? undefined
  : pathToFileURL(resolve(process.argv[1])).href;
if (entry === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(JSON.stringify(cliErrorPayload(error)));
    process.exitCode = 1;
  });
}
