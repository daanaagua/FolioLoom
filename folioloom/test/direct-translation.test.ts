import assert from "node:assert/strict";
import test from "node:test";
import { buildDirectPrompt, parseDirectResponse, diagnoseDirectRepair, directParagraphs, relevantDirectNames, recallDirectNames, type DirectName, type DirectNameCandidate } from "../src/fullbook/direct-translation.js";

const paragraphs = directParagraphs([{ id: "b1", globalIndex: 0, sourceText: "Mira waited.\n\nShe left." }] as never);
const candidates: DirectNameCandidate[] = [{ id: "n0", source: "Mira", examples: ["Mira waited."], occurrences: 2 }];

test("direct response has exact paragraph coverage and a bounded optional naming convention", () => {
  const result = parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", "米拉等候着。"], ["p0_1", "她离开了。"]], names: [["n0", "米拉"]] }), paragraphs, candidates);
  assert.deepEqual(result.translations, [{ blockId: "b1", text: "米拉等候着。\n\n她离开了。" }]);
  assert.deepEqual(result.names, [{ source: "Mira", target: "米拉" }]);
});

test("missing, duplicate, reordered, empty or invented paragraph rows cannot pass as a complete translation", () => {
  for (const rows of [[], [["p0_0", "米拉。"]], [["p0_0", "米拉。"], ["p0_0", "她。"]],
    [["p0_1", "她。"], ["p0_0", "米拉。"]], [["p0_0", ""], ["p0_1", "她。"]], [["p0_0", "米拉。"], ["outside", "她。"]]])
    assert.throws(() => parseDirectResponse(JSON.stringify({ paragraphs: rows }), paragraphs, candidates), /DIRECT_OUTPUT/u);
});

test("bad optional names are discarded without discarding valid translated text or scheduling analysis", () => {
  const result = parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", "米拉等候着。"], ["p0_1", "她离开了。"]],
    names: [["invented", "虚构"], ["n0", ""], ["n0", "x".repeat(160)]] }), paragraphs, candidates);
  assert.equal(result.translations.length, 1);
  assert.deepEqual(result.names, []);
});

test("EPUB slot changes are structural errors, not semantic review work", () => {
  const source = directParagraphs([{ id: "b1", globalIndex: 0, sourceText: "⟦E0.0.0⟧Mira⟦/E0.0.0⟧" }] as never);
  assert.throws(() => parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", "米拉"]] }), source, []), /DIRECT_OUTPUT/u);
});

test("an EPUB paragraph containing only structural whitespace is preserved exactly", () => {
  const layout = "⟦E0.0.0⟧\n    ⟦/E0.0.0⟧⟦E0.0.1⟧\n  ⟦/E0.0.1⟧";
  const source = directParagraphs([{ id: "b1", globalIndex: 0, sourceText: `${layout}\n\nMira waited.` }]);
  const result = parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", layout], ["p0_1", "米拉等候着。"]] }), source, []);
  assert.deepEqual(result.paragraphs, [["p0_0", layout], ["p0_1", "米拉等候着。"]]);
  for (const invalid of ["", layout.replace("    ", " "), layout.replace("\n    ", "说明"), layout.replace("E0.0.1", "E9.0.1")]) {
    assert.throws(() => parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", invalid], ["p0_1", "米拉等候着。"]] }), source, []), /DIRECT_OUTPUT/u);
  }
  const prose = directParagraphs([{ id: "b2", globalIndex: 1, sourceText: "⟦E1.0.0⟧Mira waited.⟦/E1.0.0⟧" }]);
  assert.throws(() => parseDirectResponse(JSON.stringify({ paragraphs: [["p1_0", "⟦E1.0.0⟧ ⟦/E1.0.0⟧"]] }), prose, []), /DIRECT_OUTPUT/u);
});

test("direct prompt asks for translation and optional short names, without model planning or review", () => {
  const payload = JSON.parse(buildDirectPrompt({ paragraphs, candidates, names: [], neighbors: ["Before."], seed: true }));
  assert.equal(payload.paragraphs.length, 2);
  assert.equal(payload.namingCandidates[0].source, "Mira");
  assert.deepEqual(payload.readOnlyContext, ["Before."]);
  assert.equal(payload.task, "translate");
  assert.equal(payload.review, undefined);
  const scoped = JSON.parse(buildDirectPrompt({ paragraphs, candidates: [], neighbors: [], seed: false,
    names: [{ source: "Mira", target: "另一个名字", applicableBlockIds: ["outside"] }] }));
  assert.deepEqual(scoped.sharedNames, []);
});

test("learned names require literal source and aligned target evidence, not neighbors or substrings", () => {
  const result = parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", "米拉等候着。"], ["p0_1", "她离开了亚拉。"]],
    names: [["Mira", "米拉"], ["Mir", "米拉"], ["Mira", "亚拉"], ["Yara", "亚拉"]] }), paragraphs, [], true);
  assert.deepEqual(result.names, [{ source: "Mira", target: "米拉" }]);
  const scoped = relevantDirectNames([{ source: "Mira", target: "米拉" }, { source: "Yara", target: "亚拉" },
    { source: "Mira", target: "别名", applicableBlockIds: ["elsewhere"] }], paragraphs);
  assert.deepEqual(scoped, [{ source: "Mira", target: "米拉" }]);
});

test("one response cannot declare contradictory renderings for the same exact source form", () => {
  assert.throws(() => parseDirectResponse(JSON.stringify({ paragraphs: [["p0_0", "米拉又称蜜拉。"], ["p0_1", "她离开了。"]],
    names: [["Mira", "米拉"], ["Mira", "蜜拉"]] }), paragraphs, [], true), /DIRECT_NAMING_CONFLICT/u);
});

test("repair requires ordered in-batch IDs and at most three bad paragraphs or one quarter of the request", () => {
  const source = Array.from({ length: 12 }, (_, i) => ({ id: "p" + i, blockId: "b", source: "line " + i }));
  const rows = source.map(p => [p.id, "译文"]);
  const diagnose = (paragraphs: unknown, batch = source) => diagnoseDirectRepair({ paragraphs }, batch);
  assert.deepEqual(diagnose(rows.map((r, i) => [r[0], ({ 1: "", 4: "甲\n\n乙", 11: "\uFFFD" } as Record<number, string>)[i] ?? r[1]]))?.bad,
    [source[1], source[4], source[11]]);
  for (const invalid of [undefined, rows.slice(4), [rows[0], ...rows], [[-1, "译文"], ...rows.slice(1)], [...rows.slice(1), rows[0]]])
    assert.equal(diagnose(invalid), undefined);
  assert.equal(diagnose(rows.slice(0, 2), source.slice(0, 3)), undefined);
  assert.equal(diagnose(rows.slice(0, 5), source.slice(0, 7)), undefined);
});

test("recall keeps exact names and all case-folded homonyms in catalog order within applicable blocks", () => {
  const names: DirectName[] = [
    { source: "Trivigaunti", target: "特里维", sense: "people" }, { source: "Al", target: "阿尔" },
    { source: "Trivigaunti", target: "特里维城", sense: "city", applicableBlockIds: ["b1"] },
    { source: "Волга", target: "伏尔加" }, { source: "Trivigaunti", target: "他处", applicableBlockIds: ["b2"] },
    { source: "St", target: "圣" }, { source: "E123", target: "标签" }, { source: "Aria", target: "阿丽娅" },
  ];
  const rows = [{ ...paragraphs[0]!, source: "⟦E123.0.0⟧TRIVI⟦/E123.0.0⟧GAUNTI, Al, ВОЛГА, st, DARIA, _ARIA." }];
  assert.deepEqual(recallDirectNames(names, rows), names.slice(0, 4));
  assert.deepEqual(relevantDirectNames(names, rows), [names[1]]);
  const street = { source: "Straße", target: "街" };
  assert.deepEqual(recallDirectNames([street], [{ ...paragraphs[0]!, source: "STRASSE" }]), [street]);
});

test("English candidate recall handles plural and possessive spellings in both directions on the final word", () => {
  const found = (source: string, text: string) => recallDirectNames([{ source, target: "译名" }], [{ ...paragraphs[0]!, source: text }]).length;
  for (const [left, right] of [["Gate", "Gates"], ["Fox", "Foxes"], ["City", "Cities"], ["Wolf", "Wolves"], ["Knife", "Knives"],
    ["Iron Wolf", "IRON WOLVES"], ["Wolf", "Wolf's"], ["Wolf", "Wolf’s"], ["Wolf", "Wolves'"], ["Wolf", "Wolves’"]]) {
    assert.equal(found(left!, right!), 1, left + " / " + right);
    assert.equal(found(right!, left!), 1, right + " / " + left);
  }
  assert.equal(found("Iron Wolf", "the wolves"), 0); assert.equal(found("Wolves", "werewolf"), 0);
  assert.equal(found("Oxes", "Ox"), 0);
});

test("only locked multiword names recall capitalized core words, excluding titles, short words and substrings", () => {
  const names: DirectName[] = [{ source: "Lizard Island", target: "蜥蜴岛", policy: "locked" },
    { source: "Patera Silk", target: "西尔克神父", policy: "locked" }, { source: "St Al", target: "圣阿尔", policy: "locked" },
    { source: "Lizard River", target: "蜥蜴河", policy: "preferred" }, { source: "Captain Silk", target: "西尔克船长", policy: "locked", applicableBlockIds: ["b2"] }];
  const found = (source: string) => recallDirectNames(names, [{ ...paragraphs[0]!, source }]);
  assert.deepEqual(found("Lizard met SILK."), names.slice(0, 2));
  assert.deepEqual(found("The Island, Captain, River, Patera, Al and St. His silk, SILKEN and Lizards."), []);
});
