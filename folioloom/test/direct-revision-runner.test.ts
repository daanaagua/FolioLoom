import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxProvider, fauxAssistantMessage, type Context } from "@earendil-works/pi-ai";
import { BookContext } from "../src/fullbook/book-context.js";
import { type DirectName, directHash } from "../src/fullbook/direct-translation.js";
import type { RevisionTranslation } from "../src/fullbook/direct-name-revisions.js";
import { writeStoredZip } from "../src/export/stored-zip.js";
import { stripEpubStructuralMarkers } from "../src/source/epub-structure.js";
import { importSource } from "../src/source/source-importer.js";
import { runBook } from "../src/fullbook/book-runner.js";
import { LosslessBookStore } from "../src/storage/lossless-book-store.js";
import { auditLosslessBookExport, writeLosslessBookArtifacts } from "../src/report.js";
import { verifyExport } from "../src/export/export-verifier.js";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "folioloom-revision-")), source = join(root, "source.txt");
  writeFileSync(source, Array.from({ length: 4 }, (_, i) => `Chapter ${i + 1}\n\n` + "Heron Isle is named for the birds nesting there. ".repeat(40)).join("\n\n"));
  const imported = await importSource({ sourcePath: source, projectDirectory: join(root, "project"), sourceLanguage: "en" });
  const faux = fauxProvider(); let calls = 0;
  const snapshots: any[] = [];
  faux.setResponses(Array.from({ length: 10 }, () => async (context: Context) => {
    const message = context.messages.findLast(m => m.role === "user")!;
    const p = JSON.parse(typeof message.content === "string" ? message.content : message.content.filter(c => c.type === "text").map(c => c.text).join(""));
    const n = ++calls; snapshots.push(p.sharedNames);
    if (n === 2) await new Promise(r => setTimeout(r, 20));
    const shared = p.sharedNames.find((s: any) => s.source === "Heron Isle");
    const first = p.paragraphs.find(([, s]: [string, string]) => s.includes("Heron Isle"));
    const target = n === 2 || n > 3 ? "鹭岛" : "赫伦岛";
    return fauxAssistantMessage(JSON.stringify({ paragraphs: p.paragraphs.map(([id, source]: [string, string]) => [id, source.includes("Heron Isle") ? `${target}在海中。` : "章节"]),
      names: !shared ? [{ id: "new1", source: "Heron Isle", target, kind: "place", scope: "book", evidence: { paragraphId: first[0], quote: "Heron Isle" } }] : [],
      nameUses: p.paragraphs.filter(([, s]: [string, string]) => s.includes("Heron Isle")).map(([id]: [string]) =>
        ({ nameId: shared?.nameId ?? "new1", paragraphId: id, quote: "Heron Isle", target, occurrence: 0 })),
      nameChanges: n === 2 ? [{ nameId: shared.nameId, expectedRevision: shared.revision, target, reason: "The source explains the bird name.", evidence: { paragraphId: first[0], quote: "Heron Isle is named for the birds nesting there." } }] : [] }));
  }));
  const options = { workflow: "direct" as const, manifestPath: imported.manifestPath, storePath: join(root, "book.db"),
    runMeta: { runId: "revisions", protocolVersion: "test" }, model: faux.getModel(), streamFn: faux.provider.streamSimple.bind(faux.provider),
    windowOptions: { maxBlocks: 1, maxSourceTokens: 800 }, maxConcurrency: 2, schedulerMode: "active" as const };
  return { options, calls: () => calls, snapshots };
}

test("the current direct protocol commits a shared revision, patches peers and historical versions, and dispatches no reviews", async () => {
  const f = await fixture(); const result = await runBook(f.options);
  assert.equal(result.outcome, "completed"); assert.equal(f.calls(), result.status.totalWindows);
  assert.equal(f.snapshots[1][0].revision, 1); assert.equal(f.snapshots[2][0].revision, 1);
  assert.equal(f.snapshots[3][0].revision, 2);
  const db = LosslessBookStore.openReadOnly(f.options.storePath);
  try {
    assert.equal(db.directNames("revisions")[0]!.target, "鹭岛");
    assert.equal(db.directNames("revisions")[0]!.revision, 2);
    assert.ok(db.activeTranslations("revisions").some(t => t.version === 2));
    assert.ok(db.activeTranslations("revisions").every(t => !t.text.includes("赫伦岛")));
    assert.equal(db.supervisionRecords("revisions").length, 0); assert.equal(db.qualityRecords("revisions").length, 0);
    assert.equal(auditLosslessBookExport(db, "revisions").audit.strictExportable, true);
    const artifacts = writeLosslessBookArtifacts(db, "revisions", join(dirname(f.options.storePath), "export"), { deliveryMode: "strict" });
    assert.equal(verifyExport(artifacts, db, "revisions", "strict").ok, true);
    const response = db.directRecords("revisions").find(r => r.kind === "response")!;
    assert.ok(String(response.payload.text).includes("赫伦岛"), "raw response is immutable");
  } finally { db.close(); }
});

test("a crash after translations commit but before name publication resumes without new calls", async t => {
  const f = await fixture(); const publish = LosslessBookStore.prototype.commitDirectNameRevisionPlan;
  let publications = 0;
  const fault = t.mock.method(LosslessBookStore.prototype, "commitDirectNameRevisionPlan", function(this: LosslessBookStore, ...args: Parameters<typeof publish>) {
    if (++publications === 2) throw new Error("publication crash");
    return publish.apply(this, args);
  });
  await assert.rejects(() => runBook({ ...f.options, maxWindows: 3 }), /publication crash/u);
  assert.equal(f.calls(), 3); fault.mock.restore();
  let db = LosslessBookStore.openReadOnly(f.options.storePath);
  assert.equal(db.directNames("revisions")[0]!.revision, 1);
  assert.ok(auditLosslessBookExport(db, "revisions").audit.incidentCodes.includes("DIRECT_NAMING_WAVE_PENDING")); db.close();
  let armed = false;
  const transactional = new LosslessBookStore(f.options.storePath, { checkpoint: name => { if (armed && name === "before_commit") throw new Error("atomic publication fault"); } });
  try {
    const plan = transactional.directRecords("revisions").findLast(r => r.kind === "name_revision_plan")!;
    const patches = plan.payload.historicalPatches as Parameters<typeof publish>[2];
    const before = transactional.activeTranslations("revisions");
    armed = true;
    assert.throws(() => transactional.commitDirectNameRevisionPlan("revisions", plan.key, patches), /atomic publication fault/u);
    armed = false;
    assert.deepEqual(transactional.activeTranslations("revisions"), before);
    assert.equal(transactional.directNames("revisions")[0]!.revision, 1);
    assert.throws(() => transactional.commitDirectNameRevisionPlan("revisions", plan.key, patches.map(p => ({ ...p, expectedVersion: p.expectedVersion + 1 }))), /frozen plan/u);
  } finally { transactional.close(); }
  await runBook({ ...f.options, maxWindows: 0 });
  assert.equal(f.calls(), 3);
  db = LosslessBookStore.openReadOnly(f.options.storePath);
  try { assert.equal(db.directNames("revisions")[0]!.revision, 2); assert.ok(db.activeTranslations("revisions").some(t => t.version === 2)); }
  finally { db.close(); }
});

type CompactPrompt = {
  paragraphs: [number, string][];
  sharedNames: (DirectName & { nameId: string; revision: number })[];
  referenceNames: DirectName[];
  previousTarget?: string;
  readOnlyContext: string[];
};

async function continuityFixture(t: TestContext, chapters: string[][], format = "txt") {
  const root = mkdtempSync(join(tmpdir(), "direct-continuity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source." + format);
  if (format === "txt") writeFileSync(source, chapters.flat().join("\n\n"));
  else {
    const files = chapters.map((lines, i) => ({ name: "part" + i + ".xhtml",
      data: '<html xmlns="http://www.w3.org/1999/xhtml"><body>' + lines.map(line => "<p><em>" + line + "</em></p>").join("") + "</body></html>" }));
    writeStoredZip(source, [
      { name: "mimetype", data: "application/epub+zip" },
      { name: "META-INF/container.xml", data: '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>' },
      { name: "book.opf", data: "<package><manifest>" + files.map((f, i) => '<item id="s' + i + '" href="' + f.name + '" media-type="application/xhtml+xml"/>').join("")
        + "</manifest><spine>" + files.map((_, i) => '<itemref idref="s' + i + '"/>').join("") + "</spine></package>" }, ...files,
    ]);
  }
  const imported = await importSource({ sourcePath: source, projectDirectory: join(root, "project"), sourceLanguage: "en" });
  const faux = fauxProvider(), prompts: CompactPrompt[] = [];
  function respond(render: (p: CompactPrompt) => object) {
    faux.setResponses(Array.from({ length: 24 }, () => (context: Context) => {
      const m = context.messages.findLast(m => m.role === "user")!;
      const p = JSON.parse(typeof m.content === "string" ? m.content : m.content.filter(c => c.type === "text").map(c => c.text).join(""));
      prompts.push(p); return fauxAssistantMessage(JSON.stringify(render(p)));
    }));
  }
  return { prompts, respond, options: { workflow: "direct" as const, manifestPath: imported.manifestPath, storePath: join(root, "book.db"),
    runMeta: { runId: "continuity", protocolVersion: "test" }, model: faux.getModel(), streamFn: faux.provider.streamSimple.bind(faux.provider),
    windowOptions: { maxBlocks: 1 }, maxConcurrency: 3 } };
}

for (const format of ["txt", "epub"]) test("continuity aligns waves and isolates settled context across " + format + " sections", async t => {
  const chapters = [64, 64, 33].map((count, i) => Array.from({ length: count }, (_, j) => j ? "Passage " + i + "." + j : "Chapter " + (i + 1)));
  const f = await continuityFixture(t, chapters, format);
  const tail = "回".repeat(304) + "前段收尾";
  f.respond(p => ({ paragraphs: p.paragraphs.map(([id, s]) => [id, s.replace(/Passage 0\.31|Passage \d+\.\d+|Chapter \d+/u, s =>
    s === "Passage 0.31" ? tail : "已译" + s)]) }));
  const result = await runBook({ ...f.options, directProtocolVersion: "direct-translation-7" });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.waves.slice(0, 3).map(w => w.windowIds.length), [1, 1, 2]);
  const byStart = new Map(f.prompts.map(p => [stripEpubStructuralMarkers(p.paragraphs[0]![1]), p]));
  assert.equal(byStart.get("Passage 0.32")!.previousTarget, tail.slice(-300));
  for (const first of ["Chapter 1", "Chapter 2", "Passage 1.32", "Chapter 3"]) assert.ok(!("previousTarget" in byStart.get(first)!));
  assert.ok(f.prompts.every(p => p.readOnlyContext.every(s => typeof s === "string")));
  const db = LosslessBookStore.openReadOnly(f.options.storePath);
  try {
    assert.equal((db.listTranslationRuns()[0]!.metadata as { workflow: { version: string } }).workflow.version, "direct-translation-7");
    if (format === "epub") {
      const context = BookContext.openLossless({ manifestPath: f.options.manifestPath });
      try {
        assert.ok(context.losslessBlocks.every(b => b.structureId === null));
        assert.equal(context.certifiedSource!.ranges.filter(r => r.originKind === "epub_spine_member").length, chapters.length);
        assert.match(f.prompts[0]!.paragraphs[0]![1], /⟦E/u);
      } finally { context.close(); }
    }
  } finally { db.close(); }
});

test("loose references survive targeted repair and inferred locked uses patch the published text on revision", async t => {
  const f = await continuityFixture(t, [
    ["Chapter 1", "Lizard Island, Trivigaunti, Wolf and Heron Isle."],
    ["Chapter 2", "Lizard and Wolves.", "TRIVIGAUNTI arrived.", "Heron Isle and Heron Isle."],
    ["Chapter 3", "Heron Isle is named for the birds."],
  ]);
  const entries = [["Lizard Island", "蜥蜴岛"], ["Trivigaunti", "特里维高人"], ["Wolf", "沃尔夫"], ["Heron Isle", "赫伦岛"]] as const;
  const refs: DirectName[] = [
    { source: "Lizard Island", target: "蜥蜴岛", kind: "place", scope: "book", policy: "locked" },
    { source: "Heron Isle", target: "赫伦村", kind: "place", scope: "book", policy: "locked", sense: "village" },
  ];
  f.respond(p => {
    const rows = p.paragraphs, seed = rows.find(([, s]) => s.startsWith("Lizard Island,"));
    const revision = rows.find(([, s]) => s.includes("named for the birds"));
    const names = seed ? entries.map(([source, target], i) => ({ id: "new" + (i + 1), source, target, kind: "place", scope: "book",
      evidence: { paragraphId: seed[0], quote: source } })) : [];
    const shared = p.sharedNames.find(n => n.source === "Heron Isle");
    const nameChanges = revision ? [{ nameId: shared!.nameId, expectedRevision: shared!.revision, target: "鹭岛", reason: "The island is named for birds.",
      evidence: { paragraphId: revision[0], quote: revision[1] } }] : [];
    return { paragraphs: rows.filter(([, s]) => rows.length !== 4 || !s.startsWith("TRIVIGAUNTI")).map(([id, s]) => [id,
      seed && id === seed[0] ? entries.map(n => n[1]).join("、") : revision && id === revision[0] ? "鹭岛以鸟得名。"
        : s === "Heron Isle and Heron Isle." ? "赫伦岛和赫伦岛。" : "译文。"]),
      names, nameChanges, nameUses: seed ? names.map(n => [n.id, seed[0]]) : [] };
  });
  assert.equal((await runBook({ ...f.options, directProtocolVersion: "direct-translation-7", maxConcurrency: 1, namingReferences: refs })).outcome, "completed");
  const full = f.prompts.find(p => p.paragraphs.length === 4)!;
  assert.deepEqual(full.sharedNames.map(n => n.source), ["Heron Isle"]);
  assert.deepEqual(full.referenceNames, [...entries.slice(0, 3).map(([source, target]) => ({ source, target, kind: "place", scope: "book", policy: "locked" })), refs[1]]);
  const fixed = f.prompts.find(p => p.paragraphs[0]![1] === "TRIVIGAUNTI arrived.")!;
  assert.deepEqual(fixed.sharedNames, []); assert.deepEqual(fixed.referenceNames, [full.referenceNames[1]]);
  const db = LosslessBookStore.openReadOnly(f.options.storePath);
  try {
    const records = db.directRecords("continuity");
    const draft = records.filter(r => r.kind === "name_revision_draft").map(r => r.payload.result as RevisionTranslation)
      .find(r => r.paragraphs.some(([, s]) => s === "赫伦岛和赫伦岛。"))!;
    assert.deepEqual(draft.nameUses.map(u => [u.target, u.start]), [["赫伦岛", 0], ["赫伦岛", 4]]);
    assert.ok(db.activeTranslations("continuity").some(t => t.version === 2 && t.text.includes("鹭岛和鹭岛。")));
    for (const commit of records.filter(r => r.kind === "name_revision_commit")) assert.deepEqual(commit.payload.pending, []);
    assert.ok(!records.some(r => r.kind === "split"));
    assert.equal(auditLosslessBookExport(db, "continuity").audit.strictExportable, true);
  } finally { db.close(); }
});

test("resume requires the settled target, source neighbors and recalled references of the actual request", async t => {
  const f = await continuityFixture(t, [Array.from({ length: 33 }, (_, i) => i === 32 ? "Wolves remain." : "Passage " + i + ".")]);
  const options = { ...f.options, namingReferences: [{ source: "Wolf", target: "沃尔夫" }], maxConcurrency: 1 };
  let translation = "原译";
  f.respond(p => ({ paragraphs: p.paragraphs.map(([id]) => [id, translation]) }));
  await runBook(options);
  assert.equal(f.prompts.length, 2); assert.equal(f.prompts[1]!.previousTarget, translation);
  const original = LosslessBookStore.openReadOnly(options.storePath);
  const records = original.directRecords("continuity"); original.close();
  const request = records.filter(r => r.kind === "request")[1]!;
  const response = records.find(r => r.kind === "response" && r.payload.requestId === request.id)!;
  const alternate = { ...options, storePath: join(dirname(options.storePath), "alternate.db") };
  translation = "修订前文";
  await runBook({ ...alternate, maxWindows: 1 });
  const store = new LosslessBookStore(alternate.storePath);
  const { workflow } = store.listTranslationRuns()[0]!.metadata as { workflow: { identityHash: string } };
  const { referenceNames, readOnlyContext } = f.prompts[1]!;
  const key = (refs: DirectName[], neighbors: string[], prev: string) => directHash([workflow.identityHash, request.windowId,
    request.payload.paragraphIds, [], refs, neighbors, prev, false, false]);
  try {
    assert.deepEqual(referenceNames, options.namingReferences); assert.ok(readOnlyContext.length);
    assert.equal(request.key, key(referenceNames, readOnlyContext, "原译"));
    // Each otherwise valid stored response differs from the next request in exactly one context field.
    for (const stale of [request.key, key(referenceNames, ["Other passage."], translation), key([], readOnlyContext, translation)]) {
      const id = "direct:" + stale + ":0";
      store.appendDirectRecord("continuity", { ...request, id, key: stale });
      store.appendDirectRecord("continuity", { ...response, id: id + ":response", key: stale, payload: { ...response.payload, requestId: id } });
    }
  } finally { store.close(); }
  assert.equal((await runBook(alternate)).outcome, "completed");
  assert.equal(f.prompts.length, 4); assert.equal(f.prompts.at(-1)!.previousTarget, translation);
  const resumed = LosslessBookStore.openReadOnly(alternate.storePath);
  try {
    assert.equal(resumed.directRecords("continuity").findLast(r => r.kind === "request")!.key, key(referenceNames, readOnlyContext, translation));
    assert.equal(resumed.activeTranslations("continuity").at(-1)!.text, translation);
  } finally { resumed.close(); }
});

for (const choice of ["repair", "keep", "invalid"] as const) test("protocol 8 soft structural retry: " + choice, async t => {
  const f = await continuityFixture(t, [["Chapter 1", 'Raven nodded. “Come back.”', 'Another paragraph.']]);
  f.respond(p => {
    const targeted = "structuralContext" in p;
    if (targeted) {
      assert.equal(p.paragraphs.length, 1);
      assert.match(JSON.stringify(p.structuralContext), /Another paragraph/);
      if (choice === "invalid") return { paragraphs: [] };
    }
    return { paragraphs: p.paragraphs.map(([id,s]) => [id, s.includes("Raven")
      ? (targeted && choice === "repair" ? "渡鸦点头。“回来。”" : "“回来。”") : "章节"]) };
  });
  assert.equal((await runBook(f.options)).outcome, "completed");
  const db = LosslessBookStore.openReadOnly(f.options.storePath);
  try {
    assert.equal((db.listTranslationRuns()[0]!.metadata as any).workflow.version, "direct-translation-8");
    const records = db.directRecords("continuity");
    assert.equal(records.filter(r => r.kind === "request").length, 2);
    assert.equal(records.filter(r => r.kind === "split").length, 0);
    assert.ok(db.activeTranslations("continuity").some(t => t.text.includes(choice === "repair" ? "渡鸦点头。“回来。”" : "“回来。”")));
  } finally { db.close(); }
});

test("overview polish on protocol 7 versions accepted text and migrates receipts exactly once", async t => {
  const { runOverviewPolish, scanOverviewPolish } = await import("../src/fullbook/overview-polish-runner.js");
  const f = await continuityFixture(t, [["Chapter 1", 'Raven nodded. “Come back, Cedar.”', 'She said, “Done.”']]);
  f.respond(p => ({ paragraphs: p.paragraphs.map(([id,s]) => [id, s.startsWith("Raven") ? "“回来，锡达。”" : s.startsWith("She") ? "她说：“好了’”" : "第一章 标题"]),
    names: [{ id: "new1", source: "Cedar", target: "锡达", kind: "person", scope: "book", evidence: { paragraphId: 1, quote: "Cedar" } }],
    nameUses: [["new1", 1]] }));
  assert.equal((await runBook({ ...f.options, directProtocolVersion: "direct-translation-7" })).outcome, "completed");
  const base = { runId: "continuity", storePath: f.options.storePath, manifestPath: f.options.manifestPath };
  const plan = await scanOverviewPolish(base);
  assert.equal(plan.candidates.length, 2);
  const faux = fauxProvider(); let calls = 0;
  faux.setResponses([() => { calls++; return fauxAssistantMessage(JSON.stringify({ translation: "渡鸦点头。“回来，锡达。”" })); },
    () => { calls++; return fauxAssistantMessage('{"action":"ACCEPT"}'); }]);
  const options = { ...base, mode: "auto" as const, output: join(dirname(base.storePath), "polish"),
    limits: { maxCalls: 2, maxTokens: 32000 }, runtime: { model: faux.getModel(), streamFn: faux.provider.streamSimple.bind(faux.provider) } };
  const report = await runOverviewPolish(options);
  assert.equal(report.state,"applied"); assert.equal(report.changes.length,2);
  assert.equal(report.budget.calls,2); assert.ok(report.budget.knownTokens > 0);
  assert.deepEqual(await runOverviewPolish(options), JSON.parse(JSON.stringify(report)));
  assert.equal(calls,2);
  const db = LosslessBookStore.openReadOnly(base.storePath);
  try {
    const w = db.directRecords(base.runId).filter(r => r.kind === "name_revision_commit").at(-1)!.payload.windows as { result: RevisionTranslation }[];
    const use = w[0]!.result.nameUses.find(u => u.target === "锡达")!;
    const text = w[0]!.result.paragraphs.find(([id]) => id === use.paragraphId)![1];
    assert.equal(text.slice(use.start,use.end),"锡达");
    assert.equal(text,"渡鸦点头。“回来，锡达。”");
    assert.ok(db.activeTranslations(base.runId).some(b => b.version > 1 && b.text.includes("第一章 标题")));
  } finally { db.close(); }
});

test("a crowded protocol 8 batch retains valid translations without a repair cascade", async t => {
  const f = await continuityFixture(t,[Array.from({length:4},(_,i) => 'A bird nodded. “Call '+i+'.”')]);
  f.respond(p => ({ paragraphs: p.paragraphs.map(([id])=>[id,"“叫吧。”"]) }));
  assert.equal((await runBook(f.options)).outcome,"completed");
  assert.equal(f.prompts.length,1);
});

test("early protocol 7 identities retain their prompt and naming evidence", async () => {
  const { DIRECT_EARLY_CONTINUITY_PROMPT, parseCompactTranslation } = await import("../src/fullbook/direct-compact.js");
  assert.equal(directHash(DIRECT_EARLY_CONTINUITY_PROMPT),"7bf1aaa16a756850dd949ced906b6a939900a5aa95122e3d67e77334ffbf00d7");
  const source = [{ id:"p0",blockId:"b",source:"Cedar returned." }];
  const text = JSON.stringify({ paragraphs:[[0,"锡达回来了。"]], names:[{ id:"new1",kind:"person",scope:"book",sense:"a traveller",
    source:"Cedar",target:"锡达",evidence:{paragraphId:0,quote:"Cedar"} }] });
  assert.equal(parseCompactTranslation(text,source,[],true,true,true).names[0]!.sense,"a traveller");
  assert.equal(parseCompactTranslation(text,source,[],true,true).names[0]!.sense,undefined);
});
