import type { DatabaseSync } from "node:sqlite";
import type { BookWindowStatus } from "../fullbook/types.js";
import { getSourceLanguageProfile } from "../language/profiles.js";
import { LOSSLESS_BOOK_SCHEMA_VERSION } from "./book-schema-v5.js";
import type { AuditProjection, CertifiedSourceInput, LosslessAuditState, LosslessBookStore, PersistedLosslessWindow, TranslationConceptBinding } from "./lossless-book-store.js";
import { all, one, stringArrayFromJson } from "./sqlite-rows.js";

export interface SourceVersionRow {
  source_version: string;
  canonical_sha256: string;
  canonical_chars: number;
  source_fingerprint: string;
  plan_fingerprint: string | null;
  source_payload_json: string;
}

export interface RunRow {
  run_id: string;
  source_version: string;
  protocol_version: string;
  model_id: string;
  metadata_json: string;
  status: string;
}

export interface WindowRow {
  run_id: string;
  window_id: string;
  source_version: string;
  ordinal: number;
  chapter_id: string;
  chapter_title: string | null;
  source_tokens: number;
  source_chars: number;
  oversized: number;
  status: BookWindowStatus | "staged";
  attempt_count: number;
  snapshot_id: string | null;
  budget_json: string;
  warnings_json: string;
  last_error: string;
}

function budgetFromJson(value: string): Record<string, number> {
  const parsed = JSON.parse(value) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("corrupt budget JSON");
  }
  const result: Record<string, number> = {};
  for (const [key, candidate] of Object.entries(parsed)) {
    if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0) {
      throw new Error("corrupt budget JSON");
    }
    result[key] = candidate;
  }
  return result;
}

export function windowFromRow(row: WindowRow, blockIds: string[]): PersistedLosslessWindow {
  return {
    windowId: row.window_id,
    ordinal: row.ordinal,
    chapterId: row.chapter_id,
    chapterTitle: row.chapter_title,
    blockIds,
    globalIndexes: [],
    sourceTokens: row.source_tokens,
    sourceChars: row.source_chars,
    oversized: Boolean(row.oversized),
    status: row.status,
    attemptCount: row.attempt_count,
    snapshotId: row.snapshot_id,
    budget: budgetFromJson(row.budget_json),
    warnings: stringArrayFromJson(row.warnings_json, "warnings"),
    lastError: row.last_error,
  };
}

export function readRunWindows(database: DatabaseSync, runId: string): PersistedLosslessWindow[] {
  const windows = all<WindowRow>(database.prepare(
    "SELECT * FROM window_plans WHERE run_id=? ORDER BY ordinal",
  ), runId).map(row => windowFromRow(row, []));
  const byId = new Map(windows.map(window => [window.windowId, window]));
  const members = all<{ window_id: string; block_id: string; global_index: number | null }>(database.prepare(
    `SELECT m.window_id, m.block_id, b.global_index
     FROM window_membership AS m LEFT JOIN logical_blocks AS b
       ON b.source_version=m.source_version AND b.block_id=m.block_id
     WHERE m.run_id=? ORDER BY m.window_id, m.position`,
  ), runId);
  for (const member of members) {
    const window = byId.get(member.window_id);
    if (!window) continue;
    window.blockIds.push(member.block_id);
    if (member.global_index !== null) window.globalIndexes.push(member.global_index);
  }
  return windows;
}

export function readAuditRows(database: DatabaseSync, run: RunRow, reader: Pick<LosslessBookStore, "activeTranslations" | "knowledgeHistory">): AuditProjection {
  const runId = run.run_id;
  const windows = readRunWindows(database, runId);
  const snapshotIds = all<{ snapshot_id: string }>(database.prepare(`
    SELECT snapshot_id FROM knowledge_snapshots WHERE run_id=? ORDER BY created_at, snapshot_id
  `), runId).map((row) => row.snapshot_id);
  return {
    runId: run.run_id,
    sourceVersion: run.source_version,
    protocolVersion: run.protocol_version,
    modelId: run.model_id,
    status: run.status,
    windows,
    translations: reader.activeTranslations(runId),
    knowledge: reader.knowledgeHistory(runId),
    snapshotIds,
  };
}

export function readAuditState(
  database: DatabaseSync, schemaVersion: number, run: RunRow, source: SourceVersionRow,
  reader: Pick<LosslessBookStore, "revalidationTasks">, invalidTermRetrofitBlockIds: () => string[],
): LosslessAuditState {
  const runId = run.run_id;
  const blocks = all<{
    block_id: string;
    source_version: string;
    canonical_start: number;
    canonical_end: number;
    source_text: string;
    source_hash: string;
    global_index: number;
    token_count: number;
  }>(database.prepare(`
    SELECT block_id, source_version, canonical_start, canonical_end, source_text,
           source_hash, global_index, token_count
    FROM logical_blocks WHERE source_version=? ORDER BY global_index, block_id
  `), run.source_version).map((row) => ({
    blockId: row.block_id,
    sourceVersion: row.source_version,
    canonicalStart: row.canonical_start,
    canonicalEnd: row.canonical_end,
    sourceText: row.source_text,
    sourceHash: row.source_hash,
    globalIndex: row.global_index,
    tokenCount: row.token_count,
  }));
  const memberships = all<{
    run_id: string;
    window_id: string;
    source_version: string;
    block_id: string;
    position: number;
  }>(database.prepare(`
    SELECT run_id, window_id, source_version, block_id, position
    FROM window_membership WHERE run_id=? ORDER BY window_id, position
  `), runId).map((row) => ({
    runId: row.run_id,
    windowId: row.window_id,
    sourceVersion: row.source_version,
    blockId: row.block_id,
    position: row.position,
  }));
  const translations = all<{
    run_id: string;
    window_id: string;
    source_version: string;
    block_id: string;
    source_hash: string;
    text: string;
    result_status: string;
    version: number;
    stage_state: string;
    active: number;
    snapshot_id: string;
  }>(database.prepare(`
    SELECT run_id, window_id, source_version, block_id, source_hash, text,
           result_status, version, stage_state, active, snapshot_id
    FROM translations WHERE run_id=? ORDER BY translation_id
  `), runId).map((row) => ({
    runId: row.run_id,
    windowId: row.window_id,
    sourceVersion: row.source_version,
    blockId: row.block_id,
    sourceHash: row.source_hash,
    text: row.text,
    resultStatus: row.result_status,
    version: row.version,
    stageState: row.stage_state,
    active: row.active === 1,
    snapshotId: row.snapshot_id,
  }));
  const knowledgeRevisions = all<{
    run_id: string;
    record_id: string;
    revision_id: string;
    revision: number;
    normalized_subject: string;
    kind: string;
    status: string;
    active: number;
    payload_json: string;
    producing_window_id: string | null;
  }>(database.prepare(`
    SELECT run_id, record_id, revision_id, revision, normalized_subject, kind,
           status, active, payload_json, producing_window_id
    FROM knowledge_records WHERE run_id=?
    ORDER BY normalized_subject, kind, revision
  `), runId).map((row) => ({
    runId: row.run_id,
    recordId: row.record_id,
    revisionId: row.revision_id,
    revision: row.revision,
    normalizedSubject: row.normalized_subject,
    kind: row.kind,
    status: row.status,
    active: row.active === 1,
    payload: JSON.parse(row.payload_json) as unknown,
    producingWindowId: row.producing_window_id,
  }));
  const snapshots = all<{
    sequence: number;
    snapshot_id: string;
    parent_snapshot_id: string | null;
    producing_window_id: string | null;
    content_hash: string;
    payload_json: string;
  }>(database.prepare(`
    SELECT rowid AS sequence, snapshot_id, parent_snapshot_id,
           producing_window_id, content_hash, payload_json
    FROM knowledge_snapshots WHERE run_id=? ORDER BY rowid
  `), runId).map((row) => ({
    sequence: row.sequence,
    snapshotId: row.snapshot_id,
    parentSnapshotId: row.parent_snapshot_id,
    producingWindowId: row.producing_window_id,
    contentHash: row.content_hash,
    payload: JSON.parse(row.payload_json) as unknown,
  }));
  const conceptBindings = schemaVersion === LOSSLESS_BOOK_SCHEMA_VERSION
    ? all<{
        translation_id: number;
        concept_id: string;
        validation_status: TranslationConceptBinding["validationStatus"];
      }>(database.prepare(`
        SELECT binding.translation_id, binding.concept_id,
               binding.validation_status
        FROM translation_concept_bindings AS binding
        JOIN translations AS translation
          ON translation.translation_id=binding.translation_id
        WHERE translation.run_id=? AND translation.active=1
        ORDER BY binding.translation_id, binding.concept_id
      `), runId).map((row) => ({
        translationId: row.translation_id,
        conceptId: row.concept_id,
        validationStatus: row.validation_status,
      }))
    : [];
  const missingConceptBindings = schemaVersion === LOSSLESS_BOOK_SCHEMA_VERSION
    ? all<{
        translation_id: number;
        block_id: string;
        concept_id: string;
      }>(database.prepare(`
        SELECT translation.translation_id, translation.block_id,
               occurrence.concept_id
        FROM translations AS translation
        JOIN concept_occurrences AS occurrence
          ON occurrence.run_id=translation.run_id
         AND occurrence.block_id=translation.block_id
        JOIN lexical_concepts AS concept
          ON concept.run_id=occurrence.run_id
         AND concept.concept_id=occurrence.concept_id
         AND concept.active=1
        LEFT JOIN translation_concept_bindings AS binding
          ON binding.translation_id=translation.translation_id
         AND binding.concept_id=occurrence.concept_id
        WHERE translation.run_id=? AND translation.active=1
          AND binding.translation_id IS NULL
        ORDER BY translation.translation_id, occurrence.concept_id
      `), runId).map((row) => ({
        translationId: row.translation_id,
        blockId: row.block_id,
        conceptId: row.concept_id,
      }))
    : [];
  const queuedKnowledgeChangeCount = schemaVersion
    === LOSSLESS_BOOK_SCHEMA_VERSION
    ? one<{ count: number }>(database.prepare(`
        SELECT COUNT(*) AS count FROM knowledge_change_queue
        WHERE run_id=? AND status IN ('queued','applying')
      `), runId)?.count ?? 0
    : 0;
  const pendingActiveTermImpactCount = schemaVersion
    === LOSSLESS_BOOK_SCHEMA_VERSION
    ? one<{ count: number }>(database.prepare(`
        SELECT COUNT(*) AS count
        FROM knowledge_block_impacts AS impact
        JOIN knowledge_records AS record
          ON record.run_id=impact.run_id
         AND record.revision_id=impact.revision_id
         AND record.active=1
        WHERE impact.run_id=? AND impact.status='pending'
          AND record.kind LIKE 'term_rendering_rule:%'
      `), runId)?.count ?? 0
    : 0;
  const openTermRetrofitItemCount = schemaVersion
    === LOSSLESS_BOOK_SCHEMA_VERSION
    ? one<{ count: number }>(database.prepare(`
        SELECT COUNT(*) AS count
        FROM term_retrofit_items AS item
        JOIN term_retrofit_jobs AS job ON job.job_id=item.job_id
        WHERE job.run_id=? AND job.status NOT IN ('cancelled','rolled_back')
          AND item.status IN ('pending','running')
      `), runId)?.count ?? 0
    : 0;
  const attentionTermRetrofitItemCount = schemaVersion
    === LOSSLESS_BOOK_SCHEMA_VERSION
    ? one<{ count: number }>(database.prepare(`
        SELECT COUNT(*) AS count
        FROM term_retrofit_items AS item
        JOIN term_retrofit_jobs AS job ON job.job_id=item.job_id
        WHERE job.run_id=? AND job.status NOT IN ('cancelled','rolled_back')
          AND item.status IN ('needs_attention','failed')
      `), runId)?.count ?? 0
    : 0;
  return {
    runId: run.run_id,
    sourceVersion: run.source_version,
    protocolVersion: run.protocol_version,
    modelId: run.model_id,
    runStatus: run.status,
    runMetadata: JSON.parse(run.metadata_json) as unknown,
    canonicalSha256: source.canonical_sha256,
    ...((JSON.parse(source.source_payload_json) as CertifiedSourceInput).scope === undefined ? {} : {
      sourceScope: (JSON.parse(source.source_payload_json) as CertifiedSourceInput).scope }),
    sourceLanguage: getSourceLanguageProfile((JSON.parse(source.source_payload_json) as { sourceLanguage?: string }).sourceLanguage).id,
    canonicalChars: source.canonical_chars,
    blocks,
    windows: readRunWindows(database, runId),
    memberships,
    translations,
    knowledgeRevisions,
    snapshots,
    conceptBindings,
    missingConceptBindings,
    revalidationTasks: reader.revalidationTasks(runId),
    queuedKnowledgeChangeCount,
    pendingActiveTermImpactCount,
    openTermRetrofitItemCount,
    attentionTermRetrofitItemCount,
    invalidTermRetrofitBlockIds: schemaVersion === LOSSLESS_BOOK_SCHEMA_VERSION
      ? invalidTermRetrofitBlockIds() : [],
  };
}
