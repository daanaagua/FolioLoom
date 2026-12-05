import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PiRuntime, ModelProviderError, piRunUsageComplete, type PiRunResult } from "../agents/pi-runtime.js";
import { bindTaskContext, taskContextMetadata } from "../agents/task-context.js";
import { BudgetLedger } from "../kernel/budget.js";
import { RunLease } from "../kernel/run-lease.js";
import { createKnowledgeSnapshot } from "../knowledge/snapshot.js";
import { canonicalJson } from "../knowledge/knowledge-store.js";
import { SourceLedger } from "../source/source-ledger.js";
import { isEpubStructureOnlyText, stripEpubStructuralMarkers } from "../source/epub-structure.js";
import { LosslessBookStore } from "../storage/lossless-book-store.js";
import type { LosslessBookRunOptions, LosslessBookRunResult } from "./book-runner.js";
import { BookContext } from "./book-context.js";
import { planBookWindows } from "./window-planner.js";
import type { TranslationRuntime } from "./types.js";
import { AdmissionController } from "./admission-controller.js";
import type { LedgerEvent } from "./token-ledger.js";
import { emptyRevalidationDrainReport } from "./revalidation-executor.js";
import { DirectNameWave } from "./direct-name-wave.js";
import { preflightProviderStream } from "../providers/preflight.js";
import { directAttemptLimit, directBaseAttemptLimit, directTokenBudget } from "./direct-recovery.js";
import { conservesDialogue, factDescription, normalizePolishQuotes, polishLayout, structureFacts } from "./polish-structure.js";
import { migrateUses } from "./polish-receipts.js";
import { DIRECT_EARLY_CONTINUITY_PROMPT, DIRECT_POLISH_VERSION, DIRECT_CONTINUITY_VERSION, DIRECT_CONTINUITY_SYSTEM_PROMPT, DIRECT_ORDINAL_VERSION, DIRECT_ORDINAL_SYSTEM_PROMPT, DIRECT_COMPACT_VERSION, DIRECT_COMPACT_SYSTEM_PROMPT, buildCompactPrompt, parseCompactTranslation, expandCompactResponse,
  planDirectFragments, fragmentOutputReservation, directGenerationUsage, normalizeNamingReferences, recalledReferences } from "./direct-compact.js";
import { DIRECT_REVISION_SYSTEM_PROMPT, parseRevisionTranslation, planNameRevisionWave, flagMissingReceipts, checkRepairedReceipts, versionedName,
  type RevisionTranslation, type RevisionWindow, type NameRevisionPlan } from "./direct-name-revisions.js";
import { DIRECT_TRANSLATION_VERSION, DIRECT_SYSTEM_PROMPT, DirectOutputError, buildDirectPrompt, directHash,
  DIRECT_MEMORY_VERSION, DIRECT_MEMORY_SYSTEM_PROMPT, DirectNamingConflict, assertDirectNamesCompatible, relevantDirectNames, recallDirectNames,
  DIRECT_TYPED_VERSION, DIRECT_TYPED_SYSTEM_PROMPT, DIRECT_REVISION_VERSION, directNameKey, equivalentDirectRendering, mergeDirectNames,
  directParagraphs, directNameCandidates, parseDirectResponse, directResponseData, diagnoseDirectRepair,
  type DirectName, type DirectParagraph, type DirectRecord, type DirectTranslation } from "./direct-translation.js";

type Fragment = DirectTranslation & Partial<Omit<RevisionTranslation, keyof DirectTranslation>>;

export class DirectRecoveryPausedError extends Error {
  readonly code = "DIRECT_RECOVERY_PAUSED";
  readonly retryable = false;
  constructor(scope: string) { super(`DIRECT_RECOVERY_PAUSED: attempt limit reached for ${scope}; completed work is retained`); }
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  return value;
}

/** One generation session per source window; no model planning, research or semantic review. */
export async function runDirectBook(options: LosslessBookRunOptions): Promise<LosslessBookRunResult> {
  const startedAt = performance.now();
  const runtime: TranslationRuntime = options.runtimeSet?.primary ?? { model: options.model, streamFn: options.streamFn, thinkingLevel: "high" };
  if (runtime.executionPolicy || runtime.model.provider.startsWith("external-")) throw new Error("direct workflow requires the native provider API");
  if (options.supervisorMode === "bounded" || options.chapterReviewMode === "bounded" || options.planningMode === "source")
    throw new Error("direct workflow cannot enable model supervision or chapter review");
  const maxConcurrency = positive(options.maxConcurrency ?? 2, "maxConcurrency");
  if (options.directProtocolVersion !== undefined && ![DIRECT_TRANSLATION_VERSION, DIRECT_MEMORY_VERSION, DIRECT_TYPED_VERSION, DIRECT_REVISION_VERSION, DIRECT_COMPACT_VERSION, DIRECT_ORDINAL_VERSION, DIRECT_CONTINUITY_VERSION, DIRECT_POLISH_VERSION].includes(options.directProtocolVersion))
    throw new Error("unsupported direct protocol selection");
  let maxAttempts = directBaseAttemptLimit([], options.maxAttempts);
  const limit = options.maxWindows ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("maxWindows must be a nonnegative safe integer");
  const runId = options.runMeta.runId;
  if (!runId?.trim()) throw new Error("runMeta.runId is required");
  const context = BookContext.openLossless({ manifestPath: options.manifestPath, legacyV4DbPath: options.legacyV4DbPath });
  mkdirSync(dirname(resolve(options.storePath)), { recursive: true });
  let lease: ReturnType<typeof RunLease.acquire> | undefined;
  let store: LosslessBookStore | undefined;
  try {
    await preflightProviderStream(runtime.streamFn, options.signal, true);
    lease = RunLease.acquire(`${resolve(options.storePath)}.run.lock`, `lossless:${runId}`);
    store = new LosslessBookStore(options.storePath);
    const db = store;
    const existing = db.listTranslationRuns().find(r => r.runId === runId);
    const recordedVersion = (existing?.metadata as any)?.workflow?.version;
    const version = existing ? recordedVersion : options.directProtocolVersion ?? DIRECT_POLISH_VERSION;
    if (existing && options.directProtocolVersion && options.directProtocolVersion !== recordedVersion)
      throw new Error("direct protocol version mismatch");
    let systemPrompt = new Map([
      [DIRECT_TRANSLATION_VERSION, DIRECT_SYSTEM_PROMPT], [DIRECT_MEMORY_VERSION, DIRECT_MEMORY_SYSTEM_PROMPT],
      [DIRECT_TYPED_VERSION, DIRECT_TYPED_SYSTEM_PROMPT], [DIRECT_REVISION_VERSION, DIRECT_REVISION_SYSTEM_PROMPT],
      [DIRECT_COMPACT_VERSION, DIRECT_COMPACT_SYSTEM_PROMPT], [DIRECT_ORDINAL_VERSION, DIRECT_ORDINAL_SYSTEM_PROMPT],
      [DIRECT_CONTINUITY_VERSION, DIRECT_CONTINUITY_SYSTEM_PROMPT],
      [DIRECT_POLISH_VERSION, DIRECT_CONTINUITY_SYSTEM_PROMPT],
    ]).get(version);
    if (!systemPrompt) throw new Error("unsupported direct workflow version");
    const polish = version === DIRECT_POLISH_VERSION;
    const continuity = polish || version === DIRECT_CONTINUITY_VERSION;
    const ordinalIds = continuity || version === DIRECT_ORDINAL_VERSION;
    const fragmentOptions = continuity ? { effort: runtime.effort ?? runtime.thinkingLevel ?? "high", maxVisibleTokens: 8500 } : undefined;
    const compact = ordinalIds || version === DIRECT_COMPACT_VERSION;
    const revisioned = compact || version === DIRECT_REVISION_VERSION;
    const typed = revisioned || version === DIRECT_TYPED_VERSION;
    const learning = typed || version === DIRECT_MEMORY_VERSION;
    const references = normalizeNamingReferences(options.namingReferences ?? []);
    if (!compact && references.length) throw new Error("naming references require direct protocol five or later");
    const blocks = context.losslessBlocks;
    const maxSourceTokens = options.windowOptions?.maxSourceTokens ?? 4_800;
    const windows = planBookWindows(blocks, { ...options.windowOptions,
      targetSourceTokens: options.windowOptions?.targetSourceTokens ?? Math.min(3_600, maxSourceTokens),
      maxSourceTokens, maxBlocks: options.windowOptions?.maxBlocks ?? 6, protocolVersion: options.runMeta.protocolVersion });
    const candidates = directNameCandidates(blocks, context.languageProfile);
    const userNames: DirectName[] = [...context.stableTerms, ...(options.glossary?.stableTerms ?? [])]
      .map(t => ({ source: t.sourceForm, target: t.target, ...(t.applicableBlockIds ? { applicableBlockIds: t.applicableBlockIds } : {}) }))
      .map(n => revisioned ? versionedName({ ...n, policy: "locked", authority: "user" }) : n);
    const modelId = options.runMeta.modelId ?? runtime.model.id;
    if (modelId !== runtime.model.id) throw new Error("direct run model mismatch");
    if (options.glossary?.sourceVersion && options.glossary.sourceVersion !== context.sourceLedger.sourceVersion)
      throw new Error("glossary source version mismatch");
    const identity = { version, promptHash: directHash(systemPrompt), source: context.sourceLedger.sourceVersion,
      plan: windows, candidates, names: userNames, style: options.styleState ?? null,
      ...(compact ? { namingReferences: references, outputPlanning: continuity ? "paragraph-cost-effort-8500" : ordinalIds ? "paragraph-cost-36" : "paragraph-cost-1", recovery: "failure-credit-1" } : {}),
      model: { id: modelId, provider: runtime.model.provider, api: runtime.model.api, baseUrl: runtime.model.baseUrl,
        contextWindow: runtime.model.contextWindow, maxTokens: runtime.model.maxTokens,
        ...(runtime.model.customOptions ? { customOptions: runtime.model.customOptions } : {}),
        effort: runtime.effort ?? null, thinkingLevel: runtime.thinkingLevel ?? "high" },
      taskContext: options.taskContext === undefined ? null : taskContextMetadata(options.taskContext) };
    let identityHash = directHash(identity);
    const recordedHash = (existing?.metadata as any)?.workflow?.identityHash;
    const earlyContinuity = version === DIRECT_CONTINUITY_VERSION && recordedHash !== undefined && recordedHash !== identityHash
      && recordedHash === directHash({ ...identity, promptHash: directHash(DIRECT_EARLY_CONTINUITY_PROMPT) });
    if (earlyContinuity) { systemPrompt = DIRECT_EARLY_CONTINUITY_PROMPT; identityHash = recordedHash; }
    const settledNaming = continuity && !earlyContinuity;
    if (existing && (existing.metadata as any)?.workflow?.name !== "direct") throw new Error("translation workflow mismatch; existing run uses supervised workflow");
    if (existing && (existing.metadata as any)?.workflow?.identityHash !== identityHash)
      throw new Error("direct workflow identity mismatch; resume requires original source, model, context, style, names and plan");
    const metadata = existing?.metadata ?? { ...(options.runMeta.metadata as object ?? {}),
      workflow: { name: "direct", version, identityHash },
      sourceLanguageProfile: { id: context.languageProfile.id, version: context.languageProfile.version,
        compatibilityMode: context.sourceLedger.sourceLanguageCompatibilityMode },
      ...(options.taskContext === undefined ? {} : { taskContext: taskContextMetadata(options.taskContext) }),
      translationRuntime: { mode: options.runtimeSet?.mode ?? "quality", primary: identity.model, escalation: identity.model } };
    db.registerSource(context.certifiedSource!);
    db.replaceDerivedPlan(context.sourceLedger.sourceVersion, { blocks, annotations: context.annotations });
    const initial = createKnowledgeSnapshot(runId, []);
    db.createTranslationRun({ runId, sourceVersion: context.sourceLedger.sourceVersion,
      protocolVersion: options.runMeta.protocolVersion, modelId, metadata, initialSnapshotId: initial.id, initialSnapshot: initial });
    db.initializeWindowPlan(runId, windows);
    db.recoverInterruptedWindows(runId);
    db.setDeliveryMode(runId, options.deliveryMode ?? db.deliveryMode(runId) ?? "strict");
    const snapshot = db.latestKnowledgeSnapshot(runId);
    const records = db.directRecords(runId);
    maxAttempts = directBaseAttemptLimit(records, options.maxAttempts);
    const append = (record: DirectRecord) => { db.appendDirectRecord(runId, record); records.push(record); };
    const ledger = db.loadTokenLedger(runId, { mode: options.schedulerMode ?? "off", profile: options.optimizationProfile ?? "balanced",
      tokenIncreaseCap: 0.1, enforceDispatchLifecycle: true });
    const persist = (event: LedgerEvent) => { db.appendTokenLedgerEvent(runId, event); ledger.apply(event); };
    const admission = new AdmissionController({ ledger, mode: options.schedulerMode ?? "off", persist });
    const responseFor = (requestId: string) => records.find(r => r.kind === "response" && r.payload.requestId === requestId);
    const reconcile = () => {
      for (const reservation of ledger.state().openReservations.values()) {
        const receipt = responseFor(reservation.requestId);
        persist(ledger.state().dispatchedRequestIds.has(reservation.requestId)
          ? { type: "settled", requestId: reservation.requestId, actualTokens: Number(receipt?.payload.totalTokens ?? 0),
              usageComplete: receipt?.payload.usageComplete === true, outcome: "cancelled" }
          : { type: "released", requestId: reservation.requestId, reason: "not_launched" });
      }
    };
    reconcile();
    const stream = bindTaskContext(runtime.streamFn, options.taskContext);
    const allParagraphs = directParagraphs(blocks);
    const layout = polish ? await polishLayout(context) : undefined;
    const byBlock = new Map(blocks.map(b => [b.id, b]));
    const spine = continuity ? context.certifiedSource?.ranges.filter(range => range.originKind === "epub_spine_member") : undefined;
    function sectionOf(blockId: string | undefined): string | null {
      const block = blockId && byBlock.get(blockId);
      if (!block) return null;
      return block.structureId || spine?.find(r => r.canonicalStart <= block.canonicalStart && block.canonicalStart < r.canonicalEnd)?.originRef || null;
    }
    function revisionWaveSize(pending: typeof windows): number {
      const limit = Math.min(maxConcurrency, pending.length);
      for (let size = 1; size < limit; size++) {
        const last = pending[size - 1]!, next = sectionOf(pending[size]!.blockIds[0]);
        const section = sectionOf(last.blockIds[0]);
        if (!next || !section || next === section || sectionOf(last.blockIds.at(-1)) !== section) continue;
        // Include the preceding settled window when the seed or concurrency limit divided a chapter.
        const prior = size >= 2 ? pending[size - 2] : windows[last.ordinal - 1];
        if (sectionOf(prior?.blockIds.at(-1)) === section
          && (size >= 2 || sectionOf(pending[size + 1]?.blockIds[0]) === next)) return size;
      }
      return limit;
    }
    let settledBeforeWave: ReadonlyMap<string, string> | undefined;
    let names = [...userNames];
    const currentNames = (paragraphs: readonly DirectParagraph[], catalog: readonly DirectName[] = db.directNames(runId)): DirectName[] => {
      const explicit = relevantDirectNames(userNames, paragraphs);
      return [...explicit, ...relevantDirectNames(catalog, paragraphs).filter(n => !explicit.some(e => e.source === n.source))];
    };
    const firstCheckpoint = records.find(r => r.kind === "checkpoint" && r.windowId === windows[0]?.windowId);
    if (!userNames.length && firstCheckpoint) names = (firstCheckpoint.payload.names as DirectName[]) ?? [];
    let completedThisInvocation = 0;
    let stop: unknown;
    let seedFinished = userNames.length > 0 || !!firstCheckpoint;
    const waves: LosslessBookRunResult["waves"] = [];
    const capacity = positive(options.maxInFlightTokens ?? Math.min(256_000, runtime.model.contextWindow * maxConcurrency), "maxInFlightTokens");
    let inFlightTokens = 0;
    let inFlightRequests = 0;
    const activeFragments = new Map<string, { windowId: string; done: Promise<void> }>();
    const frozenFragmentWindows = new Set<string>();
    const fragmentErrors = new Map<string, unknown>();
    const capacityWaiters = new Set<() => void>();
    const acquireCapacity = async (tokens: number) => {
      if (tokens > capacity) throw new Error("DIRECT_INPUT_CAPACITY: in-flight token limit cannot admit this request");
      while (inFlightTokens + tokens > capacity || inFlightRequests >= maxConcurrency) {
        options.signal?.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const finish = () => { capacityWaiters.delete(finish); options.signal?.removeEventListener("abort", abort); resolve(); };
          const abort = () => { capacityWaiters.delete(finish); reject(options.signal?.reason ?? new Error("aborted")); };
          capacityWaiters.add(finish); options.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      options.signal?.throwIfAborted();
      if (stop) throw stop;
      inFlightTokens += tokens;
      inFlightRequests++;
      return () => { inFlightTokens -= tokens; inFlightRequests--; for (const wake of [...capacityWaiters]) wake(); };
    };

    const execute = async (windowId: string, paragraphs: DirectParagraph[], seed: boolean, depth = 0, contextNames = names, repair = false,
      singleAttempt = false, replayFragments?: string[][],
      structuralContext?: { facts: string[]; initial: string; windowSource: string[] }): Promise<Fragment> => {
      options.signal?.throwIfAborted();
      const sharedNames = compact ? relevantDirectNames(contextNames, paragraphs) : contextNames;
      const promptReferences = continuity ? recalledReferences([...contextNames, ...references], paragraphs, sharedNames, earlyContinuity) : references;
      // A loose window match can remain relevant in a child even when its parent had no exact shared ID.
      const childNames = continuity ? contextNames : sharedNames;
      const first = allParagraphs.findIndex(p => p.id === paragraphs[0]?.id);
      const last = allParagraphs.findIndex(p => p.id === paragraphs.at(-1)?.id);
      const neighbors = [allParagraphs[first - 1]?.source.slice(-600), allParagraphs[last + 1]?.source.slice(0, 600)].filter((s): s is string => !!s);
      const prev = allParagraphs[first - 1];
      const settled = settledBeforeWave && prev && sectionOf(prev.blockId) === sectionOf(paragraphs[0]!.blockId)
        ? settledBeforeWave.get(prev.blockId) : undefined;
      const previousTarget = settled ? stripEpubStructuralMarkers(settled.split("\n\n").at(-1)!).trim().slice(-300) || undefined : undefined;
      const initialPrompt = compact ? buildCompactPrompt(paragraphs, sharedNames, neighbors, options.styleState, promptReferences, ordinalIds, continuity ? { previousTarget } : undefined)
        : buildDirectPrompt({ paragraphs, candidates, names: sharedNames, neighbors, seed, style: options.styleState, typed, revisioned });
      const prompt = structuralContext ? JSON.stringify({ ...JSON.parse(initialPrompt), structuralContext,
        instruction: "Retranslate only the requested paragraph, preserving its dialogue and layout. Keep the initial text if the observed structure is appropriate." }) : initialPrompt;
      const key = structuralContext ? directHash([identityHash, windowId, paragraphs[0]!.id, prompt, "structure"]) : continuity ? directHash([identityHash, windowId, paragraphs.map(p => p.id), sharedNames, promptReferences, neighbors, previousTarget ?? null, seed, repair])
        : directHash(typed ? [identityHash, windowId, paragraphs.map(p => p.id), sharedNames, seed, repair] : [identityHash, windowId, paragraphs.map(p => p.id), sharedNames, seed]);
      const parse = (text: string, source = paragraphs, expanded = false, inferredUseCount = 0): Fragment => {
        if (compact && !expanded) return parseCompactTranslation(text, source, sharedNames, ordinalIds, continuity, earlyContinuity);
        if (revisioned) return parseRevisionTranslation(text, source, sharedNames, inferredUseCount);
        const result = parseDirectResponse(text, source, seed ? candidates : [], typed ? "typed" : learning);
        if (learning && (!typed || repair)) assertDirectNamesCompatible(result.names, sharedNames);
        return result;
      };
      const accepted = (requestId: string) => {
        if (!compact || records.some(r => r.id === `${requestId}:accepted`)) return;
        append({ id: `${requestId}:accepted`, kind: "fragment_result", windowId, key, at: Date.now(), payload: { requestId, accepted: true } });
      };
      // Every completed response can be replayed after a crash, even before window promotion.
      // Version two can acquire more names while an earlier window is paused. Its
      // immutable run/source identity still permits replay of the same exact input,
      // but every candidate must satisfy both saved and current naming constraints.
      const legacyReplay = learning && !typed;
      const paragraphIds = canonicalJson(paragraphs.map(p => p.id));
      const eligibleRequests = new Set(legacyReplay ? records.filter(r => r.kind === "request" && r.windowId === windowId
        && r.payload.seed === seed && canonicalJson(r.payload.paragraphIds) === paragraphIds).map(r => r.id) : []);
      const responses = records.filter(r => r.kind === "response" && (r.key === key
        || (legacyReplay && r.windowId === windowId && eligibleRequests.has(String(r.payload.requestId)))));
      let invalidResponse: string | undefined;
      for (const response of responses) {
        if (response.payload.stopReason !== "stop") continue;
        try {
          const result = parse(String(response.payload.text));
          if (legacyReplay) assertDirectNamesCompatible(result.names, currentNames(paragraphs));
          if (response.key !== key) {
            const id = `replay:${directHash([key, response.id])}`;
            if (!records.some(r => r.id === id)) append({ id, kind: "replay", windowId, key, at: Date.now(),
              payload: { requestId: response.payload.requestId, responseId: response.id, originalKey: response.key } });
          }
          accepted(String(response.payload.requestId));
          return settleStructure(result);
        }
        catch (error) {
          if (error instanceof DirectOutputError && response.key === key) invalidResponse = String(response.payload.text);
          else if (!(error instanceof DirectOutputError) && !(error instanceof DirectNamingConflict)) throw error;
        }
      }
      if (singleAttempt && records.some(r => r.kind === "request" && r.key === key)) throw new DirectOutputError("targeted request already attempted");
      const inputTokens = Math.ceil((prompt.length + systemPrompt.length) * 1.5);
      const predictedTokens = inputTokens + runtime.model.maxTokens;
      let generationBudget = records.find(r => r.kind === "generation_budget" && r.windowId === windowId);
      if (compact && !generationBudget) {
        generationBudget = { id: `generation-budget:${windowId}`, kind: "generation_budget", windowId, key: identityHash, at: Date.now(),
          payload: { tokenLimit: predictedTokens * maxAttempts, failureLimit: maxAttempts, maxCalls: Math.min(256, paragraphs.length * 2 + maxAttempts) } };
        append(generationBudget);
      }
      if (records.some(r => r.kind === "split" && r.key === key)) return split();
      if (invalidResponse !== undefined && paragraphs.length > 1 && depth < 12) return repairOrSplit(invalidResponse);
      let capacityTokens = predictedTokens;
      if (compact) {
        const savedPlan = records.find(r => r.kind === "fragment_plan" && r.id === `fragment-plan:${key}`);
        const saved = savedPlan?.payload.fragments as string[][] | undefined;
        if (saved && saved.length > 1) {
          if (saved.some(group => !Array.isArray(group) || !group.length) || canonicalJson(saved.flat()) !== paragraphIds)
            throw new Error("saved fragment plan does not cover request paragraphs in order");
          replayFragments = saved;
        }
        // A crash can leave only the parent plan. Carry its remaining cuts down to the leaves.
        if (replayFragments && replayFragments.length > 1) return split(replayFragments[0]!.length, true);
        const planningNames = [...sharedNames, ...relevantDirectNames(references, paragraphs)];
        const planned = replayFragments ? [paragraphs] : planDirectFragments(paragraphs, planningNames, runtime.model.maxTokens, ordinalIds ? 36 : 24, fragmentOptions);
        if (planned.length > 1) {
          if (!savedPlan) append({ id: `fragment-plan:${key}`, kind: "fragment_plan", windowId, key, at: Date.now(),
            payload: { paragraphIds: paragraphs.map(p => p.id), fragments: planned.map(p => p.map(q => q.id)) } });
          return split(planned[0]!.length, true);
        }
        capacityTokens = inputTokens + fragmentOutputReservation(paragraphs, planningNames, runtime.model.maxTokens, fragmentOptions?.effort);
      }
      // Replay original responses and saved fragment plans before deriving a smaller
      // provider request. Paragraph IDs and source coordinates remain unchanged.
      const prose = paragraphs.filter(p => !isEpubStructureOnlyText(p.source));
      if (prose.length !== paragraphs.length) {
        const generated = prose.length ? await execute(windowId, prose, seed, depth, childNames, repair, singleAttempt) : undefined;
        const translated = new Map(generated?.paragraphs ?? []);
        const restored = parseDirectResponse(JSON.stringify({ paragraphs: paragraphs.map(p =>
          [p.id, isEpubStructureOnlyText(p.source) ? p.source : translated.get(p.id)]) }), paragraphs, []);
        return { ...restored, names: generated?.names ?? [], ...(revisioned ? {
          nameUses: generated?.nameUses ?? [], nameChanges: generated?.nameChanges ?? [], namingIssues: generated?.namingIssues ?? [],
          ...(generated?.inferredUseCount ? { inferredUseCount: generated.inferredUseCount } : {}),
        } : {}) };
      }
      if (predictedTokens > runtime.model.contextWindow) {
        if (paragraphs.length > 1 && depth < 12) return split();
        throw new Error("DIRECT_INPUT_CAPACITY: source paragraph exceeds model capacity");
      }
      const baselineKey = `direct-window:${windowId}`;
      const effectiveBudget = compact ? directTokenBudget(records, windowId, identityHash)! : undefined;
      admission.addBaseline({ taskIds: [baselineKey], baselineTokens: compact ? effectiveBudget!.tokenLimit : predictedTokens * maxAttempts, source: "translate_horizon", reason: "direct bounded generation" });
      let attempt = records.filter(r => r.kind === "request" && r.key === key).length;
      const attemptLimit = directAttemptLimit(records, windowId, maxAttempts, identityHash);
      const checkAllowance = (): Promise<void> | undefined => {
        if (!compact) {
          if (records.filter(r => r.kind === "request" && r.windowId === windowId).length >= attemptLimit) throw new DirectRecoveryPausedError(windowId);
          return;
        }
        const usage = directGenerationUsage(records, windowId, id => activeFragments.has(id), polish);
        if (usage.requests >= Number(generationBudget!.payload.maxCalls)) throw new DirectRecoveryPausedError(`${windowId} (total call guard)`);
        if (usage.failures >= attemptLimit || usage.chargedTokens + predictedTokens > effectiveBudget!.tokenLimit) {
          const pending = [...activeFragments.values()].filter(fragment => fragment.windowId === windowId);
          if (pending.length) return Promise.race(pending.map(fragment => fragment.done));
          if (usage.failures >= attemptLimit) throw new DirectRecoveryPausedError(`${windowId} (failure allowance)`);
          throw new Error(`DIRECT_TOKEN_BUDGET_EXHAUSTED: ${windowId}; durable budget is not renewed on resume`);
        }
      };
      while (ledger.state().terminalRequestIds.has(`direct:${key}:${attempt}`)) attempt++;
      if (attempt >= attemptLimit)
        throw new DirectRecoveryPausedError(windowId);
      for (; attempt < attemptLimit; attempt++) {
        options.signal?.throwIfAborted();
        const waiting = records.findLast(r => r.kind === "retry" && r.key === key);
        const waitMs = Math.max(0, Number(waiting?.payload.nextAttemptAt ?? 0) - Date.now());
        if (waitMs) await delay(waitMs, undefined, { signal: options.signal });
        options.signal?.throwIfAborted();
        const requestId = `direct:${key}:${attempt}`;
        let releaseCapacity: () => void;
        for (;;) {
          releaseCapacity = await acquireCapacity(capacityTokens);
          let waitForCredit: Promise<void> | undefined;
          try {
            options.signal?.throwIfAborted();
            if (fragmentErrors.has(windowId)) throw fragmentErrors.get(windowId);
            waitForCredit = checkAllowance();
          } catch (error) { releaseCapacity(); throw error; }
          if (!waitForCredit) break;
          releaseCapacity();
          await waitForCredit;
        }
        const finished = Promise.withResolvers<void>();
        if (compact) activeFragments.set(requestId, { windowId, done: finished.promise });
        let result: PiRunResult | undefined;
        let failure: unknown;
        try {
          const transaction = admission.begin({ requestId, taskIds: [baselineKey], purpose: "translate", predictedTokens, attempt, conservativeHorizonFloor: 0 });
          append({ id: requestId, kind: "request", windowId, key, at: Date.now(), payload: { paragraphIds: paragraphs.map(p => p.id), seed,
            ...(compact ? { predictedTokens } : {}), ...(structuralContext ? { softStructure: true } : {}) } });
          transaction.markDispatched();
          try {
            result = await new PiRuntime().run({ systemPrompt, prompt, phase: "translation", model: runtime.model,
              tools: [], budget: new BudgetLedger({ modelCalls: 1, translationTurns: 1 }), maxTurns: 1,
              thinkingLevel: runtime.thinkingLevel ?? "high", deadlineMs: options.hardDeadlineMs ?? 240_000, signal: options.signal,
              onAssistantResponse: observation => {
                db.appendProviderResponseEvidence({ runId, requestId, snapshotId: snapshot.id, phase: "translation",
                  responseProtocol: "framed_text", modelCallOrdinal: observation.modelCallOrdinal,
                  requestHash: observation.requestHash, assistantMessage: observation.assistantMessage });
                const message = observation.assistantMessage;
                const partial: PiRunResult = { modelCalls: 1, toolNames: [], toolErrors: [], usage: message.usage, durationMs: 0,
                  stopReason: message.stopReason, messages: [message], providerResponses: [message], deadlineExceeded: false, turnLimitReached: false };
                append({ id: `${requestId}:response`, kind: "response", windowId, key, at: Date.now(), payload: { requestId,
                  text: message.content.filter(c => c.type === "text").map(c => c.text).join(""), stopReason: message.stopReason,
                  totalTokens: message.usage.totalTokens, usageComplete: piRunUsageComplete(partial) } });
              } }, stream);
          } catch (error) { failure = error; result = error instanceof ModelProviderError ? error.run : undefined; }
          transaction.settle({ actualTokens: result?.usage.totalTokens ?? 0, usageComplete: !!result && piRunUsageComplete(result),
            outcome: failure ? "failed" : result?.deadlineExceeded ? "cancelled" : "success" });
        } finally { activeFragments.delete(requestId); finished.resolve(); releaseCapacity(); }
        options.signal?.throwIfAborted();
        if (singleAttempt && (failure || result?.deadlineExceeded)) {
          if (failure && result?.providerResponses?.length && !responseFor(requestId)) throw failure;
          throw new DirectOutputError("targeted generation failed");
        }
        if (!failure) {
          if (result?.deadlineExceeded) failure = new ModelProviderError("direct request timeout", "timeout", true, result);
          else if (result?.stopReason !== "stop") failure = new DirectOutputError(`incomplete generation: ${result?.stopReason}`);
          else {
            try { const parsed = parse(String(responseFor(requestId)?.payload.text ?? "")); accepted(requestId); return settleStructure(parsed); }
            catch (error) { failure = error; }
          }
        }
        if (singleAttempt) throw failure;
        if (failure instanceof DirectOutputError && paragraphs.length > 1 && depth < 12)
          return result?.stopReason === "stop" ? repairOrSplit(String(responseFor(requestId)?.payload.text ?? "")) : split();
        const transient = failure instanceof ModelProviderError && failure.retryable && ["busy", "timeout", "throttled"].includes(failure.kind);
        if (!transient && !(failure instanceof DirectOutputError) && !(failure instanceof DirectNamingConflict)) throw failure;
        if (attempt + 1 >= attemptLimit || records.filter(r => r.kind === "retry").length >= 128) throw new DirectRecoveryPausedError(windowId);
        const wait = failure instanceof DirectOutputError || failure instanceof DirectNamingConflict ? 0 : Math.min(30_000, 2_000 * 4 ** attempt);
        append({ id: randomUUID(), kind: "retry", windowId, key, at: Date.now(),
          payload: { nextAttemptAt: Date.now() + wait, category: transient ? (failure as ModelProviderError).kind : failure instanceof DirectNamingConflict ? "naming" : "structure" } });
      }
      throw new DirectRecoveryPausedError(windowId);

      async function settleStructure(initial: Fragment): Promise<Fragment> {
        if (!layout) return initial;
        const rows = new Map(initial.paragraphs);
        let uses = initial.nameUses ?? [];
        const candidates: Array<{ paragraph: DirectParagraph; facts: string[] }> = [];
        function retain(id: string, target: string) {
          const original = rows.get(id)!;
          if (original === target) return;
          const moved = migrateUses(uses.filter(u => u.paragraphId === id), original, target);
          if (!moved) return;
          rows.set(id, target);
          uses = [...uses.filter(u => u.paragraphId !== id), ...moved];
        }
        for (const paragraph of paragraphs) {
          if (layout.protected.has(paragraph.id)) continue;
          retain(paragraph.id, normalizePolishQuotes(rows.get(paragraph.id)!));
          const facts = structureFacts(paragraph.source, rows.get(paragraph.id)!);
          if (facts.length) candidates.push({ paragraph, facts });
        }
        if (!singleAttempt && candidates.length && candidates.length <= 3) {
          const window = windows.find(w => w.windowId === windowId)!;
          const windowSource = directParagraphs(window.blockIds.map(id => byBlock.get(id)!)).map(p => p.source);
          for (const { paragraph, facts } of candidates) {
            const original = rows.get(paragraph.id)!;
            try {
              const fixed = await execute(windowId, [paragraph], false, depth + 1, [...childNames, ...initial.names],
                false, true, undefined, { facts: facts.map(f => factDescription[f]!), initial: original, windowSource });
              const target = fixed.paragraphs[0]![1];
              if (conservesDialogue(paragraph.source, original, target)) retain(paragraph.id, target);
            } catch (error) {
              options.signal?.throwIfAborted();
              if (!(error instanceof DirectOutputError || error instanceof DirectNamingConflict || error instanceof DirectRecoveryPausedError
                || error instanceof Error && /^DIRECT_(?:INPUT_CAPACITY|TOKEN_BUDGET_EXHAUSTED)/u.test(error.message))) throw error;
            }
          }
        }
        if (initial.paragraphs.every(([id, target]) => rows.get(id) === target)) return initial;
        const checked = parseDirectResponse(JSON.stringify({ paragraphs: [...rows] }), paragraphs, []);
        return { ...initial, paragraphs: checked.paragraphs, translations: checked.translations, nameUses: uses };
      }

      async function repairOrSplit(raw: string): Promise<Fragment> {
        if (paragraphs.length < 4) return split();
        try {
          const data = compact ? expandCompactResponse(raw, paragraphs, sharedNames, ordinalIds, continuity, earlyContinuity) : directResponseData(raw);
          const parts = diagnoseDirectRepair(data, paragraphs, continuity ? data.inferredUseCount : 0);
          if (parts) {
            const kept = parse(JSON.stringify(parts.data), parts.good, true, parts.data.inferredUseCount);
            if (revisioned) checkRepairedReceipts(parts.good, kept as RevisionTranslation, sharedNames, settledNaming);
            const fixed = await execute(windowId, parts.bad, false, depth + 1, childNames, repair, true);
            return join(kept, fixed, true);
          }
        } catch (error) {
          options.signal?.throwIfAborted();
          if (!(error instanceof DirectOutputError || error instanceof DirectNamingConflict || error instanceof DirectRecoveryPausedError)) throw error;
        }
        return split();
      }

      async function split(plannedCut?: number, preplanned = false): Promise<Fragment> {
        if (singleAttempt) throw new DirectOutputError("targeted request requires splitting");
        if (!preplanned && !records.some(r => r.kind === "split" && r.key === key)) append({
          id: `split:${key}`, kind: "split", windowId, key, at: Date.now(), payload: { paragraphIds: paragraphs.map(p => p.id) },
        });
        const cut = plannedCut ?? Math.ceil(paragraphs.length / 2);
        const nextDepth = depth + (preplanned ? 0 : 1);
        const saved = preplanned ? replayFragments : undefined;
        const runLeft = () => execute(windowId, paragraphs.slice(0, cut), seed, nextDepth, childNames, repair, false, saved?.slice(0, 1));
        const runRight = (contextNames: DirectName[]) => execute(windowId, paragraphs.slice(cut), false, nextDepth, contextNames, repair, false, saved?.slice(1));
        let left: Awaited<ReturnType<typeof runLeft>>, right: typeof left;
        if (frozenFragmentWindows.has(windowId) && (maxConcurrency > 1 || compact)) {
          const stopSiblings = (error: unknown): never => { fragmentErrors.set(windowId, error); throw error; };
          const [first, second] = await Promise.allSettled([runLeft().catch(stopSiblings), runRight(childNames).catch(stopSiblings)]);
          if (first.status === "rejected") throw first.reason;
          if (second.status === "rejected") throw second.reason;
          left = first.value;
          right = second.value;
        } else {
          left = await runLeft();
          let rightNames = childNames;
          if (!frozenFragmentWindows.has(windowId)) {
            rightNames = learning ? [...childNames, ...mergeDirectNames([], left.names).filter(n => !childNames.some(s => directNameKey(s) === directNameKey(n)))] : seed ? left.names : childNames;
          }
          right = await runRight(rightNames);
        }
        return join(left, right);
      }

      function join(left: Fragment, right: Fragment, targeted = false): Fragment {
        const rows = [...left.paragraphs, ...right.paragraphs], declared = [...left.names, ...right.names];
        if (targeted) {
          const order = new Map(paragraphs.map((p, i) => [p.id, i]));
          rows.sort((a, b) => order.get(a[0])! - order.get(b[0])!);
          declared.sort((a, b) => (order.get(a.evidence?.paragraphId ?? "") ?? 0) - (order.get(b.evidence?.paragraphId ?? "") ?? 0));
          if (!revisioned) {
            const names = typed ? declared : declared.map(n => [(seed && candidates.find(c => c.source === n.source)?.id) || n.source, n.target]);
            return parse(JSON.stringify({ paragraphs: rows, names }));
          }
        }
        const merged = parseDirectResponse(JSON.stringify({ paragraphs: rows }), paragraphs, []);
        if (!revisioned) return { ...merged, names: learning ? mergeDirectNames([], declared) : left.names };
        const first = new Map(mergeDirectNames([], declared).map(n => [n.nameId, n]));
        // Preserve losing declarations until wave settlement can check the other windows for missing receipts.
        const distinct = declared.filter(n => first.get(n.nameId) === n || !equivalentDirectRendering(n.source, first.get(n.nameId)!.target, n.target));
        const variants = distinct.filter(n => n.policy === "locked" && first.get(n.nameId) !== n);
        const inferredUseCount = (left.inferredUseCount ?? 0) + (right.inferredUseCount ?? 0);
        const result = { ...merged, names: distinct, ...(inferredUseCount ? { inferredUseCount } : {}), nameUses: [...left.nameUses!, ...right.nameUses!],
          nameChanges: [...left.nameChanges!, ...right.nameChanges!], namingIssues: [...left.namingIssues!, ...right.namingIssues!] } as RevisionTranslation;
        flagMissingReceipts(result.namingIssues, variants, paragraphs, result);
        if (targeted) checkRepairedReceipts(paragraphs, result, sharedNames, settledNaming);
        return result;
      }
    };

    const promoteReady = () => {
      if (SourceLedger.open(options.manifestPath).sourceVersion !== context.sourceLedger.sourceVersion) throw new Error("SOURCE_VERSION_CHANGED");
      for (const window of db.allWindows(runId)) {
        if (["completed", "completed_with_warnings"].includes(window.status)) continue;
        if (window.status !== "staged") break;
        if (db.promoteStagedWindow(runId, window.windowId) !== "promoted") {
          // Empty semantic memory has no mutable dependency to replan.
          const current = db.allWindows(runId).find(w => w.windowId === window.windowId)!;
          if (!["completed", "completed_with_warnings"].includes(current.status)) throw new Error("direct promotion dependency changed");
        }
      }
    };
    const translateWindow = async (window: typeof windows[number], seed: boolean, wave?: DirectNameWave) => {
      const paragraphs = directParagraphs(window.blockIds.map(id => byBlock.get(id)!));
      db.bindWindowsToSnapshot(runId, [window.windowId], snapshot.id);
      db.claimWindow(runId, window.windowId);
      let result: DirectTranslation;
      let sharedNames = names;
      let repair = false;
      let wavePlan: DirectName[] | undefined;
      if (learning) {
        const prior = records.findLast(r => r.kind === "name_context" && r.windowId === window.windowId);
        sharedNames = prior ? prior.payload.names as DirectName[] : currentNames(paragraphs, wave?.baseNames);
        repair = typed && prior?.payload.repair === true;
        if (!prior) saveContext(sharedNames);
      }
      for (;;) {
        const checkpointKey = directHash(learning ? [identityHash, window.windowId, "checkpoint", sharedNames] : [identityHash, window.windowId, "checkpoint"]);
        const saved = records.find(r => r.kind === "checkpoint" && r.key === checkpointKey);
        if (saved) {
          result = parseDirectResponse(JSON.stringify({ paragraphs: saved.payload.paragraphs }), paragraphs, []);
          result.names = saved.payload.names as DirectName[];
        } else {
          result = await execute(window.windowId, paragraphs, seed, 0, sharedNames, repair);
        }
        if (learning) {
          if (wave && !wavePlan) wavePlan = await wave.collect(window.windowId, result.names);
          const latest = currentNames(paragraphs, wavePlan);
          try { assertDirectNamesCompatible(result.names, latest); }
          catch (error) {
            if (!(error instanceof DirectNamingConflict)) throw error;
            append({ id: randomUUID(), kind: "name_conflict", windowId: window.windowId, key: checkpointKey, at: Date.now(),
              payload: { source: error.source, expected: error.expected, proposed: error.proposed, conflicts: error.conflicts } });
            if ((!typed || repair) && canonicalJson(sharedNames) === canonicalJson(latest)) throw error;
            repair = true;
            sharedNames = latest; saveContext(sharedNames);
            continue;
          }
          if (typed && wavePlan) {
            // Repairs return only changed entries. Retain accepted local proposals
            // only when their original evidence still matches the final translation.
            const local = wavePlan.filter(n => paragraphs.some(p => p.id === n.evidence?.paragraphId));
            const retained = parseDirectResponse(JSON.stringify({ paragraphs: result.paragraphs, names: local }), paragraphs, [], "typed").names;
            result.names = mergeDirectNames(result.names, retained);
          }
        }
        if (!saved) append({ id: `checkpoint:${checkpointKey}`, kind: "checkpoint", windowId: window.windowId, key: checkpointKey,
          at: Date.now(), payload: { paragraphs: result.paragraphs, names: result.names } });
        if (learning && !records.some(r => r.id === `names:${checkpointKey}`)) {
          const established = new Set(db.directNames(runId).map(directNameKey));
          const learned = result.names.filter(n => !userNames.some(u => u.source === n.source) && !established.has(directNameKey(n))
            && (!wavePlan || wavePlan.some(p => directNameKey(p) === directNameKey(n) && equivalentDirectRendering(n.source, p.target, n.target))));
          append({ id: `names:${checkpointKey}`, kind: "names", windowId: window.windowId, key: checkpointKey, at: Date.now(), payload: { names: learned } });
        }
        break;
      }
      if (seed) { names = result.names; seedFinished = true; }
      db.stageWindow({ runId, windowId: window.windowId, snapshotId: snapshot.id, status: "completed",
        translations: result.translations.map(t => ({ ...t, sourceHash: byBlock.get(t.blockId)!.sourceHash })),
        knowledgeCandidates: [], styleTail: "", warnings: [],
        budget: { modelCalls: records.filter(r => r.kind === "request" && r.windowId === window.windowId).length },
        conceptBindings: { usages: [], concepts: [] } });
      completedThisInvocation++;
      promoteReady();
      function saveContext(contextNames: DirectName[]) {
        const key = directHash(typed ? [identityHash, window.windowId, "name_context", contextNames, repair] : [identityHash, window.windowId, "name_context", contextNames]);
        if (!records.some(r => r.id === `name_context:${key}`)) append({ id: `name_context:${key}`, kind: "name_context",
          windowId: window.windowId, key, at: Date.now(), payload: { names: contextNames, ...(typed ? { repair } : {}) } });
      }
    };
    const runRevisionWave = async (members: typeof windows, seed = false, saved?: DirectRecord) => {
      const key = saved?.key ?? directHash([identityHash, "name_wave", members.map(w => w.windowId)]);
      if (records.some(r => r.kind === "name_revision_commit" && r.payload.planKey === directHash([key, "revision-plan"]))) return;
      const catalog = [...userNames, ...db.directNames(runId).filter(n => !userNames.some(u => u.nameId === n.nameId))].map(versionedName);
      const wave = saved ?? { id: `name_wave:${key}`, kind: "name_wave" as const, windowId: members[0]!.windowId, key, at: Date.now(),
        payload: { windowIds: members.map(w => w.windowId), names: catalog } };
      if (!saved) append(wave);
      const fullMembers = (wave.payload.windowIds as string[]).map(id => windows.find(w => w.windowId === id)!);
      const baseNames = (wave.payload.names as DirectName[]).map(versionedName);
      const planKey = directHash([key, "revision-plan"]);
      let planRecord = records.find(r => r.kind === "name_revision_plan" && r.key === planKey);
      waves.push({ wave: waves.length, concurrency: maxConcurrency, windowIds: fullMembers.map(w => w.windowId) });
      if (!planRecord) {
        if (continuity) {
          const waveBlocks = new Set(fullMembers.flatMap(w => w.blockIds));
          settledBeforeWave = new Map(db.activeTranslations(runId).filter(t => !waveBlocks.has(t.blockId)).map(t => [t.blockId, t.text]));
        }
        const results = await Promise.allSettled(fullMembers.map(async window => {
          const prior = records.find(r => r.kind === "name_revision_draft" && r.payload.waveKey === key && r.windowId === window.windowId);
          if (prior) return { windowId: window.windowId, source: prior.payload.source, result: prior.payload.result } as RevisionWindow;
          const paragraphs = directParagraphs(window.blockIds.map(id => byBlock.get(id)!));
          db.bindWindowsToSnapshot(runId, [window.windowId], snapshot.id); db.claimWindow(runId, window.windowId);
          const savedContext = records.find(r => r.kind === "name_context" && r.windowId === window.windowId);
          const sharedNames = savedContext ? savedContext.payload.names as DirectName[]
            : (continuity ? recallDirectNames : relevantDirectNames)(baseNames, paragraphs);
          const frozenKey = directHash([key, window.windowId, "name_context", "frozen_fragments"]);
          const hasPriorFragments = records.some(r => r.windowId === window.windowId && (r.kind === "request" || r.kind === "fragment_plan" || r.kind === "split"));
          const contextKey = savedContext?.key ?? (hasPriorFragments ? directHash([key, window.windowId, "name_context"]) : frozenKey);
          if (contextKey === frozenKey) frozenFragmentWindows.add(window.windowId);
          if (!savedContext) append({ id: `name_context:${contextKey}`, kind: "name_context",
            windowId: window.windowId, key: contextKey, at: Date.now(), payload: { names: sharedNames } });
          const result = await execute(window.windowId, paragraphs, seed, 0, sharedNames) as RevisionTranslation;
          const draftKey = directHash([key, window.windowId, "revision-draft"]);
          append({ id: `name-revision-draft:${draftKey}`, kind: "name_revision_draft", windowId: window.windowId, key: draftKey, at: Date.now(),
            payload: { waveKey: key, source: paragraphs, result } });
          return { windowId: window.windowId, source: paragraphs, result };
        }));
        const failure = results.find(r => r.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        const history = new Map<string, RevisionWindow>();
        for (const record of records.filter(r => r.kind === "name_revision_commit"))
          for (const window of record.payload.windows as RevisionWindow[]) history.set(window.windowId, window);
        const plan = planNameRevisionWave(baseNames, results.map(r => (r as PromiseFulfilledResult<RevisionWindow>).value), [...history.values()], settledNaming);
        plan.history = plan.history.filter(w => plan.patches.some(p => p.windowId === w.windowId));
        const active = db.activeTranslations(runId);
        const historicalPatches = plan.history.flatMap(w => w.result.translations.map(t => ({ ...t, windowId: w.windowId }))).flatMap(t => {
          const current = active.find(a => a.blockId === t.blockId)!;
          const before = history.get(t.windowId)!.result.translations.find(old => old.blockId === t.blockId)!.text;
          if (current.text !== before) throw new Error("historical naming receipt no longer matches active text");
          return current.text === t.text ? [] : [{ blockId: t.blockId, expectedVersion: current.version, before, after: t.text }];
        });
        planRecord = { id: `name-revision-plan:${planKey}`, kind: "name_revision_plan", windowId: wave.windowId, key: planKey, at: Date.now(),
          payload: { waveKey: key, baseCatalogHash: directHash(db.directNames(runId)), plan, historicalPatches } };
        append(planRecord);
      }
      const plan = planRecord.payload.plan as NameRevisionPlan;
      const unfinished = plan.windows.filter(item => db.allWindows(runId).find(w => w.windowId === item.windowId)!.status !== "completed").length;
      for (const item of plan.windows) {
        const status = db.allWindows(runId).find(w => w.windowId === item.windowId)!.status;
        if (status === "completed") continue;
        if (status !== "staged") {
          if (status === "pending") { db.bindWindowsToSnapshot(runId, [item.windowId], snapshot.id); db.claimWindow(runId, item.windowId); }
          db.stageWindow({ runId, windowId: item.windowId, snapshotId: snapshot.id, status: "completed",
            translations: item.result.translations.map(t => ({ ...t, sourceHash: byBlock.get(t.blockId)!.sourceHash })), knowledgeCandidates: [], styleTail: "", warnings: [],
            budget: { modelCalls: records.filter(r => r.kind === "request" && r.windowId === item.windowId).length }, conceptBindings: { usages: [], concepts: [] } });
        }
        promoteReady();
      }
      const patches = planRecord.payload.historicalPatches as Array<{ blockId: string; expectedVersion: number; before: string; after: string }>;
      const commit = db.commitDirectNameRevisionPlan(runId, planKey, patches);
      if (!records.some(r => r.id === commit.id)) records.push(commit);
      completedThisInvocation += unfinished;
      seedFinished = true;
    };
    try {
      if (revisioned) {
        for (const wave of records.filter(r => r.kind === "name_wave")) {
          const planKey = directHash([wave.key, "revision-plan"]);
          if (records.some(r => r.kind === "name_revision_commit" && r.payload.planKey === planKey)) continue;
          const members = windows.filter(w => (wave.payload.windowIds as string[]).includes(w.windowId));
          const needed = db.allWindows(runId).filter(w => w.status !== "completed" && members.some(m => m.windowId === w.windowId));
          if (needed.length > limit - completedThisInvocation) throw new Error("DIRECT_WAVE_LIMIT: maxWindows must include the remaining saved naming wave");
          if (options.shouldPause?.()) break;
          await runRevisionWave(members, members[0]!.ordinal === 0 && !userNames.length, wave);
        }
      }
      const pending = db.pendingWindows(runId).slice(0, limit);
      const runWave = async (members: typeof windows, seed = false, saved?: DirectRecord) => {
        const key = saved?.key ?? directHash([identityHash, "name_wave", members.map(w => w.windowId)]);
        const record: DirectRecord = saved ?? { id: `name_wave:${key}`, kind: "name_wave", windowId: members[0]!.windowId,
          key, at: Date.now(), payload: { windowIds: members.map(w => w.windowId), names: db.directNames(runId) } };
        if (!saved) append(record);
        const wave = new DirectNameWave(record, records, append);
        waves.push({ wave: waves.length, concurrency: maxConcurrency, windowIds: members.map(w => w.windowId) });
        await Promise.all(members.map(async w => {
          try { await translateWindow(w, seed, wave); }
          catch (error) { stop ??= error; wave.fail(error); }
        }));
        if (stop) throw stop;
      };
      if (revisioned) {
        pending.splice(Math.max(0, limit - completedThisInvocation));
        if (pending[0]?.ordinal === 0 && !userNames.length && !options.shouldPause?.()) await runRevisionWave([pending.shift()!], true);
        while (pending.length && !options.shouldPause?.() && !options.signal?.aborted) {
          const members = pending.splice(0, continuity ? revisionWaveSize(pending) : maxConcurrency);
          await runRevisionWave(members);
        }
      } else if (pending.length && !seedFinished && !options.shouldPause?.()) {
        const first = pending.shift()!;
        if (typed) await runWave([first], true, records.find(r => r.kind === "name_wave" && (r.payload.windowIds as string[]).includes(first.windowId)));
        else await translateWindow(first, true);
      }
      if (typed && !revisioned) {
        while (pending.length && !options.shouldPause?.() && !options.signal?.aborted) {
          const saved = records.find(r => r.kind === "name_wave" && (r.payload.windowIds as string[]).includes(pending[0]!.windowId));
          const needed = saved ? db.pendingWindows(runId).filter(w => (saved.payload.windowIds as string[]).includes(w.windowId)) : [];
          if (needed.some(w => !pending.some(p => p.windowId === w.windowId))) throw new Error("DIRECT_WAVE_LIMIT: maxWindows must include the remaining saved naming wave");
          const members = saved ? needed : pending.slice(0, maxConcurrency);
          await runWave(members, false, saved);
          pending.splice(0, members.length);
        }
      } else if (!revisioned) {
      let next = 0;
      if (pending.length) waves.push({ wave: 0, concurrency: maxConcurrency, windowIds: pending.map(w => w.windowId) });
      const worker = async () => {
        while (!stop && !options.shouldPause?.() && !options.signal?.aborted && next < pending.length) {
          const window = pending[next++]!;
          try { await translateWindow(window, false); }
          catch (error) { stop ??= error; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(maxConcurrency, pending.length) }, worker));
      }
      options.signal?.throwIfAborted();
      if (stop) throw stop;
      const status = db.statusSummary(runId);
      return { outcome: status.completedWindows === status.totalWindows ? "completed" : "partial", runId,
        processedWindows: completedThisInvocation, waves, status, windows: db.allWindows(runId), wallTimeMs: performance.now() - startedAt,
        revalidationOverhead: { coverageScan: { occurrenceDependencies: 0, candidateTranslations: 0, tasksCreated: 0, bindingsCreated: 0, wallTimeMs: 0 },
          drain: emptyRevalidationDrainReport() }, scheduler: ledger.toSchedulerRunReport(), leaseReleased: true, artifacts: null };
    } finally {
      reconcile();
      db.recoverInterruptedWindows(runId);
      db.saveSchedulerRunProjection(runId, ledger.toSchedulerRunReport());
    }
  } finally { store?.close(); lease?.release(); context.close(); }
}
