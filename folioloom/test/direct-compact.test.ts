import assert from "node:assert/strict";
import test from "node:test";
import { buildCompactPrompt, expandCompactResponse, parseCompactTranslation, planDirectFragments, directReserveFactor, fragmentOutputReservation, directGenerationUsage, normalizeNamingReferences, recalledReferences } from "../src/fullbook/direct-compact.js";
import { checkRepairedReceipts, parseRevisionTranslation, planNameRevisionWave, versionedName } from "../src/fullbook/direct-name-revisions.js";
import { diagnoseDirectRepair, type DirectName, type DirectRecord } from "../src/fullbook/direct-translation.js";

const name = versionedName({ source: "Heron Isle", target: "赫伦岛", kind: "place", scope: "book", policy: "locked" });
const paragraph = { id: "p0", blockId: "b", source: "Heron Isle lies offshore." };
test("compact context filters references and gives shared names short request-local identifiers", () => {
  const p = JSON.parse(buildCompactPrompt([paragraph], [name], [], {}, [
    { source: "Heron Isle", target: "旧称" }, { source: "Elsewhere", target: "远地" },
    { source: "offshore", target: "近海" },
  ]));
  assert.equal(p.sharedNames[0].nameId, "n0");
  assert.deepEqual(p.referenceNames, [{ source: "offshore", target: "近海" }]);
  assert.ok(!JSON.stringify(p).includes(name.nameId));
});
test("compact receipts derive unique coordinates and require disambiguation for repeated targets", () => {
  const raw = (text: string, use: unknown) => JSON.stringify({ paragraphs: [["p0", text]], names: [], nameUses: [use] });
  const one = parseCompactTranslation(raw("赫伦岛在海上。", ["n0", "p0"]), [paragraph], [name]);
  assert.equal(one.nameUses[0]?.start, 0); assert.equal(one.nameUses[0]?.nameId, name.nameId);
  assert.equal(parseCompactTranslation(raw("赫伦岛旁有赫伦岛。", ["n0", "p0"]), [paragraph], [name]).nameUses.length, 0);
  const two = parseCompactTranslation(raw("赫伦岛旁有赫伦岛。", ["n0", "p0", null, 1]), [paragraph], [name]);
  assert.equal(two.nameUses[0]?.start, 5);
  const wrong = { ...paragraph, source: "No island appears here." };
  assert.equal(parseCompactTranslation(raw("赫伦岛在海上。", ["n0", "p0"]), [wrong], [name]).nameUses.length, 0);
});
test("compact changes retain source evidence and do not infer homonymous referents", () => {
  const other = versionedName({ ...name, nameId: undefined, sense: "village" });
  const raw = JSON.stringify({ paragraphs: [["p0", "赫伦岛在海上。"]], nameUses: [["n0", "p0"]] });
  assert.equal(parseCompactTranslation(raw, [paragraph], [name, other]).nameUses.length, 0);
});
test("output planning handles dense paragraph lists and preserves exact source order", () => {
  const paragraphs = Array.from({ length: 85 }, (_, i) => ({ ...paragraph, id: `p${i}` }));
  const fragments = planDirectFragments(paragraphs, [name], 37200);
  assert.ok(fragments.length >= 4);
  assert.ok(fragments.every(p => p.length <= 24));
  assert.deepEqual(fragments.flat(), paragraphs);
  const long = [{ ...paragraph, source: "Heron Isle ".repeat(500) }, { ...paragraph, id: "p1", source: "Heron Isle ".repeat(500) }];
  assert.equal(planDirectFragments(long, [name], 37200).length, 2);
});
test("successful fragments do not spend failure credits and missing usage is conservatively charged", () => {
  const records: DirectRecord[] = [];
  for (let i = 0; i < 8; i++) {
    const id = `r${i}`;
    records.push({ id, key: id, windowId: "w", at: i, kind: "request", payload: { predictedTokens: 100 } });
    records.push({ id: id + ":response", key: id, windowId: "w", at: i, kind: "response", payload: { requestId: id, totalTokens: 20, usageComplete: true } });
    if (i >= 4) records.push({ id: id + ":accepted", key: id, windowId: "w", at: i, kind: "fragment_result", payload: { requestId: id, accepted: true } });
  }
  assert.deepEqual(directGenerationUsage(records, "w"), { requests: 8, successes: 4, failures: 4, chargedTokens: 160 });
  assert.equal(directGenerationUsage(records, "w", id => id === "r0").chargedTokens, 240);
  records.push({ id: "lost", key: "lost", windowId: "w", at: 9, kind: "request", payload: { predictedTokens: 100 } });
  assert.equal(directGenerationUsage(records, "w").chargedTokens, 260);
  records.push({ id: "lost:response", key: "lost", windowId: "w", at: 9, kind: "response", payload: { requestId: "lost", totalTokens: 2, usageComplete: false } });
  assert.equal(directGenerationUsage(records, "w").chargedTokens, 260);
});
test("reference imports exclude foreign evidence and reject invalid scope combinations", () => {
  assert.deepEqual(normalizeNamingReferences([{ ...name, evidence: { paragraphId: "foreign", quote: "Heron Isle" } }]),
    [{ source: name.source, target: name.target, kind: "place", scope: "book", policy: "locked" }]);
  assert.throws(() => normalizeNamingReferences([{ source: "lens", target: "镜片", kind: "term", scope: "book" }]), /reference/u);
});

test("ordinal protocol uses local integers throughout while storage keeps original paragraph IDs", () => {
  const paragraph2 = {...paragraph, id: "p183_7"};
  const group = [paragraph, paragraph2];
  const prompt = JSON.parse(buildCompactPrompt(group, [name], [], {}, [], true));
  assert.deepEqual(prompt.paragraphs.map((r: unknown[]) => r[0]), [0, 1]);
  const raw = JSON.stringify({paragraphs: [[0,"赫伦岛。"],[1,"赫伦岛。"]], nameUses:[["n0",1]]});
  const result = parseCompactTranslation(raw, group, [name], true);
  assert.equal(result.paragraphs[1]![0], paragraph2.id);
  assert.equal(result.nameUses[0]?.paragraphId, paragraph2.id);
  for (const id of [0, 2, "1", paragraph2.id]) {
    assert.throws(() => parseCompactTranslation(JSON.stringify({paragraphs:[[0,"甲"],[id,"乙"]]}), group, [], true));
  }
  const short = Array.from({length: 40}, (_, i) => ({...paragraph, id: String(i), source:"hello"}));
  assert.deepEqual(planDirectFragments(short, [], 37200, 36).map(g => g.length), [36,4]);
});

test("static effort tiers reserve output tokens and keep the legacy planning defaults", () => {
  const rows = Array.from({ length: 13 }, (_, i) => ({ ...paragraph, id: String(i), source: "a".repeat(1000) }));
  for (const [effort, factor, first] of [["off", 2, 6], ["minimal", 2, 6], ["low", 2, 6], ["medium", 3, 4], ["on", 3, 4],
    ["high", 4, 3], ["xhigh", 4, 3], ["max", 4, 3], [undefined, 4, 3], [null, 4, 3], ["unknown", 4, 3]] as const) {
    assert.equal(directReserveFactor(effort), factor);
    assert.equal(fragmentOutputReservation(rows.slice(0, 1), [], 8192, effort), 632 * factor);
    assert.equal(planDirectFragments(rows, [], 8192, 36, { effort })[0]!.length, first);
  }
  assert.equal(fragmentOutputReservation(rows, [], 8192), 8192);
  assert.deepEqual(planDirectFragments(rows, [], 37200).map(g => g.length), [9, 4]);
  assert.deepEqual(planDirectFragments(rows, [], 37200, 36, { maxVisibleTokens: 8500 }), [rows]);
});

test("continuity infers all literal whole-word occurrences with exact coordinates, only in protocol seven", () => {
  const p = { ...paragraph, source: "⟦E0.0.0⟧Heron Isle, Heron Isles and (Heron Isle).⟦/E0.0.0⟧" };
  const target = "⟦E0.0.0⟧赫伦岛与赫伦岛。⟦/E0.0.0⟧";
  const raw = JSON.stringify({ paragraphs: [[0, target]] });
  assert.deepEqual(parseCompactTranslation(raw, [p], [name], true).nameUses, []);
  const result = parseCompactTranslation(raw, [p], [name], true, true);
  assert.deepEqual(result.namingIssues, []);
  assert.deepEqual(result.nameUses, [target.indexOf(name.target), target.lastIndexOf(name.target)].map(start => ({
    nameId: name.nameId, paragraphId: p.id, quote: name.source, target: name.target, start, end: start + name.target.length,
  })));
});

test("continuity skips unequal counts, single-character targets, homonyms, proposals and explicitly reported uses", () => {
  function uses(source: string, target: string, shared = [name], extra = {}) {
    return parseCompactTranslation(JSON.stringify({ paragraphs: [[0, target]], ...extra }), [{ ...paragraph, source }], shared, true, true).nameUses;
  }
  for (const [source, target] of [["Heron Isles", "赫伦岛"], ["Heron Isle", "赫伦岛、赫伦岛"], ["Heron Isle, Heron Isle", "赫伦岛"]])
    assert.deepEqual(uses(source!, target!), []);
  for (const target of ["鹭", "𠮷"]) assert.deepEqual(uses(name.source, target, [{ ...name, target }]), []);
  assert.deepEqual(uses(name.source, name.target, [{ ...name, policy: "preferred" }]), []);
  assert.deepEqual(uses(name.source, name.target, [name, { ...name, nameId: "other", sense: "boat" }]), []);
  assert.deepEqual(uses(name.source, name.target, [name], { names: [{ id: "new1", source: name.source, sense: "boat" }] }), []);
  assert.deepEqual(uses(name.source, name.target, [name], { nameChanges: [{ nameId: "n0", target: "鹭岛" }] }), []);
  assert.deepEqual(uses("Heron Isle, Heron Isle", "赫伦岛、赫伦岛", [name], { nameUses: [["n0", 0, null, 1]] }).map(u => u.start), [4]);
  assert.deepEqual(uses(name.source, name.target, [name], { nameUses: [["n0", 0, null, 0, name.source, "extra"]] }), []);
});

test("continuity reuses one book referent across free descriptions and respects explicit homonyms", () => {
  const first = { id: "new1", source: " Heron Isle ", target: name.target, sense: "island", kind: "place", scope: "book",
    evidence: { paragraphId: 0, quote: name.source } };
  const parse = (names: object[], shared: DirectName[] = [], continuity = true) => parseCompactTranslation(JSON.stringify({
    paragraphs: [[0, "赫伦岛，又名鹭岛。"]], names, nameUses: [["new1", 0, null, 0, name.source]],
  }), [paragraph], shared, true, continuity);
  assert.equal(parse([first]).names[0]?.nameId, name.nameId);
  assert.equal(parse([first], [], false).names[0]?.sense, "island");
  const known = versionedName({ ...name, nameId: undefined, sense: "the isle" });
  const repeated = parse([first], [known]);
  assert.deepEqual(repeated.names, []);
  assert.equal(repeated.nameUses[0]?.nameId, known.nameId);
  assert.deepEqual(parse([{ ...first, kind: "work" }], [name]).names, []);
  const alternative = parse([{ ...first, target: "鹭岛" }], [known]);
  assert.deepEqual(alternative.namingIssues, [{ nameId: known.nameId, reason: "use_name_changes" }]);
  assert.equal(planNameRevisionWave([known], [{ windowId: "w", source: [paragraph], result: alternative }], [])
    .windows[0]!.result.paragraphs[0]![1], "赫伦岛，又名赫伦岛。");
  const other = { ...first, id: "new2", source: name.source, sense: "novel", target: "鹭岛", kind: "work" };
  assert.deepEqual(parse([first, other]).names.map(n => n.sense), ["island", "novel"]);
  assert.equal(parse([other], [known]).names[0]?.sense, "novel");
  assert.equal(parse([{ ...other, target: known.target }], [known]).names[0]?.sense, "novel");
  assert.equal(parse([first], [known, ...parse([other], [known]).names]).names[0]?.sense, "island");
  assert.deepEqual(expandCompactResponse(JSON.stringify({ names: [{ ...first, target: undefined }] }), [paragraph], [], true, true)
    .names[0].sense, "island");
});

test("only equivalent complete homonyms can share the literal source of a short receipt", () => {
  const raw = (names: object[] = []) => JSON.stringify({ paragraphs: [[0, "赫伦岛。"]], names, nameUses: [["n0", 0]] });
  const other = { ...name, nameId: undefined, sense: "book", target: "《赫伦岛》" };
  const parse = (text: string, shared: DirectName[]) => parseCompactTranslation(text, [paragraph], shared, true, true);
  assert.equal(parse(raw(), [name, other]).nameUses[0]?.quote, name.source);
  assert.deepEqual(parse(raw(), [name, { ...other, target: "鹭岛" }]).nameUses, []);
  assert.deepEqual(parse(raw([{ source: name.source, sense: "boat" }]), [name]).nameUses, []);
  assert.deepEqual(parseCompactTranslation(raw(), [paragraph], [name, other], true).nameUses, []);
});

test("only a single contextual declaration reuses an equivalent preferred term", () => {
  const term = versionedName({ source: "sellaria", target: "起居室", sense: "sitting room", kind: "term", scope: "context", policy: "preferred" });
  const p = { ...paragraph, source: "A sellaria." };
  const entry = { id: "new1", source: term.source, target: term.target, kind: "term", scope: "context", sense: "living room",
    evidence: { paragraphId: 0, quote: term.source } };
  const parse = (names: object[]) => parseCompactTranslation(JSON.stringify({ paragraphs: [[0, "起居室或客厅。"]], names, nameUses: [["new1", 0]] }),
    [p], [term], true, true);
  const repeated = parse([entry]);
  assert.deepEqual(repeated.names, []);
  assert.equal(repeated.nameUses[0]?.nameId, term.nameId);
  const other = { ...entry, id: "new2", target: "客厅", sense: "reception hall" };
  assert.deepEqual(parse([entry, other]).names.map(n => n.sense), [entry.sense, other.sense]);
  assert.deepEqual(parse([other]).names.map(n => n.target), ["客厅"]);
});

test("a revision infers only the exact proposed rendering with equal counts and no competing proposal", () => {
  const change = { nameId: "n0", target: "鹭岛", expectedRevision: 1, reason: "named for birds", evidence: { paragraphId: 0, quote: name.source } };
  const parse = (text: string, targets: unknown[], shared = [name]) => parseCompactTranslation(JSON.stringify({
    paragraphs: [[0, text]], nameChanges: targets.map(target => ({ ...change, target })),
  }), [paragraph], shared, true, true);
  const revised = parse("鹭岛。", ["鹭岛"]);
  assert.deepEqual(revised.namingIssues, []);
  assert.deepEqual(revised.nameUses.map(u => [u.target, u.start, u.end]), [["鹭岛", 0, 2]]);
  assert.equal(revised.inferredUseCount, 1);
  const padded = parse("鹭岛。", [" 鹭岛 "]);
  const plan = planNameRevisionWave([name], [{ windowId: "w", source: [paragraph], result: padded }], []);
  assert.equal(plan.decisions[0]?.status, "accepted");
  assert.equal(plan.names[0]?.target, "鹭岛");
  for (const [text, targets] of [["赫伦岛", ["鹭岛"]], ["鹭岛、鹭岛", ["鹭岛"]], ["鹭岛", ["鹭岛", "鹭岛"]], ["鹭", ["鹭"]],
    ["𠮷", ["𠮷"]], ["赫伦岛", [false]], ["《赫伦岛》", ["《赫伦岛》"]]] as const) {
    assert.deepEqual(parse(text, [...targets]).nameUses, []);
  }
  assert.equal(parse("鹭岛。", ["鹭岛"], [{ ...name, target: "鹭" }]).nameUses.length, 1);
});

test("an exact preferred term suppresses only its loosely recalled term forms", () => {
  const term: DirectName = { source: "sibyl", target: "女先知", kind: "term", scope: "context", policy: "preferred", sense: "priestess" };
  const plural = { ...term, source: "sibyls", target: "女祭司" };
  const other = { ...term, sense: "oracle" };
  const locked: DirectName = { ...name, source: "Sibyls", target: "西比尔" };
  const candidates = [term, plural, other, locked];
  const refs = (source: string, shared: DirectName[]) => recalledReferences(candidates, [{ ...paragraph, source }], shared).map(n => [n.source, n.sense]);
  assert.deepEqual(refs("One sibyl.", [term]), [[other.source, other.sense], [locked.source, locked.sense]]);
  assert.deepEqual(refs("One sibyl and two sibyls.", [term]), [[plural.source, plural.sense], [other.source, other.sense], [locked.source, locked.sense]]);
  assert.ok(refs("One SIBYL.", []).some(([source]) => source === plural.source));
  assert.ok(refs("One SIBYL.", [term]).some(([source]) => source === plural.source));
});

test("an overlapping explicit or competing inferred receipt excludes the entire ambiguous group", () => {
  const other = versionedName({ source: "Heron", target: "赫伦", policy: "locked" });
  const p = { ...paragraph, source: "Heron Isle. Heron Isle." };
  const data = { paragraphs: [[0, "赫伦岛、赫伦岛。"]] };
  const parse = (extra: object) => parseCompactTranslation(JSON.stringify({ ...data, ...extra }), [p], [name, other], true, true);
  assert.deepEqual(parse({ nameUses: [["n1", 0, null, 1]] }).nameUses.map(u => [u.nameId, u.start]), [[other.nameId, 4]]);
  assert.deepEqual(parse({}).nameUses, []);
});

test("model receipt limits and host-derived coordinates are counted separately", () => {
  const p = { ...paragraph, source: Array(257).fill(name.source).join(", ") };
  const data = { paragraphs: [[0, name.target.repeat(257)]] };
  const result = parseCompactTranslation(JSON.stringify(data), [p], [name], true, true);
  assert.equal(result.nameUses.length, 257); assert.deepEqual(result.namingIssues, []);
  const overflow = { ...data, nameUses: Array.from({ length: 257 }, (_, i) => ["n0", 0, null, i]), inferredUseCount: 1000 };
  assert.ok(parseCompactTranslation(JSON.stringify(overflow), [p], [name], true, true).namingIssues.some(i => i.reason === "receipt_limit"));

  const group = [p, ...Array.from({ length: 3 }, (_, i) => ({ ...paragraph, id: "other" + i, source: "Wind." }))];
  const raw = JSON.stringify({ paragraphs: [[0, name.target.repeat(257)], [1, "风。"], [3, "风。"]] });
  const expanded = expandCompactResponse(raw, group, [name], true, true);
  const repair = diagnoseDirectRepair(expanded, group, expanded.inferredUseCount)!;
  const kept = parseRevisionTranslation(JSON.stringify(repair.data), repair.good, [name], repair.data.inferredUseCount);
  assert.equal(kept.nameUses.length, 257); assert.deepEqual(repair.bad, [group[2]]);
  checkRepairedReceipts(repair.good, kept, [name]);
});
