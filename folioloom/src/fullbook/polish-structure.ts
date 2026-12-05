import { readFileSync } from "node:fs";
import { readZipArchive } from "../export/zip-archive.js";
import { analyzeEpubXhtml, epubStructuralTranslationError, stripEpubStructuralMarkers } from "../source/epub-structure.js";
import { semanticParagraphSpans } from "../text/paragraph-spans.js";
import type { BookContext } from "./book-context.js";

const visible = (text: string) => stripEpubStructuralMarkers(text).trim();
const chapter = /^(?:chapter|book|part|volume)\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b/iu;
const layout = (text: string) => text.match(/⟦\/?E[\d.]+⟧|\s+/gu) ?? [];
export interface PolishLayout { protected: Set<string>; section: Map<string, string> }

export async function polishLayout(context: BookContext): Promise<PolishLayout> {
  const ranges = context.sourceLedger.canonicalSegments.filter(r => r.originKind === "epub_spine_member");
  const entries = ranges.length ? await readZipArchive(readFileSync(context.sourceLedger.rawPath)) : [];
  const headings = new Map<string, Set<string>>(), protectedSections = new Set<string>();
  for (const [ordinal, range] of ranges.entries()) {
    const xml = entries.find(e => e.name === range.originRef)?.data.toString("utf8");
    const titles = new Set<string>();
    headings.set(range.originRef, titles);
    if (!xml || /(?:^|[/_.-])(?:toc|contents|titlepage|cover|nav)(?:[/_.-]|$)/iu.test(range.originRef)
      || /<(?:\w+:)?nav\b|epub:type\s*=\s*["'][^"']*\b(?:toc|titlepage)\b/iu.test(xml)) {
      protectedSections.add(range.originRef);
      continue;
    }
    try {
      const analysis = analyzeEpubXhtml(xml, ordinal, (tag, block) => {
        if (/^h[1-6]$/u.test(tag)) titles.add(visible(block.sourceText));
      });
      const lines = analysis.blocks.map(b => visible(b.sourceText));
      if (lines.length <= 3 && lines.every(s => s.length < 120)
        || lines.some((s, i) => chapter.test(s) && chapter.test(lines[i+1] ?? "") && chapter.test(lines[i+2] ?? "")))
        protectedSections.add(range.originRef);
      for (const [i, line] of lines.entries()) if (chapter.test(line) && lines[i+1] && lines[i+1]!.length < 90)
        titles.add(lines[i+1]!);
    } catch {
      // A legacy spine member without a structural mapping cannot authorize prose edits.
      protectedSections.add(range.originRef);
    }
  }
  const result: PolishLayout = { protected: new Set(), section: new Map() };
  for (const block of context.losslessBlocks) for (const span of semanticParagraphSpans(block.sourceText)) {
    const offset = block.canonicalStart + span.scalarStart;
    const range = ranges.find(r => r.canonicalStart <= offset && offset < r.canonicalEnd);
    const section = range?.originRef ?? block.structureId ?? "";
    const id = "p" + block.globalIndex + "_" + span.ordinal, line = visible(span.sourceText);
    result.section.set(id, section);
    if (!line || chapter.test(line) || line === block.structureTitle || protectedSections.has(section)
      || headings.get(section)?.has(line) || (ranges.length && !range)
      || /^(?:table of contents|contents)$/iu.test(line)) result.protected.add(id);
  }
  return result;
}

export function normalizePolishQuotes(text: string): string {
  const line = visible(text);
  if (!/\p{Script=Han}/u.test(line) || /[‘’]['a-zA-Z]|[a-zA-Z]’/u.test(line)) return text;
  const quotes = line.match(/[“”‘’]/gu)?.join("");
  if (quotes === "“’”") return text.replace(/(?<=[\p{Script=Han}。！？])’(?=”)/u, "");
  if (quotes === "‘”" && /(?:^|[:：])‘(?=\p{Script=Han})/u.test(line)) return text.replace("‘", "“");
  return text;
}

export function structureFacts(source: string, target: string): string[] {
  const en = visible(source), zh = visible(target);
  if (!/[A-Za-z]/u.test(en) || !/\p{Script=Han}/u.test(zh)) return [];
  const facts: string[] = [];
  const opening = en.search(/[“"]/u);
  if (opening > 0 && !/^[‘’”'「『]/u.test(en) && /[a-z]{2}/iu.test(en.slice(0, opening)) && /^[“「『"]/u.test(zh))
    facts.push("opening_narration_quoted");
  const sourceQuotes = en.match(/[“”"]/gu)?.join("") ?? "";
  const balanced = /^(?:“”)+$/u.test(sourceQuotes) || /^(?:"")+$/u.test(sourceQuotes);
  if (balanced && (zh.match(/“/gu)?.length ?? 0) > (zh.match(/”/gu)?.length ?? 0)) facts.push("unclosed_target_quote");
  return facts;
}

export const factDescription: Record<string, string> = {
  opening_narration_quoted: "The source has narrative text before its first opening quotation mark. The translation begins with a quotation mark.",
  unclosed_target_quote: "The source has paired dialogue marks. The translation has more opening than closing double quotation marks.",
};

export function conservesDialogue(source: string, before: string, after: string): boolean {
  if (!after || after.trim() !== after || /[\r\n]/u.test(after) || epubStructuralTranslationError(source, after)
    || JSON.stringify(layout(before)) !== JSON.stringify(layout(after)) || structureFacts(source, after).length) return false;
  // Keep apostrophes in Latin text as part of the words whose conservation is checked.
  const core = (s: string) => visible(s).replace(/[“”「」『』"]|(?<![a-zA-Z])[‘’](?![a-zA-Z])/gu, "");
  const original = core(before), proposed = core(after);
  if (original === proposed) return true;
  const prefix = visible(source).search(/[“"]/u);
  return prefix > 0 && structureFacts(source, before).includes("opening_narration_quoted")
    && proposed.endsWith(original) && proposed.length - original.length <= Math.min(160, prefix * 2 + 12);
}
