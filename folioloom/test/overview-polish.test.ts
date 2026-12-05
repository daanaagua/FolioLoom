import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "../src/cli.js";
import { normalizePolishQuotes, structureFacts, conservesDialogue } from "../src/fullbook/polish-structure.js";
import { omissionRiskSignals } from "../src/fullbook/omission-review.js";
import { allowedReplacements, classifyTerm, decidedPairs, knownPolishPairs, type PolishTerm, type PolishParagraph } from "../src/fullbook/overview-polish.js";
import { migrateUses, replaceSpans } from "../src/fullbook/polish-receipts.js";

test("quote normalization preserves slots, layout, nested quotations and transliteration", () => {
  assert.equal(normalizePolishQuotes("⟦E0.0.0⟧‘归来？”⟦/E0.0.0⟧"), "⟦E0.0.0⟧“归来？”⟦/E0.0.0⟧");
  assert.equal(normalizePolishQuotes("他说： “鸟 回家’”"), "他说： “鸟 回家”");
  for (const text of ["“‘好了’”", "‘arabi 是人名”", "“Mary’s 鸟回家’”", "第二章 他的名字"]) assert.equal(normalizePolishQuotes(text),text);
  assert.deepEqual(omissionRiskSignals('He smiled. “Hi.”', '“嗨。”', 'en'),["opening_narration_quoted"]);
  assert.deepEqual(structureFacts('“It’s all right,', '“没事，'),[]);
  assert.deepEqual(structureFacts('“Yes.”', '“好。'),["unclosed_target_quote"]);
  assert.ok(!conservesDialogue('She said, “This son of—”','“这个——”','她说：“这个混蛋！”'));
  assert.ok(!conservesDialogue('He added, “Two words.”','“两个 字。”','他又说：“两个字。”'));
});
test("observed word pairs and protected layout limit replacement authority", () => {
  const naming = { names:[{ source:"Lily", nameId:"lily", target:"莉莉", policy:"locked" }], localPatches:[], decisions:[] };
  assert.deepEqual(knownPolishPairs(naming as any),[]);
  const row: PolishParagraph = { id:"p0",blockId:"b",uses:[],protected:false,section:"",source:"The Warden spoke.",target:"守备官说。" };
  const pair = { source:"Warden",old:"守备官",standard:"典狱长" };
  assert.equal(replaceSpans(row.target,allowedReplacements(row,pair,[])),"典狱长说。");
  assert.deepEqual(allowedReplacements({ ...row,protected:true },pair,[]),[]);
  assert.deepEqual(allowedReplacements({ ...row,source:"The Warden of the Chapter spoke." },pair,[]),[]);
  assert.deepEqual(allowedReplacements({ ...row,source:"That's lily." },pair,[]),[]);
  const term: PolishTerm = { source:"Warden",senses:[],counts:{"守备官":2,"典狱长":9},examples:[],classification:"unreviewed" };
  for (const classification of ["pun","polysemous"]) assert.deepEqual(decidedPairs(classifyTerm(term,{classification,confidence:"high",standard:"典狱长"})),[]);
  assert.deepEqual(decidedPairs(classifyTerm(term,{classification:"monosemous",confidence:"high",standard:"新造名"})),[]);
  assert.deepEqual(decidedPairs(classifyTerm(term,{classification:"monosemous",confidence:"high",standard:"典狱长"})),[pair]);
});
test("coordinate migration rejects partially covered receipts and shifts uncovered duplicates", () => {
  const use = { nameId:"n", paragraphId:"p",quote:"Elm",target:"榆木",start:3,end:5 };
  const before = "名旧，榆木榆木", spans = [{ start:1,before:"旧",after:"新形" }];
  assert.equal(migrateUses([use],before,replaceSpans(before,spans),spans)![0]!.start,4);
  assert.equal(migrateUses([use],before,"名旧，杉木榆木",[{ start:3,before:"榆",after:"杉" }]),undefined);
});
test("CLI requires explicit polish budgets and defaults to direct without post-processing", () => {
  const args = ["book","run","--manifest","manifest","--store","db","--config","config"];
  assert.equal(parseArgs(args).postPolish,undefined);
  for (let i=1;i<=8;i++) assert.equal(parseArgs([...args,"--direct-protocol",String(i)]).directProtocolVersion,"direct-translation-"+i);
  assert.throws(() => parseArgs([...args,"--direct-protocol","9"]));
  assert.throws(() => parseArgs([...args,"--post-polish","report"]),/explicit/);
  assert.throws(() => parseArgs([...args,"--post-polish","auto","--max-calls","2","--max-tokens","-1"]));
  const plan = parseArgs([...args,"--post-polish","auto","--max-calls","0","--max-tokens","0"]);
  assert.deepEqual(plan.polishLimits,{maxCalls:0,maxTokens:0});
  assert.equal(parseArgs(["book","polish","status","--output","out"]).command,"book-polish-status");
});

test("source ledger protects EPUB headings, title pages, navigation and contiguous chapter indexes", async t => {
  const { writeStoredZip } = await import("../src/export/stored-zip.js");
  const { importSource } = await import("../src/source/source-importer.js");
  const { BookContext } = await import("../src/fullbook/book-context.js");
  const { polishLayout } = await import("../src/fullbook/polish-structure.js");
  const { directParagraphs } = await import("../src/fullbook/direct-translation.js");
  const { mkdtempSync,rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(),"polish-layout-"));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const path = join(root,"layout.epub");
  const sections = [
    ["body.xhtml","<h2>A heading</h2><p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p>"],
    ["title.xhtml","<p>Book Title</p>"],
    ["list.xhtml","<p>Chapter I  Alpha</p><p>Chapter II  Beta</p><p>Chapter III  Gamma</p><p>Extra index entry</p>"],
    ["nav.xhtml","<p>Front matter</p>"],
  ];
  writeStoredZip(path,[{name:"mimetype",data:"application/epub+zip"},
    {name:"META-INF/container.xml",data:'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'},
    {name:"book.opf",data:"<package><manifest>"+sections.map(([name],i)=>'<item id="s'+i+'" href="'+name+'" media-type="application/xhtml+xml"/>').join("")+
      "</manifest><spine>"+sections.map((_,i)=>'<itemref idref="s'+i+'"/>').join("")+"</spine></package>"},
    ...sections.map(([name,body])=>({name:name!,data:"<html><body>"+body+"</body></html>"}))]);
  const source = await importSource({sourcePath:path,projectDirectory:join(root,"project"),sourceLanguage:"en"});
  const context = BookContext.openLossless({manifestPath:source.manifestPath});
  try {
    const layout = await polishLayout(context);
    const rows = directParagraphs(context.losslessBlocks);
    assert.deepEqual(rows.filter(r=>!layout.protected.has(r.id)).map(r=>r.source),["First paragraph.","Second paragraph.","Third paragraph."]);
  } finally { context.close(); }
});
