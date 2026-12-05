import { readFileSync } from "node:fs";
import type { DirectName, DirectParagraph, DirectRecord } from "./direct-translation.js";
import { buildDirectPrompt, directResponseData, directSourceContains, directSourceCount, equivalentDirectRendering, matchesFoldedNameForm, recallDirectNames, relevantDirectNames, DirectOutputError } from "./direct-translation.js";
import { DIRECT_REVISION_SYSTEM_PROMPT, parseRevisionTranslation, versionedName, occurrences, type VersionedName } from "./direct-name-revisions.js";
import { stripEpubStructuralMarkers } from "../source/epub-structure.js";
import { hasInvalidUnicodeScalar, hasProhibitedFormatControl } from "../text/semantic-text.js";

export const DIRECT_COMPACT_VERSION = "direct-translation-5";
export const DIRECT_ORDINAL_VERSION = "direct-translation-6";
export const DIRECT_POLISH_VERSION = "direct-translation-8";
export const DIRECT_CONTINUITY_VERSION = "direct-translation-7";
// Keep the protocol-four prompt immutable for exact resume identity.
export const DIRECT_COMPACT_SYSTEM_PROMPT = DIRECT_REVISION_SYSTEM_PROMPT.split("\n").filter(line =>
  !line.startsWith("Return JSON:") && !line.startsWith("nameUses records")).concat([
  'Return JSON: {"paragraphs":[["paragraph-id","translation"]],"names":[{"id":"new1","source":"literal source form","target":"rendering","kind":"person|place|organization|work|term","scope":"book|context","sense":"brief meaning","evidence":{"paragraphId":"id","quote":"literal source quote"}}],"nameUses":[["n0","paragraph-id"]],"nameChanges":[{"nameId":"n0","expectedRevision":1,"target":"proposed rendering","reason":"brief source-based reason","evidence":{"paragraphId":"id","quote":"literal source passage"}}]}.',
  "Only person/place/organization/work entities use scope=book. Distinctive terms MUST use kind=term, scope=context and a concise sense. Ordinary words are omitted.",
  "sharedNames use short request-local ids n0, n1, etc. New entries use new1, new2, etc. These identifiers are valid only in this request.",
  "Record each actual use as [nameId, paragraphId]. The program derives character positions; do not count characters or reproduce full objects. At most 256 uses.",
  "If the rendering differs or occurs more than once in the paragraph, use [nameId, paragraphId, exactTargetOrNull, zeroBasedOccurrence]. Null means the catalog target (or the proposed target for a nameChanges entry).",
  "If the same source spelling has distinct catalog referents, append a fifth field with a short literal source quote distinguishing this use. Omit uncertain associations; never assign an unrelated homonym.",
  "referenceNames are earlier model suggestions, not current catalog entries or user-owned rules. Consider only the matching sense. On first use return a new typed name attested to CURRENT source paragraphs; do not propose a revision to a reference with no shared id.",
]).join("\n");

export const DIRECT_ORDINAL_SYSTEM_PROMPT = DIRECT_COMPACT_SYSTEM_PROMPT
  .replaceAll('"paragraph-id"', "0").replaceAll('"paragraphId":"id"', '"paragraphId":0')
  + "\nParagraph IDs are zero-based JSON integers local to this request. Copy each ID exactly, including in naming evidence and uses.";

// An early protocol-7 run is selected only when its entire recorded identity matches.
export const DIRECT_EARLY_CONTINUITY_PROMPT = [
  DIRECT_ORDINAL_SYSTEM_PROMPT,
  "previousTarget 是紧邻上一段的定稿中文，仅用于对齐对话语气、人称和行文衔接。不要重复或续写。",
  "对无同形异义的 locked sharedNames，若标准 target 至少两个字符，且在本段译文的出现次数与原文 source 精确整词命中次数相等且大于零，可省略相应 nameUses，由程序推导坐标。new1 等新词、包装或变形译名、多义词及次数不等时仍须申报。",
].join("\n");

export const DIRECT_CONTINUITY_SYSTEM_PROMPT = [
  ...DIRECT_ORDINAL_SYSTEM_PROMPT.split("\n").filter(line => !line.startsWith("Use locked shared names") && !line.startsWith("When new source evidence")),
  "同一指代沿用 locked 译名，勿推断别名或合并同形异义词。新证据支持更改模型所定专名时，在译文使用新译名并提交 nameChanges，附当前修订号和原文引证，最多 8 条。勿改用户定名或借新词条绕过修订。",
  "previousTarget 是紧邻上一段的定稿中文，仅用于对齐对话语气、人称和行文衔接。不要重复或续写。",
  "scope=book 的实体省略 sense，仅在区分同拼写的不同指代时填写。只在本段原文精确整词包含 source 时申报 nameUses；原文只有 Silk 时不要申报 Patera Silk。",
  "对无同形异义的 locked sharedNames，采用标准 target，或提交单一 nameChanges 并采用其新 target 时，若该译名至少两个字符，且本段译文出现次数与原文 source 精确整词次数相等且大于零，可省略相应 nameUses。new1 等新词、包装或变形译名、多义词及次数不等时仍须申报。",
  "同一设定概念优先沿用 sharedNames 和 referenceNames 中 kind=term 的 preferred 译名，仅在语境确属不同词义时另译。首次申报优先选本段实际出现的单数或基本词形，勿重复申报 sharedNames 中已同译的词条。",
].join("\n");

function referenceName(n: DirectName): DirectName {
  return { source: n.source.trim(), target: n.target.trim(), ...(n.kind ? { kind: n.kind } : {}),
    ...(n.scope ? { scope: n.scope } : {}), ...(n.sense ? { sense: n.sense.trim() } : {}), ...(n.policy ? { policy: n.policy } : {}) };
}

export function recalledReferences(names: DirectName[], paragraphs: DirectParagraph[], shared: DirectName[], earlyContinuity = false): DirectName[] {
  const references = new Map<string, DirectName>();
  const exact = Map.groupBy(shared, name => name.source);
  const preferredTerms = relevantDirectNames(shared.filter(n => n.policy === "preferred" && n.kind === "term"), paragraphs);
  for (const name of recallDirectNames(names, paragraphs)) {
    if (exact.get(name.source)?.some(n => n.sense === name.sense)) continue;
    if (!earlyContinuity && name.policy === "preferred" && name.kind === "term" && !paragraphs.some(p => directSourceContains(p.source, name.source))
      && preferredTerms.some(n => matchesFoldedNameForm(n.source, name.source))) continue;
    const reference = referenceName(name);
    references.set(JSON.stringify(reference), reference);
  }
  return [...references.values()];
}

export function normalizeNamingReferences(value: readonly DirectName[]): DirectName[] {
  if (!Array.isArray(value) || value.length > 10000) throw new Error("invalid naming reference list");
  const clean = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max
    && !/[\r\n\u0000-\u001f⟦⟧]/u.test(v) && !hasInvalidUnicodeScalar(v) && !hasProhibitedFormatControl(v);
  return value.map(n => {
    if (!n || !clean(n.source, 120) || !clean(n.target, 64)
      || (n.kind !== undefined && !["person", "place", "organization", "work", "term"].includes(n.kind))
      || (n.scope !== undefined && n.scope !== (n.kind === "term" ? "context" : "book"))
      || (n.kind === "term" && !clean(n.sense, 160))
      || (n.sense !== undefined && !clean(n.sense, 160))
      || (n.policy !== undefined && !["locked", "preferred"].includes(n.policy))) throw new Error("invalid naming reference entry");
    return referenceName(n);
  });
}

export function loadNamingReferences(path: string): DirectName[] {
  const value = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
  if (value?.schema !== "folioloom-naming-reference-1" || !Array.isArray(value.names)
    || Object.keys(value).some(k => !["schema", "names"].includes(k))) throw new Error("invalid naming reference file");
  return normalizeNamingReferences(value.names);
}

export function buildCompactPrompt(p: DirectParagraph[], n: DirectName[], neighbors: string[], style: unknown, refs: DirectName[], ordinalIds = false,
  continuity?: { previousTarget?: string }): string {
  const names = n.map((name, i) => ({ ...versionedName(name), nameId: `n${i}` }));
  const result = JSON.parse(buildDirectPrompt({ paragraphs: p, names, neighbors, style, candidates: [], seed: false, typed: true, revisioned: true }));
  if (ordinalIds) result.paragraphs = p.map((paragraph, index) => [index, paragraph.source]);
  result.referenceNames = continuity ? refs : relevantDirectNames(refs, p).filter(r => !n.some(name => name.source === r.source));
  if (continuity?.previousTarget) result.previousTarget = continuity.previousTarget;
  return JSON.stringify(result);
}

type CompactUse = { nameId: string; paragraphId: string; target: string; occurrence: number; quote: string };

function normalizeDeclaredNames(declared: DirectName[], catalog: VersionedName[]) {
  const bySource = Map.groupBy(declared.filter(n => typeof n?.source === "string"), n => n.source.trim());
  for (const [source, group] of bySource) {
    const known = catalog.filter(n => n.source === source);
    const books = group.filter(n => n.scope === "book");
    const book = books[0];
    if (books.length === 1 && book?.kind && ["person", "place", "organization", "work"].includes(book.kind)
      && typeof book.target === "string" && book.target.trim()) {
      const locked = known.filter(n => n.scope === "book" && n.policy === "locked");
      if (!locked.length) delete book.sense;
      if (locked.length === 1) {
        const existing = locked[0]!;
        const distinctSenses = existing.sense && typeof book.sense === "string" && book.sense.trim() && book.sense.trim() !== existing.sense;
        if (book.kind === existing.kind || (!distinctSenses && equivalentDirectRendering(source, existing.target, book.target))) {
          book.kind = existing.kind;
          if (existing.sense) book.sense = existing.sense;
          else delete book.sense;
        }
      }
    }
    const terms = group.filter(n => n.kind === "term");
    const term = terms[0];
    if (terms.length === 1 && term?.scope === "context" && typeof term.target === "string") {
      const existing = known.find(n => n.policy === "preferred" && n.kind === "term" && equivalentDirectRendering(source, n.target, term.target));
      if (existing?.sense) term.sense = existing.sense;
    }
  }
}

function inferLockedReceipts(rows: unknown, source: DirectParagraph[], catalog: VersionedName[], declared: DirectName[],
  uses: CompactUse[], changes: { nameId: string; target?: unknown }[], earlyContinuity: boolean): CompactUse[] {
  const spellings = Map.groupBy([...catalog, ...declared], n => typeof n?.source === "string" ? n.source.trim() : undefined);
  const proposals = Map.groupBy(changes, change => change.nameId);
  const eligible: Array<{ name: VersionedName; target: string }> = [];
  for (const name of catalog) {
    if (name.policy !== "locked" || spellings.get(name.source)?.length !== 1) continue;
    let target = name.target.trim();
    const group = proposals.get(name.nameId);
    if (group) {
      if (earlyContinuity || group.length !== 1 || typeof group[0]?.target !== "string") continue;
      target = group[0].target.trim();
      if (equivalentDirectRendering(name.source, name.target, target)) continue;
    }
    if ([...target].length >= 2) eligible.push({ name, target });
  }
  const inferred: CompactUse[] = [];
  if (!eligible.length || !Array.isArray(rows)) return inferred;
  const paragraphs = new Map(source.map(p => [p.id, p]));
  const explicit = Map.groupBy(uses, u => u.paragraphId);
  for (const row of rows) {
    if (!Array.isArray(row) || typeof row[1] !== "string") continue;
    const p = paragraphs.get(row[0]);
    if (!p) continue;
    const targetText = row[1], reported = explicit.get(p.id) ?? [];
    const spans: Array<{ start: number; end: number; use?: CompactUse }> = [];
    for (const use of reported) {
      if (typeof use.target !== "string" || !Number.isSafeInteger(use.occurrence)) continue;
      const start = occurrences(targetText, use.target)[use.occurrence];
      if (start !== undefined) spans.push({ start, end: start + use.target.length });
    }
    for (const { name, target } of eligible) {
      if (reported.some(u => u.nameId === name.nameId) || (name.applicableBlockIds && !name.applicableBlockIds.includes(p.blockId))) continue;
      const starts = occurrences(targetText, target);
      if (!starts.length || starts.length !== directSourceCount(p.source, name.source)) continue;
      for (const [occurrence, start] of starts.entries()) spans.push({ start, end: start + target.length,
        use: { nameId: name.nameId, paragraphId: p.id, target, occurrence, quote: name.source } });
    }
    // One ambiguous position disqualifies that name's entire group, independent of catalog order.
    spans.sort((a, b) => a.start - b.start);
    const blocked = new Set<string>();
    let end = 0;
    for (const [i, span] of spans.entries()) {
      if (span.use && (span.start < end || (spans[i + 1]?.start ?? Infinity) < span.end)) blocked.add(span.use.nameId);
      end = Math.max(end, span.end);
    }
    for (const { use } of spans) if (use && !blocked.has(use.nameId)) inferred.push(use);
  }
  return inferred;
}

/** Expand request-local associations before evidence and coordinate validation. */
export function expandCompactResponse(raw: string, source: DirectParagraph[], shared: DirectName[], ordinalIds = false, inferLockedUses = false, earlyContinuity = false) {
  const data = directResponseData(raw);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new DirectOutputError("response is not an object");
  if (ordinalIds) {
    const originalId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? source[value]?.id : undefined;
    for (const row of Array.isArray(data.paragraphs) ? data.paragraphs : []) {
      if (Array.isArray(row)) row[0] = originalId(row[0]);
    }
    for (const key of ["names", "nameChanges"]) {
      for (const item of Array.isArray(data[key]) ? data[key] : []) {
        if (item?.evidence && typeof item.evidence === "object") item.evidence.paragraphId = originalId(item.evidence.paragraphId);
      }
    }
    for (const use of Array.isArray(data.nameUses) ? data.nameUses : []) {
      if (Array.isArray(use)) use[1] = originalId(use[1]);
      else if (use && typeof use === "object") use.paragraphId = originalId(use.paragraphId);
    }
  }
  const catalog = shared.map(versionedName);
  const declared = Array.isArray(data.names) ? data.names : [];
  if (inferLockedUses && !earlyContinuity) normalizeDeclaredNames(declared, catalog);
  const byAlias = new Map(catalog.map((n, i) => [`n${i}`, n]));
  const fullId = (id: unknown) => typeof id === "string" ? byAlias.get(id)?.nameId ?? id : id;
  const changes = (Array.isArray(data.nameChanges) ? data.nameChanges : []).map((c: any) => ({ ...c, nameId: fullId(c?.nameId) }));
  const spelling = (n: DirectName | undefined) => inferLockedUses && !earlyContinuity && typeof n?.source === "string" ? n.source.trim() : n?.source;
  const bySpelling = Map.groupBy([...catalog, ...declared], spelling);
  const uses = (Array.isArray(data.nameUses) ? data.nameUses : []).map((use: any) => {
    if (!Array.isArray(use)) return { ...use, nameId: fullId(use?.nameId) };
    if (use.length < 2 || use.length > 5) return inferLockedUses ? { nameId: fullId(use[0]), paragraphId: use[1] } : {};
    const [id, paragraphId, rendered, ordinal, quote] = use;
    const name = byAlias.get(id) ?? catalog.find(n => n.nameId === id) ?? declared.find((n: any) => n?.id === id);
    const target = rendered ?? changes.find((c: any) => c.nameId === fullId(id))?.target ?? name?.target;
    const row = Array.isArray(data.paragraphs) ? data.paragraphs.find((r: any) => Array.isArray(r) && r[0] === paragraphId) : undefined;
    let occurrence = ordinal;
    if (occurrence === undefined && typeof target === "string" && target.length && typeof row?.[1] === "string") {
      const at = row[1].indexOf(target);
      if (at >= 0 && row[1].indexOf(target, at + target.length) < 0) occurrence = 0;
    }
    const sourceForm = spelling(name);
    const homonyms = bySpelling.get(sourceForm) ?? [];
    const sameRendering = inferLockedUses && !earlyContinuity && quote === undefined && typeof sourceForm === "string" && typeof name?.target === "string" && !!name.target.trim()
      && homonyms.every(n => typeof n?.target === "string" && n.target.trim() && equivalentDirectRendering(sourceForm, name.target, n.target));
    const attestation = quote ?? (homonyms.length === 1 || sameRendering ? sourceForm : undefined);
    return { nameId: fullId(id), paragraphId, target, occurrence, quote: attestation };
  });
  if (!inferLockedUses) return { ...data, nameUses: uses, nameChanges: changes };
  // The 256-use wire limit applies to model declarations. Host coordinates still pass the same validator.
  const inferred = uses.length <= 256 ? inferLockedReceipts(data.paragraphs, source, catalog, declared, uses, changes, earlyContinuity) : [];
  return { ...data, nameUses: uses.concat(inferred), nameChanges: changes, inferredUseCount: inferred.length };
}

export function parseCompactTranslation(raw: string, source: DirectParagraph[], shared: DirectName[], ordinalIds = false, inferLockedUses = false, earlyContinuity = false) {
  const data = expandCompactResponse(raw, source, shared, ordinalIds, inferLockedUses, earlyContinuity);
  return parseRevisionTranslation(JSON.stringify(data), source, shared, inferLockedUses ? data.inferredUseCount : 0);
}

function paragraphOutputCost(paragraph: DirectParagraph, forms: readonly string[]): number {
  const plain = stripEpubStructuralMarkers(paragraph.source);
  const knownUses = forms.reduce((count, form) => count + (directSourceContains(plain, form) ? plain.split(form).length - 1 : 0), 0);
  const candidates = plain.match(/\b[A-Z][a-z]+\b/gu)?.length ?? 0;
  const markers = paragraph.source.length - plain.length;
  return Math.ceil(plain.length * .6 + markers / 2 + 32 + Math.max(knownUses, candidates) * 18);
}

export function directReserveFactor(effort?: string | null): number {
  if (effort === "off" || effort === "minimal" || effort === "low") return 2;
  return effort === "medium" || effort === "on" ? 3 : 4;
}

export function fragmentOutputReservation(paragraphs: DirectParagraph[], names: DirectName[], maxOutputTokens: number, effort?: string | null): number {
  const forms = [...new Set(names.map(name => name.source))];
  const visible = paragraphs.reduce((cost, paragraph) => cost + paragraphOutputCost(paragraph, forms), 0);
  return Math.min(maxOutputTokens, visible * directReserveFactor(effort));
}

/** Visible JSON estimate plus a conservative reasoning reserve; never split an original paragraph. */
export function planDirectFragments(p: DirectParagraph[], names: DirectName[], maxOutputTokens: number, maxParagraphs = 24,
  options?: { effort?: string | null; maxVisibleTokens?: number }): DirectParagraph[][] {
  const budget = Math.max(1, Math.min(options?.maxVisibleTokens ?? 6000, Math.floor(maxOutputTokens / directReserveFactor(options?.effort))));
  const result: DirectParagraph[][] = []; let batch: DirectParagraph[] = [], cost = 0;
  const forms = [...new Set(names.map(n => n.source))];
  for (const paragraph of p) {
    const estimate = paragraphOutputCost(paragraph, forms);
    if (batch.length && (batch.length >= maxParagraphs || cost + estimate > budget)) { result.push(batch); batch = []; cost = 0; }
    batch.push(paragraph); cost += estimate;
  }
  if (batch.length) result.push(batch);
  return result;
}

export function directGenerationUsage(records: readonly DirectRecord[], windowId: string, isInFlight?: (requestId: string) => boolean, polish = false) {
  const requests = records.filter(r => r.kind === "request" && r.windowId === windowId);
  const successes = requests.filter(r => records.some(v => v.kind === "fragment_result" && v.payload.requestId === r.id && v.payload.accepted === true)).length;
  const chargedTokens = requests.reduce((n, r) => {
    const response = records.find(v => v.kind === "response" && v.payload.requestId === r.id);
    const actual = Number(response?.payload.totalTokens ?? 0), predicted = Number(r.payload.predictedTokens ?? 0);
    return n + (response?.payload.usageComplete === true && !isInFlight?.(r.id) ? actual : Math.max(actual, predicted));
  }, 0);
  const softFailures = polish ? requests.filter(r => r.payload.softStructure === true && !records.some(v =>
    v.kind === "fragment_result" && v.payload.requestId === r.id && v.payload.accepted === true)).length : 0;
  return { requests: requests.length, successes, failures: requests.length - successes - softFailures, chargedTokens };
}
