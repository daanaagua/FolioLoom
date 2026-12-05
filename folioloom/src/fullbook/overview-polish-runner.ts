import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { BookContext } from "./book-context.js";
import { RunLease } from "../kernel/run-lease.js";
import { LosslessBookStore } from "../storage/lossless-book-store.js";
import { auditLosslessBookExport } from "../report.js";
import { directHash, directParagraphs, parseDirectResponse, relevantDirectNames } from "./direct-translation.js";
import { directNamingStatus, type NameUse, type RevisionWindow } from "./direct-name-revisions.js";
import { polishLayout, structureFacts, factDescription, normalizePolishQuotes, conservesDialogue } from "./polish-structure.js";
import { migrateUses, replaceSpans } from "./polish-receipts.js";
import { allowedReplacements, classifyTerm, decidedPairs, knownPolishPairs, polishTermSheet, type PolishParagraph, type PolishTerm } from "./overview-polish.js";
import { PolishBudget, type PolishLimits } from "./polish-budget.js";
import type { TranslationRuntime } from "./types.js";

type Base = { storePath: string; manifestPath: string; runId: string };
type Edit = { id: string; before: string; after: string; levels: string[]; uses: NameUse[] };
function atomicWrite(path: string, text: string) {
  const temp = path + "." + randomUUID() + ".tmp";
  writeFileSync(temp, text, { flag: "wx", flush: true });
  renameSync(temp, path);
}

async function loadBook(db: LosslessBookStore, options: Base) {
  const { runId } = options, context = BookContext.openLossless({ manifestPath: options.manifestPath });
  try {
    const run = db.listTranslationRuns().find(r => r.runId === runId);
    if (!run || run.sourceVersion !== context.sourceLedger.sourceVersion) throw new Error("polish source/run identity mismatch");
    const naming = directNamingStatus(db, runId);
    if (!/^direct-translation-[4-8]$/u.test(naming.protocol) || naming.unpublishedWaves.length
      || !auditLosslessBookExport(db, runId).audit.structurallyComplete) throw new Error("polish requires a complete revisioned direct run");
    const layout = await polishLayout(context), windows = new Map<string, RevisionWindow>();
    for (const record of db.directRecords(runId)) if (record.kind === "name_revision_commit")
      for (const w of record.payload.windows as RevisionWindow[]) windows.set(w.windowId, w);
    const active = new Map(db.activeTranslations(runId).map(t => [t.blockId, t]));
    const byId = new Map<string, PolishParagraph>();
    for (const w of windows.values()) {
      for (const t of w.result.translations) if (active.get(t.blockId)?.text !== t.text) throw new Error("polish lineage differs from active text");
      for (const [i, p] of w.source.entries()) {
        const row = w.result.paragraphs[i];
        if (!row || row[0] !== p.id || byId.has(p.id)) throw new Error("invalid polish paragraph lineage");
        byId.set(p.id, { ...p, target: row[1], protected: layout.protected.has(p.id), section: layout.section.get(p.id) ?? "",
          uses: w.result.nameUses.filter(u => u.paragraphId === p.id) });
      }
    }
    const rows = directParagraphs(context.losslessBlocks).map(p => {
      const row = byId.get(p.id);
      if (!row || row.source !== p.source || row.blockId !== p.blockId) throw new Error("polish source paragraph lineage mismatch");
      return row;
    });
    if (rows.length !== byId.size) throw new Error("polish lineage contains extra paragraphs");
    const inputHash = directHash([...active.values()].map(t => [t.blockId,t.version,t.text]));
    return { rows, windows, active, naming, inputHash, sourceVersion: run.sourceVersion };
  } finally { context.close(); }
}
type Loaded = Awaited<ReturnType<typeof loadBook>>;

function scan(book: Loaded) {
  const pairs = knownPolishPairs(book.naming);
  const candidates = book.rows.filter(r => !r.protected).flatMap(row => {
    const normalized = normalizePolishQuotes(row.target), facts = structureFacts(row.source, normalized);
    const known = pairs.filter(p => allowedReplacements(row, p, book.naming.names).length);
    return normalized === row.target && !facts.length && !known.length ? [] : [{ id: row.id, l0: normalized !== row.target, facts, known }];
  });
  return { sourceVersion: book.sourceVersion, inputHash: book.inputHash, protectedParagraphs: book.rows.filter(r => r.protected).length,
    candidates, terms: polishTermSheet(book.naming, book.rows) };
}

export async function scanOverviewPolish(options: Base) {
  const db = LosslessBookStore.openReadOnly(options.storePath);
  try { return scan(await loadBook(db, options)); } finally { db.close(); }
}
export function polishStatus(directory: string) {
  return JSON.parse(readFileSync(join(directory, "polish-report.json"), "utf8"));
}
const asObject = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function renderSheet(terms: PolishTerm[]) {
  const escape = (s: string) => s.replaceAll("|", "\\|").replace(/\s+/gu, " ");
  return ["# Terminology decisions", "", "| Source | Observed forms | Classification | Preferred | Examples |",
    "| --- | --- | --- | --- | --- |", ...terms.map(term => "| " + [term.source,
      Object.entries(term.counts).map(([s,n]) => s + " (" + n + ")").join(", "), term.classification, term.standard ?? "—",
      term.examples.slice(0,3).map(e => e.source + " / " + e.target).join(" · ")].map(escape).join(" | ") + " |"), ""].join("\n");
}

function publish(db: LosslessBookStore, runId: string, book: Loaded, edits: Edit[], edition: string) {
  const byId = new Map(edits.map(e => [e.id, e])), history: RevisionWindow[] = [];
  const patches: { blockId: string; expectedVersion: number; before: string; after: string }[] = [];
  for (const original of book.windows.values()) {
    if (!original.source.some(p => byId.has(p.id))) continue;
    const w = structuredClone(original);
    for (const row of w.result.paragraphs) {
      const edit = byId.get(row[0]);
      if (!edit) continue;
      if (row[1] !== edit.before) throw new Error("stale polish paragraph");
      row[1] = edit.after;
      w.result.nameUses = [...w.result.nameUses.filter(u => u.paragraphId !== row[0]), ...edit.uses];
    }
    w.result.translations = parseDirectResponse(JSON.stringify({ paragraphs: w.result.paragraphs }), w.source, []).translations;
    for (const t of w.result.translations) {
      const initial = book.active.get(t.blockId)!;
      if (t.text !== initial.text) patches.push({ blockId: t.blockId, expectedVersion: initial.version, before: initial.text, after: t.text });
    }
    history.push(w);
  }
  if (!patches.length) return 0;
  const key = directHash([edition, book.inputHash, edits]);
  if (!db.directRecords(runId).some(r => r.kind === "name_revision_plan" && r.key === key)) db.appendDirectRecord(runId, {
    id: "name-revision-plan:" + key, kind: "name_revision_plan", key, at: Date.now(), windowId: history[0]!.windowId,
    payload: { edition, waveKey: key, baseCatalogHash: directHash(book.naming.names), historicalPatches: patches,
      plan: { names: book.naming.names, windows: [], history, decisions: [], pending: [], patches: [] },
      evidence: edits.map(e => ({ paragraphId: e.id, levels: e.levels, before: directHash(e.before), after: directHash(e.after) })) } });
  db.commitDirectNameRevisionPlan(runId, key, patches);
  return patches.length;
}

export async function runOverviewPolish(options: Base & { mode: "report" | "auto"; output: string; limits: PolishLimits; runtime: TranslationRuntime }) {
  const { output, runId, mode, limits, runtime } = options;
  mkdirSync(output, { recursive: true });
  const lease = RunLease.acquire(join(output, ".polish.lock"), "polish:" + runId);
  let storeLease: ReturnType<typeof RunLease.acquire> | undefined, db: LosslessBookStore | undefined;
  try {
    if (mode === "auto") storeLease = RunLease.acquire(resolve(options.storePath) + ".run.lock", "lossless:" + runId);
    db = mode === "report" ? LosslessBookStore.openReadOnly(options.storePath) : new LosslessBookStore(options.storePath);
    const book = await loadBook(db, options);
    const identity = { schema: "overview-polish-1", runId, mode, source: book.sourceVersion, limits,
      model: [runtime.model.id, runtime.model.provider, directHash(runtime.model.baseUrl), runtime.effort, runtime.thinkingLevel] };
    const path = join(output, "identity.json");
    const saved = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    if (saved && directHash(saved.identity) !== directHash(identity)) throw new Error("polish output identity or limits changed");
    const edition = directHash([identity, saved?.inputHash ?? book.inputHash]);
    const reportPath = join(output, "polish-report.json");
    if (saved && existsSync(reportPath)) {
      const report = polishStatus(output);
      const plan = db.directRecords(runId).find(r => r.kind === "name_revision_plan" && r.payload.edition === edition);
      if (plan && db.directRecords(runId).some(r => r.kind === "name_revision_commit" && r.payload.planKey === plan.key)) {
        if (report.state === "prepared") { report.state = "applied"; atomicWrite(reportPath, JSON.stringify(report, null, 2)); }
        return report;
      }
      if (report.state === "complete" && saved.inputHash === book.inputHash) return report;
    }
    if (saved && saved.inputHash !== book.inputHash) throw new Error("polish input version changed");
    if (!saved) writeFileSync(path, JSON.stringify({ identity, inputHash: book.inputHash }), { flag: "wx", flush: true });
    const plan = scan(book), budget = new PolishBudget(join(output, "calls.jsonl"), runtime, limits);
    const terms: PolishTerm[] = [];
    for (const term of plan.terms) {
      const reply = await budget.ask("L3", 'Classify the supplied renderings in context. Use monosemous only for one distinctive named concept. Ordinary words, distinct senses and wordplay need human review. Return {"classification":"monosemous|polysemous|pun","standard":"observed form","confidence":"high|low"}.', term);
      terms.push(classifyTerm(term, reply));
    }
    const candidates = new Map(plan.candidates.map(c => [c.id, c]));
    const termPairs = terms.flatMap(decidedPairs);
    const edits: Edit[] = [];
    if (mode === "auto") for (const [index, row] of book.rows.entries()) {
      if (row.protected) continue;
      const candidate = candidates.get(row.id);
      let target = row.target, uses = row.uses;
      const levels: string[] = [];
      function accept(next: string, level: string, spans?: ReturnType<typeof allowedReplacements>) {
        if (next === target) return;
        const moved = migrateUses(uses, target, next, spans);
        if (!moved) return;
        try { parseDirectResponse(JSON.stringify({ paragraphs: [[row.id, next]] }), [row], []); } catch { return; }
        target = next; uses = moved; levels.push(level);
      }
      if (candidate?.l0) accept(normalizePolishQuotes(target), "L0");
      if (candidate?.facts.length) {
        const nearby = book.rows.slice(Math.max(0,index-4), index+5).filter(r => r.id !== row.id && r.section === row.section)
          .map(r => ({ source: r.source, target: r.target }));
        const input = { source: row.source, initial: target, facts: candidate.facts.map(f => factDescription[f]), nearby,
          sharedNames: relevantDirectNames(book.naming.names, [row]).map(n => [n.source,n.target]) };
        const response = asObject(await budget.ask("L1", 'Retranslate the single paragraph completely. Keep existing dialogue, names, interruptions, whitespace and slots. Return {"translation":"full paragraph"} or {"action":"KEEP"}.', input));
        if (typeof response.translation === "string" && response.translation !== target && conservesDialogue(row.source, target, response.translation)) {
          const review = asObject(await budget.ask("L1-verify", 'Independently compare the entire source and both translations. ACCEPT only a faithful repair preserving all dialogue, referents, interruptions and formatting. Return {"action":"ACCEPT"} or {"action":"KEEP"}.', { ...input, proposed: response.translation }));
          if (review.action === "ACCEPT") accept(response.translation, "L1");
        }
      }
      const proposals = [...candidate?.known ?? [], ...termPairs].flatMap(pair => {
        const spans = allowedReplacements({ ...row, target, uses }, pair, book.naming.names);
        return spans.length ? [{ pair, spans }] : [];
      });
      const spans = proposals.flatMap(p => p.spans).sort((a,b) => a.start-b.start);
      if (spans.length && spans.every((s,i) => !i || s.start >= spans[i-1]!.start + spans[i-1]!.before.length)) {
        const review = asObject(await budget.ask("L2-verify", 'Does each marked old form denote the exact proposed entity here? KEEP ambiguous uses, wordplay and qualified titles. Return only {"action":"ACCEPT"} or {"action":"KEEP"}.',
          { source: row.source, target, proposals }));
        if (review.action === "ACCEPT") accept(replaceSpans(target, spans), "L2", spans);
      }
      if (target !== row.target) edits.push({ id: row.id, before: row.target, after: target, uses, levels });
    }
    const changedIds = new Set(edits.map(e => e.id));
    const report = { edition, runId, mode, state: edits.length ? "prepared" : "complete", budget: budget.status(), terms,
      protectedParagraphs: plan.protectedParagraphs, candidates: plan.candidates, changes: edits.map(({uses: _, ...edit}) => edit),
      blocks: new Set(book.rows.filter(r => changedIds.has(r.id)).map(r => r.blockId)).size };
    atomicWrite(join(output, "polish-report.md"), renderSheet(terms));
    atomicWrite(reportPath, JSON.stringify(report, null, 2));
    if (edits.length) {
      report.blocks = publish(db, runId, book, edits, edition);
      report.state = "applied";
      atomicWrite(reportPath, JSON.stringify(report, null, 2));
    }
    return report;
  } finally { db?.close(); storeLease?.release(); lease.release(); }
}
