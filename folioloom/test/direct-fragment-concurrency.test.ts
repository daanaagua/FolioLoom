import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider, type Context } from "@earendil-works/pi-ai";
import { runBook } from "../src/fullbook/book-runner.js";
import { BookContext } from "../src/fullbook/book-context.js";
import { type DirectName, directHash, directNameCandidates, DIRECT_SYSTEM_PROMPT, DIRECT_MEMORY_SYSTEM_PROMPT, DIRECT_TYPED_SYSTEM_PROMPT } from "../src/fullbook/direct-translation.js";
import type { RevisionTranslation } from "../src/fullbook/direct-name-revisions.js";
import { planBookWindows } from "../src/fullbook/window-planner.js";
import { createKnowledgeSnapshot } from "../src/knowledge/snapshot.js";
import { importSource } from "../src/source/source-importer.js";
import { LosslessBookStore } from "../src/storage/lossless-book-store.js";

type Prompt = { paragraphs: [string | number, string][]; sharedNames: { source: string; target: string; nameId: string }[]; namingCandidates?: { id: string; source: string }[] };
function promptOf(context: Context): Prompt {
  const message = context.messages.findLast(item => item.role === "user")!;
  return JSON.parse(typeof message.content === "string" ? message.content : message.content.filter(item => item.type === "text").map(item => item.text).join(""));
}
function translation(prompt: Prompt) {
  return fauxAssistantMessage(JSON.stringify({ paragraphs: prompt.paragraphs.map(([id, source]) => [id, "米拉" + source.match(/\d+/u)![0]]) }));
}
async function fixture(t: TestContext, count: number, paragraph = (i: number) => "Mira waited at gate " + i + ".") {
  const root = mkdtempSync(join(tmpdir(), "folio-fragments-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source.txt");
  writeFileSync(source, Array.from({ length: count }, (_, index) => paragraph(index)).join("\n\n"));
  const { manifestPath } = await importSource({ sourcePath: source, projectDirectory: join(root, "project"), sourceLanguage: "en" });
  const faux = fauxProvider();
  const options = { workflow: "direct" as const, manifestPath, storePath: join(root, "parallel.db"),
    runMeta: { runId: "fixture", protocolVersion: "test" }, model: faux.getModel(), streamFn: faux.provider.streamSimple.bind(faux.provider),
    windowOptions: { maxBlocks: 256, maxSourceTokens: 20000, targetSourceTokens: 20000 }, maxConcurrency: 4 };
  return { root, faux, options };
}
function receipts(path: string) {
  const store = LosslessBookStore.openReadOnly(path);
  try { return { records: store.directRecords("fixture"), translations: store.activeTranslations("fixture") }; }
  finally { store.close(); }
}

test("fixed-delay fragments keep request identities, durable estimates and source order at concurrency one and four", async t => {
  const { root, faux, options } = await fixture(t, 144);
  const run = async (concurrency: number) => {
    let active = 0, peak = 0, calls = 0;
    const predicted: number[] = [];
    faux.setResponses(Array.from({ length: 4 }, () => async (context: Context) => {
      const prompt = promptOf(context);
      predicted.push(Math.ceil((JSON.stringify(prompt).length + context.systemPrompt!.length) * 1.5) + options.model.maxTokens);
      calls++; peak = Math.max(peak, ++active);
      try { await delay(100); return translation(prompt); } finally { active--; }
    }));
    const storePath = join(root, String(concurrency) + ".db");
    const start = performance.now();
    const result = await runBook({ ...options, storePath, maxConcurrency: concurrency, maxInFlightTokens: 64000, schedulerMode: "active" });
    t.diagnostic(JSON.stringify({ paragraphs: 144, delayMs: 100, concurrency, calls, peak, elapsedMs: Math.round(performance.now() - start) }));
    assert.equal(result.status.completedWindows, 1);
    assert.equal(calls, 4); assert.equal(peak, concurrency);
    const { records, translations } = receipts(storePath);
    const requests = records.filter(record => record.kind === "request");
    assert.deepEqual(requests.map(record => record.payload.predictedTokens).sort(), predicted.sort());
    return { keys: requests.map(record => record.key).sort(), translations: translations.map(row => row.text),
      budget: records.find(record => record.kind === "generation_budget")!.payload };
  };
  assert.deepEqual(await run(1), await run(4));
});

for (const omitLast of [false, true]) test(omitLast ? "recursive splits flag an unreceipted sibling rendering"
  : "recursive structure splits allow reverse completion but settle names and translations in source order", async t => {
  const { faux, options } = await fixture(t, 8);
  const completions: number[] = [];
  const releaseLeft = Promise.withResolvers<void>();
  faux.setResponses(Array.from({ length: 7 }, () => async (context: Context) => {
    const prompt = promptOf(context);
    if (prompt.paragraphs.length > 2) return fauxAssistantMessage("{");
    const [id, source] = prompt.paragraphs[0]!;
    const index = Number(source.match(/\d+/u)![0]);
    if (!index) await releaseLeft.promise;
    if (index === 6) releaseLeft.resolve();
    completions.push(index);
    const target = index === 0 ? "米拉" : "蜜拉";
    return fauxAssistantMessage(JSON.stringify({ paragraphs: prompt.paragraphs.map(([id, text]) => [id, target + text.match(/\d+/u)![0]]),
      names: [{ id: "new1", source: "Mira", target, kind: "person", scope: "book", evidence: { paragraphId: id, quote: "Mira" } }],
      nameUses: prompt.paragraphs.filter(([, text]) => !omitLast || !text.endsWith("7.")).map(([paragraphId]) => ({ nameId: "new1", paragraphId, target, quote: "Mira", occurrence: 0 })) }));
  }));
  assert.equal((await runBook({ ...options, directProtocolVersion: "direct-translation-4", hardDeadlineMs: 5000 })).outcome, "completed");
  assert.equal(faux.state.callCount, 7);
  assert.ok(completions.indexOf(0) > completions.indexOf(6));
  const { records, translations } = receipts(options.storePath);
  assert.deepEqual(translations.flatMap(row => row.text.split("\n\n")), Array.from({ length: 8 }, (_, i) => (omitLast && i === 7 ? "蜜拉" : "米拉") + i));
  const draft = records.find(r => r.kind === "name_revision_draft")!;
  const { names, paragraphs, namingIssues } = draft.payload.result as RevisionTranslation;
  const missing = { nameId: names[0]!.nameId, paragraphId: paragraphs[7]![0], reason: "missing_receipt" };
  assert.deepEqual(namingIssues, omitLast ? [missing] : []);
  assert.deepEqual(records.find(r => r.kind === "name_revision_commit")!.payload.pending, omitLast ? [{ ...missing, windowId: draft.windowId }] : []);
});

test("continuity merges parallel descriptions and repairs anchored variant spellings", async t => {
  const { faux, options } = await fixture(t, 40);
  faux.setResponses(Array.from({ length: 2 }, () => (context: Context) => {
    const rows = promptOf(context).paragraphs;
    const first = rows[0]![1].endsWith("gate 0."), target = first ? "米拉" : "蜜拉";
    return fauxAssistantMessage(JSON.stringify({
      paragraphs: rows.map(([id]) => [id, target + "守着大门。"]),
      names: [
        { id: "new1", source: "Mira", kind: "person", scope: "book", target, sense: first ? "a guard" : "the watchwoman",
          evidence: { paragraphId: 0, quote: "Mira" } },
        { id: "new2", source: "gate", kind: "term", scope: "context", target: "大门", sense: first ? "entrance" : "the main gate",
          evidence: { paragraphId: 0, quote: "gate" } },
      ],
      nameUses: rows.flatMap(([id]) => [["new1", id], ["new2", id]]),
    }));
  }));
  assert.equal((await runBook(options)).outcome, "completed");
  assert.equal(faux.state.callCount, 2);
  const { records, translations } = receipts(options.storePath);
  const commit = records.find(r => r.kind === "name_revision_commit")!.payload;
  const names = commit.names as DirectName[];
  assert.deepEqual(names.map(n => [n.source, n.sense, n.target]), [["Mira", undefined, "米拉"], ["gate", "entrance", "大门"]]);
  const [window] = commit.windows as Array<{ result: RevisionTranslation }>;
  assert.ok(window!.result.nameUses.every(u => names.some(n => n.nameId === u.nameId)));
  assert.deepEqual(translations.flatMap(t => t.text.split("\n\n")), Array(40).fill("米拉守着大门。"));
  assert.deepEqual(commit.pending, []);
});

for (const [version, system] of [["direct-translation-1", DIRECT_SYSTEM_PROMPT], ["direct-translation-2", DIRECT_MEMORY_SYSTEM_PROMPT],
  ["direct-translation-3", DIRECT_TYPED_SYSTEM_PROMPT]] as const) {
  test(version + " dispatches the right child only after inheriting the seed name", async t => {
    const { faux, options } = await fixture(t, 4);
    const context = BookContext.openLossless({ manifestPath: options.manifestPath });
    const store = new LosslessBookStore(options.storePath);
    try {
      const source = context.sourceLedger.sourceVersion;
      const model = options.model;
      const identity = { version, promptHash: directHash(system), source, plan: planBookWindows(context.losslessBlocks, { ...options.windowOptions, protocolVersion: "test" }),
        candidates: directNameCandidates(context.losslessBlocks, context.languageProfile), names: [], style: null,
        model: { id: model.id, provider: model.provider, api: model.api, baseUrl: model.baseUrl, contextWindow: model.contextWindow, maxTokens: model.maxTokens, effort: null, thinkingLevel: "high" }, taskContext: null };
      const initial = createKnowledgeSnapshot("fixture", []);
      store.registerSource(context.certifiedSource!);
      store.replaceDerivedPlan(source, { blocks: context.losslessBlocks, annotations: context.annotations });
      store.createTranslationRun({ ...options.runMeta, sourceVersion: source, modelId: model.id, initialSnapshotId: initial.id, initialSnapshot: initial,
        metadata: { workflow: { name: "direct", version, identityHash: directHash(identity) } } });
    } finally { store.close(); context.close(); }
    let leftFinished = false;
    faux.setResponses([fauxAssistantMessage("{"), async (context: Context) => {
      const prompt = promptOf(context);
      const names = version.endsWith("3") ? [{ source: "Mira", target: "米拉", kind: "person", scope: "book", evidence: { paragraphId: prompt.paragraphs[0]![0], quote: "Mira" } }]
        : [[prompt.namingCandidates!.find(candidate => candidate.source === "Mira")!.id, "米拉"]];
      await delay(20); leftFinished = true;
      return fauxAssistantMessage(JSON.stringify({ paragraphs: prompt.paragraphs.map(([id]) => [id, "米拉"]), names }));
    }, (context: Context) => {
      const prompt = promptOf(context);
      assert.ok(leftFinished); assert.equal(prompt.namingCandidates, undefined); assert.equal(prompt.sharedNames[0]?.target, "米拉");
      return translation(prompt);
    }]);
    assert.equal((await runBook(options)).outcome, "completed");
    assert.equal(faux.state.callCount, 3);
  });
}

for (const version of ["direct-translation-4", "direct-translation-5", "direct-translation-6"] as const) {
  test(version + " replays inherited child identities from a pre-existing split", async t => {
    const { faux, options } = await fixture(t, 2);
    const run = { ...options, directProtocolVersion: version };
    await runBook({ ...run, maxWindows: 0 });
    const store = new LosslessBookStore(run.storePath);
    try {
      const identity = (store.listTranslationRuns()[0]!.metadata as { workflow: { identityHash: string } }).workflow.identityHash;
      const windowId = store.allWindows("fixture")[0]!.windowId;
      const waveKey = directHash([identity, "name_wave", [windowId]]);
      const contextKey = directHash([waveKey, windowId, "name_context"]);
      store.appendDirectRecord("fixture", { id: "name_wave:" + waveKey, kind: "name_wave", windowId, key: waveKey, at: 1, payload: { windowIds: [windowId], names: [] } });
      store.appendDirectRecord("fixture", { id: "name_context:" + contextKey, kind: "name_context", windowId, key: contextKey, at: 2, payload: { names: [] } });
    } finally { store.close(); }
    faux.setResponses([fauxAssistantMessage("{"), (context: Context) => {
      const [id] = promptOf(context).paragraphs[0]!;
      return fauxAssistantMessage(JSON.stringify({ paragraphs: [[id, "米拉0"]], names: [{ id: "new1", source: "Mira", target: "米拉", kind: "person", scope: "book", evidence: { paragraphId: id, quote: "Mira" } }] }));
    }, (context: Context) => {
      const prompt = promptOf(context);
      assert.equal(prompt.sharedNames[0]?.target, "米拉");
      return translation(prompt);
    }]);
    const append = LosslessBookStore.prototype.appendDirectRecord;
    const fault = t.mock.method(LosslessBookStore.prototype, "appendDirectRecord", function(this: LosslessBookStore, ...args: Parameters<typeof append>) {
      if (args[1].kind === "name_revision_draft") throw new Error("draft fault");
      return append.apply(this, args);
    });
    await assert.rejects(runBook(run), /draft fault/u);
    fault.mock.restore();
    const before = receipts(run.storePath).records.filter(r => r.kind === "request").map(r => r.key);
    assert.equal((await runBook(options)).outcome, "completed");
    assert.deepEqual(receipts(run.storePath).records.filter(r => r.kind === "request").map(r => r.key), before);
    assert.equal(faux.state.callCount, 3);
  });
}

test("continuity dispatches effort-sized fragments under the 8500 visible-token ceiling", async t => {
  const { root, options, faux } = await fixture(t, 16, i => String(i).padStart(4, "0") + "a".repeat(996));
  for (const [effort, maxTokens, expected, capacity] of [
    ["low", 10000, [7, 7, 2], 27000], ["medium", 10000, [5, 5, 5, 1], 26000],
    ["high", 10000, [3, 3, 3, 3, 3, 1], 26000], ["low", 37200, [13, 3], 44000],
  ] as const) {
    const model = { ...options.model, maxTokens }, primary = { model, streamFn: options.streamFn, effort };
    const sizes: number[] = [];
    faux.setResponses(expected.map(() => (ctx: Context) => {
      const prompt = promptOf(ctx); sizes.push(prompt.paragraphs.length); return translation(prompt);
    }));
    const result = await runBook({ ...options, model, runtimeSet: { mode: "quality", primary, escalation: primary },
      storePath: join(root, effort + maxTokens + ".db"), maxConcurrency: 1, maxInFlightTokens: capacity });
    assert.equal(result.outcome, "completed"); assert.deepEqual(sizes, expected);
  }
});

for (const version of ["direct-translation-5", "direct-translation-6"] as const) {
  test(version + " reserves compact capacity separately from full predictions and returns temporary failure credits", async t => {
    const { faux, options } = await fixture(t, 72);
    let active = 0, peak = 0;
    faux.setResponses(Array.from({ length: 3 }, () => async (context: Context) => {
      peak = Math.max(peak, ++active);
      try { await delay(15); return translation(promptOf(context)); } finally { active--; }
    }));
    assert.equal((await runBook({ ...options, directProtocolVersion: version, maxAttempts: 1, maxInFlightTokens: options.model.maxTokens - 1 })).outcome, "completed");
    assert.equal(peak, 1);
    const requests = receipts(options.storePath).records.filter(record => record.kind === "request");
    assert.equal(requests.length, version.endsWith("5") ? 3 : 2);
    assert.ok(requests.every(record => Number(record.payload.predictedTokens) > options.model.maxTokens));
  });
}

async function seedWindowBudget(options: Awaited<ReturnType<typeof fixture>>["options"], tokenLimit: number, maxCalls: number) {
  await runBook({ ...options, maxWindows: 0 });
  const store = new LosslessBookStore(options.storePath);
  try {
    const windowId = store.allWindows("fixture")[0]!.windowId;
    const key = (store.listTranslationRuns()[0]!.metadata as { workflow: { identityHash: string } }).workflow.identityHash;
    store.appendDirectRecord("fixture", { id: "generation-budget:" + windowId, kind: "generation_budget", windowId, key, at: 1,
      payload: { maxCalls, failureLimit: 8, tokenLimit } });
  } finally { store.close(); }
}

test("durable predictions hold window tokens until settlement without rejecting a temporarily full window", async t => {
  const { faux, options } = await fixture(t, 108);
  await seedWindowBudget(options, 36000, 8);
  let active = 0, peak = 0;
  faux.setResponses(Array.from({ length: 3 }, () => async (context: Context) => {
    peak = Math.max(peak, ++active);
    try { await delay(15); return translation(promptOf(context)); } finally { active--; }
  }));
  assert.equal((await runBook(options)).outcome, "completed");
  assert.equal(faux.state.callCount, 3); assert.equal(peak, 1);
});

test("a refused sibling waits for the dispatched fragment; the persisted call guard admits no extra request on resume", async t => {
  const { faux, options } = await fixture(t, 108);
  await seedWindowBudget(options, 200000, 1);
  let finished = false;
  faux.setResponses([async (context: Context) => { await delay(40); finished = true; return translation(promptOf(context)); }]);
  await assert.rejects(runBook(options), /total call guard/u);
  assert.equal(finished, true);
  await assert.rejects(runBook(options), /total call guard/u);
  assert.equal(faux.state.callCount, 1);
  assert.equal(receipts(options.storePath).records.filter(record => record.kind === "fragment_result").length, 1);
});

for (const accepted of [true, false]) test("a later fragment survives cancellation and serial restart with acceptance=" + accepted, async t => {
  const { faux, options } = await fixture(t, 72);
  const controller = new AbortController();
  const abort = Promise.withResolvers<void>();
  const append = LosslessBookStore.prototype.appendDirectRecord;
  const hook = t.mock.method(LosslessBookStore.prototype, "appendDirectRecord", function(this: LosslessBookStore, ...args: Parameters<typeof append>) {
    if (args[1].kind === "fragment_result") {
      controller.abort(new Error("cancel fixture")); abort.resolve();
      if (!accepted) throw controller.signal.reason;
    }
    return append.apply(this, args);
  });
  faux.setResponses([async () => { await abort.promise; return fauxAssistantMessage("aborted", { stopReason: "aborted" }); },
    (context: Context) => translation(promptOf(context))]);
  await assert.rejects(runBook({ ...options, maxAttempts: 2, signal: controller.signal, hardDeadlineMs: 5000 }), /cancel fixture/u);
  hook.mock.restore();
  assert.equal(receipts(options.storePath).records.filter(record => record.kind === "fragment_result").length, Number(accepted));
  faux.setResponses([(context: Context) => {
    const prompt = promptOf(context); assert.match(prompt.paragraphs[0]![1], /gate 0\./u); return translation(prompt);
  }]);
  assert.equal((await runBook({ ...options, maxConcurrency: 1 })).outcome, "completed");
  assert.equal(faux.state.callCount, 3);
});

for (const defect of ["missing row", "damaged EPUB slot"]) {
  test("a 36-paragraph batch repairs only its " + defect + " and replays both responses after a crash", async t => {
    const lines = Array.from({ length: 36 }, (_, i) => i === 17 ? "⟦E0.0.0⟧Yara waited at gate 17.⟦/E0.0.0⟧" : "Mira waited at gate " + i + ".");
    const render = (s: string) => s.replace("Mira waited at gate ", "米拉").replace("Yara waited at gate ", "雅拉");
    const { faux, options } = await fixture(t, 36, i => lines[i]!);
    const name = (id: string, source: string, target: string, paragraphId: number) =>
      ({ id, source, target, kind: "person", scope: "book", evidence: { paragraphId, quote: source } });
    faux.setResponses([(context: Context) => {
      const rows = promptOf(context).paragraphs.map(([id, s]) => [id, render(s)]);
      assert.equal(rows.length, 36);
      if (defect === "missing row") rows.splice(17, 1); else rows[17]![1] = "雅拉17.";
      return fauxAssistantMessage(JSON.stringify({ paragraphs: rows, names: [name("new1", "Mira", "米拉", 0), name("new2", "Yara", "旧译", 17)],
        nameUses: [["new1", 0], ["new2", 17], ["unknown", 1]], nameChanges: [{ nameId: "n9", evidence: { paragraphId: 0 } }] }));
    }, (context: Context) => {
      assert.deepEqual(promptOf(context).paragraphs, [[0, lines[17]]]);
      return fauxAssistantMessage(JSON.stringify({ paragraphs: [[0, render(lines[17]!)]], names: [name("new1", "Yara", "雅拉", 0)], nameUses: [["new1", 0]] }));
    }]);
    const append = LosslessBookStore.prototype.appendDirectRecord;
    const crash = t.mock.method(LosslessBookStore.prototype, "appendDirectRecord", function(this: LosslessBookStore, ...args: Parameters<typeof append>) {
      if (args[1].kind === "fragment_result") throw new Error("crash before repair acceptance");
      return append.apply(this, args);
    });
    await assert.rejects(runBook(options), /crash before repair acceptance/u);
    assert.equal(faux.state.callCount, 2); crash.mock.restore();
    assert.equal((await runBook(options)).outcome, "completed"); assert.equal(faux.state.callCount, 2);
    const { records, translations } = receipts(options.storePath);
    const [batch, fix] = records.filter(r => r.kind === "request");
    const ids = batch!.payload.paragraphIds as string[];
    assert.deepEqual(fix!.payload.paragraphIds, [ids[17]]); assert.notEqual(fix!.key, batch!.key);
    assert.deepEqual(records.filter(r => r.kind === "fragment_result").map(r => r.payload.requestId), [fix!.id]);
    assert.ok(!records.some(r => r.kind === "split" || r.kind === "retry"));
    assert.deepEqual(translations.flatMap(row => row.text.split("\n\n")), lines.map(render));
    const draft = records.find(r => r.kind === "name_revision_draft")!.payload.result as RevisionTranslation;
    assert.deepEqual(draft.names.map(n => n.target), ["米拉", "雅拉"]);
    assert.deepEqual(draft.nameUses.map(u => [u.nameId, u.paragraphId]), draft.names.map((n, i) => [n.nameId, ids[i ? 17 : 0]]));
    assert.deepEqual(draft.nameChanges, []);
    assert.deepEqual(draft.namingIssues.map(i => i.reason), ["invalid_receipt", "invalid_proposal"]);
  });
}

for (const defect of ["out of order", "cross-fragment new1", "invalid repair", "provider error", "overlapping receipts"]) {
  test("targeted recovery falls back to the original split for " + defect, async t => {
    const { faux, options } = await fixture(t, 8);
    const calls: number[] = [];
    faux.setResponses(Array.from({ length: 4 }, () => (context: Context) => {
      const prompt = promptOf(context), size = prompt.paragraphs.length; calls.push(size);
      if (size === 4) return translation(prompt);
      const rows = prompt.paragraphs.map(([id, s]) => [id, "米拉" + s.match(/\d+/u)![0]]);
      if (size === 1 && defect === "provider error") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider busy" });
      if (size === 1 && defect === "invalid repair") return fauxAssistantMessage(JSON.stringify({ paragraphs: [] }));
      if (size === 8) rows.splice(2, 1);
      if (defect === "out of order") rows.reverse();
      const names = [{ id: "new1", source: "Mira", target: "米拉", kind: "person", scope: "book",
        evidence: { paragraphId: defect === "cross-fragment new1" ? 2 : 0, quote: "Mira" } }];
      const nameUses: [string, number][] = [["new1", 0]];
      if (size === 1 && defect === "overlapping receipts") {
        names.push({ ...names[0]!, id: "new2", source: "gate", evidence: { paragraphId: 0, quote: "gate" } }); nameUses.push(["new2", 0]);
      }
      return fauxAssistantMessage(JSON.stringify({ paragraphs: rows, names, nameUses }));
    }));
    assert.equal((await runBook(options)).outcome, "completed");
    const attempted = !["out of order", "cross-fragment new1"].includes(defect);
    assert.deepEqual(calls, attempted ? [8, 1, 4, 4] : [8, 4, 4]);
    const { records, translations } = receipts(options.storePath);
    assert.equal(records.filter(r => r.kind === "split").length, 1);
    assert.ok(!records.some(r => r.kind === "retry"));
    assert.deepEqual(translations.flatMap(row => row.text.split("\n\n")), Array.from({ length: 8 }, (_, i) => "米拉" + i));
    assert.deepEqual(records.find(r => r.kind === "name_revision_commit")!.payload.names, []);
  });
}

test("resume honors every cut in a saved fragment plan, even before any child checkpoint", async t => {
  const { faux, options } = await fixture(t, 60);
  const append = LosslessBookStore.prototype.appendDirectRecord;
  const crash = t.mock.method(LosslessBookStore.prototype, "appendDirectRecord", function(this: LosslessBookStore, runId: string, record: Parameters<typeof append>[1]) {
    if (record.kind !== "fragment_plan") return append.call(this, runId, record);
    const ids = record.payload.paragraphIds as string[];
    append.call(this, runId, { ...record, payload: { ...record.payload, fragments: [ids.slice(0, 5), ids.slice(5, 45), ids.slice(45)] } });
    throw new Error("crash after saving historical cuts");
  });
  await assert.rejects(runBook(options), /crash after saving historical cuts/u);
  assert.equal(faux.state.callCount, 0); crash.mock.restore();
  faux.setResponses(Array.from({ length: 3 }, () => (context: Context) => translation(promptOf(context))));
  assert.equal((await runBook(options)).outcome, "completed");
  const { records } = receipts(options.storePath);
  const plans = records.filter(r => r.kind === "fragment_plan"), requests = records.filter(r => r.kind === "request");
  assert.equal(plans.length, 1); assert.equal(requests.length, 3);
  assert.deepEqual(new Set(requests.map(r => JSON.stringify(r.payload.paragraphIds))),
    new Set((plans[0]!.payload.fragments as string[][]).map(ids => JSON.stringify(ids))));
});
