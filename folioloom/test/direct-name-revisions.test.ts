import assert from "node:assert/strict";
import test from "node:test";
import { directNamingStatus, parseRevisionTranslation, planNameRevisionWave, versionedName } from "../src/fullbook/direct-name-revisions.js";
import type { DirectName, DirectParagraph, DirectRecord } from "../src/fullbook/direct-translation.js";

const base = versionedName({ source: "Heron Isle", target: "赫伦岛", kind: "place", scope: "book", policy: "locked",
  evidence: { paragraphId: "seed", quote: "Heron Isle" } });
const source = (id: string): DirectParagraph => ({ id, blockId: id, source: "Heron Isle is named for the herons nesting there." });
function draft(windowId: string, target: string, change = false, revision = 1) {
  const p = source(windowId);
  return { windowId, source: [p], result: parseRevisionTranslation(JSON.stringify({ paragraphs: [[p.id, target + "在海中。"]], names: [],
    nameUses: [{ nameId: base.nameId, paragraphId: p.id, quote: "Heron Isle", target, occurrence: 0 }],
    nameChanges: change ? [{ nameId: base.nameId, expectedRevision: revision, target, reason: "The source explains the bird-derived name.",
      evidence: { paragraphId: p.id, quote: p.source } }] : [] }), [p], [base]) };
}

test("a wave applies one attested revision to parallel and earlier anchored text without model review", () => {
  const plan = planNameRevisionWave([base], [draft("a", "鹭岛", true), draft("b", "赫伦岛")], [draft("past", "赫伦岛")]);
  assert.equal(plan.names[0]!.target, "鹭岛");
  assert.equal(plan.names[0]!.revision, 2);
  assert.equal(plan.decisions[0]!.status, "accepted");
  assert.deepEqual(plan.windows.map(w => w.result.paragraphs[0]![1]), ["鹭岛在海中。", "鹭岛在海中。"]);
  assert.equal(plan.history[0]!.result.paragraphs[0]![1], "鹭岛在海中。");
  assert.equal(plan.patches.length, 2);
});

test("conflicting proposals never choose the last finishing writer", () => {
  const a = draft("a", "鹭岛", true), b = draft("b", "苍鹭岛", true);
  for (const drafts of [[a, b], [b, a]]) {
    const plan = planNameRevisionWave([base], drafts, []);
    assert.equal(plan.names[0]!.target, "赫伦岛");
    assert.ok(plan.decisions.every(d => d.status === "pending" && d.reason === "conflicting_proposals"));
    assert.ok(plan.windows.every(w => w.result.paragraphs[0]![1] === "赫伦岛在海中。"));
  }
});

test("stale and user-owned entries cannot be overwritten", () => {
  const stale = planNameRevisionWave([{ ...base, revision: 2 }], [draft("a", "鹭岛", true)], []);
  assert.equal(stale.decisions[0]!.reason, "stale_revision");
  const user = planNameRevisionWave([{ ...base, authority: "user" }], [draft("a", "鹭岛", true)], []);
  assert.equal(user.decisions[0]!.reason, "user_locked");
  assert.equal(user.names[0]!.target, "赫伦岛");
});

test("missing or forged location receipts remain pending instead of broad string replacement", () => {
  const past = draft("past", "赫伦岛"); past.result.nameUses = [];
  const plan = planNameRevisionWave([base], [draft("a", "鹭岛", true)], [past]);
  assert.equal(plan.history[0]!.result.paragraphs[0]![1], "赫伦岛在海中。");
  assert.ok(plan.pending.some(p => p.reason === "missing_receipt" && p.paragraphId === "past"));
  const p = source("x");
  const parsed = parseRevisionTranslation(JSON.stringify({ paragraphs: [["x", "赫伦岛和赫伦岛。"]], names: [],
    nameUses: [{ nameId: base.nameId, paragraphId: "x", quote: "Invented", target: "赫伦岛", occurrence: 0 }] }), [p], [base]);
  assert.equal(parsed.nameUses.length, 0);
  assert.ok(parsed.namingIssues.length > 0);
});

test("local receipts do not rewrite unrelated same-spelled text or EPUB markers", () => {
  const p = source("b");
  const peer = { windowId: "b", source: [p], result: parseRevisionTranslation(JSON.stringify({
    paragraphs: [["b", "赫伦岛在海中；赫伦岛是另一个作品标题。"]], names: [],
    nameUses: [{ nameId: base.nameId, paragraphId: "b", quote: "Heron Isle", target: "赫伦岛", occurrence: 0 }] }), [p], [base]) };
  const plan = planNameRevisionWave([base], [draft("a", "鹭岛", true), peer], []);
  assert.equal(plan.windows[1]!.result.paragraphs[0]![1], "鹭岛在海中；赫伦岛是另一个作品标题。");
});

test("referents keep homonymous names separate", () => {
  const village = versionedName({ ...base, nameId: undefined, sense: "village", target: "赫伦村" } as DirectName);
  assert.notEqual(village.nameId, base.nameId);
  const plan = planNameRevisionWave([base, village], [draft("a", "鹭岛", true)], []);
  assert.equal(plan.names.find(n => n.nameId === village.nameId)!.target, "赫伦村");
});

test("the response parser preserves explicitly distinct referents of the same source spelling", () => {
  const p = { id: "p", blockId: "b", source: "Heron is an island. Heron is also a village." };
  const result = parseRevisionTranslation(JSON.stringify({ paragraphs: [["p", "赫伦岛和赫伦村。"]],
    names: [{ id: "new1", source: "Heron", target: "赫伦岛", sense: "island", kind: "place", scope: "book", evidence: { paragraphId: "p", quote: "Heron is an island" } },
      { id: "new2", source: "Heron", target: "赫伦村", sense: "village", kind: "place", scope: "book", evidence: { paragraphId: "p", quote: "Heron is also a village" } }],
    nameUses: [{ nameId: "new1", paragraphId: "p", quote: "Heron is an island", target: "赫伦岛", occurrence: 0 },
      { nameId: "new2", paragraphId: "p", quote: "Heron is also a village", target: "赫伦村", occurrence: 0 }] }), [p], []);
  assert.equal(result.names.length, 2); assert.notEqual(result.names[0]!.nameId, result.names[1]!.nameId);
  assert.equal(result.nameUses.length, 2);
});

test("declaring a new entry cannot bypass a user-owned rendering", () => {
  const user = versionedName({ source: "Heron Isle", target: "苍鹭岛", authority: "user", policy: "locked" });
  const p = source("p");
  const result = parseRevisionTranslation(JSON.stringify({ paragraphs: [["p", "赫伦岛。"]],
    names: [{ id: "new1", source: "Heron Isle", target: "赫伦岛", kind: "place", scope: "book", evidence: { paragraphId: "p", quote: "Heron Isle" } }],
    nameUses: [{ nameId: "new1", paragraphId: "p", quote: "Heron Isle", target: "赫伦岛", occurrence: 0 }] }), [p], [user]);
  assert.equal(result.names.length, 0);
  const plan = planNameRevisionWave([user], [{ windowId: "w", source: [p], result }], []);
  assert.equal(plan.windows[0]!.result.paragraphs[0]![1], "苍鹭岛。");
  assert.ok(plan.pending.some(p => p.reason === "user_locked"));
});

test("a local rename preserves EPUB slot markers", () => {
  const p = { id: "epub", blockId: "epub", source: "⟦E0.0.0⟧Heron Isle⟦/E0.0.0⟧⟦E0.0.1⟧ is named for birds.⟦/E0.0.1⟧" };
  const translated = "⟦E0.0.0⟧赫伦岛⟦/E0.0.0⟧⟦E0.0.1⟧以鸟得名。⟦/E0.0.1⟧";
  const result = parseRevisionTranslation(JSON.stringify({ paragraphs: [[p.id, translated]], names: [], nameUses: [
    { nameId: base.nameId, paragraphId: p.id, quote: "Heron Isle", target: "赫伦岛", occurrence: 0 }] }), [p], [base]);
  const plan = planNameRevisionWave([base], [draft("a", "鹭岛", true), { windowId: "epub", source: [p], result }], []);
  assert.equal(plan.windows[1]!.result.paragraphs[0]![1], translated.replace("赫伦岛", "鹭岛"));
  assert.equal(plan.pending.length, 0);
});

test("title wrappers survive correction and partial-name receipts cannot broaden edits", () => {
  const p = source("b");
  const result = parseRevisionTranslation(JSON.stringify({ paragraphs: [["b", "《赫伦岛》在海中。"]], names: [],
    nameUses: [{ nameId: base.nameId, paragraphId: "b", quote: "Heron Isle", target: "《赫伦岛》", occurrence: 0 }] }), [p], [base]);
  const stable = planNameRevisionWave([base], [{ windowId: "b", source: [p], result }], []);
  assert.equal(stable.windows[0]!.result.paragraphs[0]![1], "《赫伦岛》在海中。");
  const changed = planNameRevisionWave([base], [draft("a", "鹭岛", true), { windowId: "b", source: [p], result }], []);
  assert.equal(changed.windows[1]!.result.paragraphs[0]![1], "《鹭岛》在海中。");
  const bad = parseRevisionTranslation(JSON.stringify({ paragraphs: [["b", "赫伦岛。"]], names: [],
    nameUses: [{ nameId: base.nameId, paragraphId: "b", quote: "Heron Isle", target: "赫", occurrence: 0 }] }), [p], [base]);
  assert.equal(bad.nameUses.length, 0);
});

function declaration(id: string, kind: DirectName["kind"], target: string, sense?: string) {
  const p = source(id);
  return { windowId: id, source: [p], result: parseRevisionTranslation(JSON.stringify({
    paragraphs: [[id, target + "。"]], names: [{ id: "new1", source: base.source, kind, target, sense,
      scope: kind === "term" ? "context" : "book", evidence: { paragraphId: id, quote: p.source } }],
    nameUses: [{ nameId: "new1", paragraphId: id, quote: p.source, target, occurrence: 0 }],
  }), [p], []) };
}

test("locked first translations share the base or first source-order ID across classifications", () => {
  const a = declaration("a", "organization", "苍鹭岛"), b = declaration("b", "place", "赫伦岛");
  for (const catalog of [[], [base]]) {
    const winner = catalog[0] ?? a.result.names[0]!;
    const plan = planNameRevisionWave(catalog, [a, b], []);
    assert.deepEqual(plan.names, [winner]);
    for (const w of plan.windows) {
      assert.deepEqual(w.result.names, [winner]);
      assert.equal(w.result.nameUses[0]?.nameId, winner.nameId);
      assert.equal(w.result.paragraphs[0]?.[1], winner.target + "。");
    }
    assert.deepEqual(plan.pending, []);
  }
});

test("distinct declared senses stay separate even with an intervening unspecified referent", () => {
  const drafts = [declaration("a", "place", "鹭岛", "island"), declaration("b", "organization", "白鹭"), declaration("c", "place", "鹭村", "village")];
  const plan = planNameRevisionWave([], drafts, []);
  assert.equal(plan.names.length, 3);
  assert.deepEqual(plan.patches, []);
  assert.equal(planNameRevisionWave(plan.names, [declaration("d", "work", "群鹭", "island")], []).names.length, 4);
});

test("a contextual rendering is kept with a scope warning in either declaration order", () => {
  const term = declaration("t", "term", "群鹭", "a local expression"), place = declaration("p", "place", "鹭岛");
  for (const drafts of [[term, place], [place, term]]) {
    const plan = planNameRevisionWave([], drafts, []);
    assert.deepEqual(plan.patches, []);
    assert.equal(plan.names.length, 2);
    assert.deepEqual(plan.pending, [{ windowId: "t", paragraphId: "t", nameId: term.result.names[0]!.nameId, reason: "conflicting_scope" }]);
  }
});

test("parallel preferred terms reuse the first equivalent rendering in the same block scope", () => {
  const a = declaration("a", "term", "起居室", "sitting room"), b = declaration("b", "term", "《起居室》", "living room");
  const variant = declaration("c", "term", "客厅", "reception hall");
  const scoped = declaration("d", "term", "起居室", "private living room");
  scoped.result.names[0]!.applicableBlockIds = ["d"];
  const plan = planNameRevisionWave([], [a, b, variant, scoped], []);
  assert.deepEqual(plan.names, [a.result.names[0], variant.result.names[0], scoped.result.names[0]]);
  assert.deepEqual(plan.windows[1]!.result.names, a.result.names);
  assert.equal(plan.windows[1]!.result.nameUses[0]?.nameId, a.result.names[0]!.nameId);
  assert.deepEqual(plan.windows[1]!.result.paragraphs, b.result.paragraphs);
  assert.deepEqual(plan.patches, []);
  assert.equal(planNameRevisionWave([], [a, b], [], false).names.length, 2);
});

test("unreceipted losing renderings in the wave stay visible, including undeclared occurrences", () => {
  const a = declaration("a", "place", "赫伦岛"), b = declaration("b", "organization", "苍鹭岛");
  const c = declaration("c", "place", "苍鹭岛"); c.result.names = []; c.result.nameUses = [];
  b.result.paragraphs[0]![1] += "苍鹭岛。";
  const plan = planNameRevisionWave([], [a, b, c], []);
  assert.deepEqual(plan.windows.map(w => w.result.paragraphs[0]![1]), ["赫伦岛。", "赫伦岛。苍鹭岛。", "苍鹭岛。"]);
  assert.deepEqual(plan.pending, ["b", "c"].map(id => ({ windowId: id, paragraphId: id, nameId: a.result.names[0]!.nameId, reason: "missing_receipt" })));
});

test("naming status counts committed term variants in source order across drafts, receipts and catalog evidence", () => {
  const term = (source: string, target: string, paragraphId: string, sense = "ritual") => versionedName({
    source, target, sense, kind: "term", policy: "preferred", scope: "context", evidence: { paragraphId, quote: source },
  });
  const seal = term("Seal", "印", "a"), ash = term("Ash", "灰", "a"), bell = term("Bell", "钟", "a");
  const quiet = term("Quiet", "静", "a"), pale = term("Ash", "梣", "b", "tree");
  const window = (id: string, names: DirectName[], nameUses: unknown[] = []) => ({ windowId: id, source: [source(id)], result: { names, nameUses } });
  const a = window("a", [bell, quiet, seal, ash]), b = window("b", [seal, { ...quiet, target: "《静》" }]);
  const c = window("c", [], [{ nameId: seal.nameId, target: "玺", paragraphId: "c" }]);
  const record = (kind: DirectRecord["kind"], key: string, windowId: string, payload: DirectRecord["payload"]): DirectRecord =>
    ({ id: key, kind, key, windowId, payload, at: 1 });
  const draft = (waveKey: string, names: DirectName[]) => record("name_revision_draft", waveKey + "-b", "b", { waveKey, result: { names } });
  const commit = (key: string, windows: typeof a[]) => record("name_revision_commit", key + "-commit", "a",
    { planKey: key, windows, decisions: [], patches: [], pending: [] });
  const records = [draft("first", [term("Seal", "印契", "b"), term("Bell", "铃", "b"), { ...seal, kind: "place", policy: "locked", target: "印城" }]),
    record("name_revision_plan", "plan", "a", { waveKey: "first" }), commit("plan", [a, b]), commit("later", [a, c]),
    draft("unpublished", [term("Seal", "未发布", "b")])];
  const status = directNamingStatus({ directRecords: () => records, directNames: () => [seal, ash, bell, quiet, pale], listTranslationRuns: () => [] }, "book");
  assert.deepEqual(status.driftingTerms, [
    { source: "Seal", targets: ["印", "印契", "玺"], senses: ["ritual"], windowIds: ["a", "b", "c"] },
    { source: "Ash", targets: ["灰", "梣"], senses: ["ritual", "tree"], windowIds: ["a", "b"] },
    { source: "Bell", targets: ["钟", "铃"], senses: ["ritual"], windowIds: ["a", "b"] },
  ]);
});
