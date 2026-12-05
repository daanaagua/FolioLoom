import { directSourceCount, type DirectName, type DirectParagraph } from "./direct-translation.js";
import { directNamingStatus, occurrences, type NameUse } from "./direct-name-revisions.js";
import { stripEpubStructuralMarkers } from "../source/epub-structure.js";
import type { TextEdit } from "./polish-receipts.js";

export interface PolishParagraph extends DirectParagraph { target: string; protected: boolean; section: string; uses: NameUse[] }
type Naming = ReturnType<typeof directNamingStatus>;
export interface PolishPair { source: string; old: string; standard: string; nameId?: string; applicableBlockIds?: readonly string[] }
export interface PolishTerm {
  source: string; senses: string[]; counts: Record<string, number>;
  examples: Array<{ source: string; target: string; form: string }>;
  classification: "unreviewed" | "monosemous" | "polysemous" | "pun";
  standard?: string; confidence?: string;
}

export function knownPolishPairs(naming: Naming): PolishPair[] {
  const pairs: PolishPair[] = [];
  for (const name of naming.names) {
    if (name.policy !== "locked" || !name.nameId) continue;
    const oldForms = new Set(naming.localPatches.filter(p => p.nameId === name.nameId && p.after === name.target).map(p => p.before));
    for (const decision of naming.decisions) if (decision.nameId === name.nameId && decision.status === "pending")
      oldForms.add(decision.proposal.target);
    if (/^\p{Lu}.{3,}$/u.test(name.source)) for (const alternate of naming.names) {
      if (alternate.source !== name.source || alternate.policy !== "preferred" || alternate.target.length !== name.target.length
        || !/^\p{Script=Han}{3,}$/u.test(alternate.target)) continue;
      if ([...alternate.target].filter((c, i) => c !== name.target[i]).length === 1) oldForms.add(alternate.target);
    }
    for (const old of oldForms) if (old !== name.target)
      pairs.push({ source: name.source, old, standard: name.target, nameId: name.nameId, applicableBlockIds: name.applicableBlockIds });
  }
  return pairs;
}

const plain = (s: string) => stripEpubStructuralMarkers(s);
function excerpt(s: string, part: string) {
  const i = Math.max(0, s.indexOf(part));
  return s.slice(Math.max(0, i - 32), i + part.length + 48);
}
export function polishTermSheet(naming: Naming, rows: PolishParagraph[]): PolishTerm[] {
  return naming.driftingTerms.map(term => {
    const counts: Record<string, number> = Object.fromEntries(term.targets.map(target => [target, 0]));
    const byForm = new Map<string, PolishTerm["examples"]>();
    for (const row of rows) {
      const source = plain(row.source);
      if (!directSourceCount(source.toLowerCase(), term.source.toLowerCase())) continue;
      for (const form of term.targets) {
        const count = occurrences(row.target, form).length;
        if (!count) continue;
        counts[form] = counts[form]! + count;
        const examples = byForm.get(form) ?? [];
        if (examples.length < 3) examples.push({ source: excerpt(source, source.match(new RegExp(escapeRegex(term.source), "iu"))?.[0] ?? term.source),
          target: excerpt(plain(row.target), form), form });
        byForm.set(form, examples);
      }
    }
    const examples = [0,1,2].flatMap(index => [...byForm.values()].flatMap(group => group[index] ? [group[index]!] : []));
    return { source: term.source, senses: term.senses, counts, examples, classification: "unreviewed" };
  });
}
function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }

export function classifyTerm(term: PolishTerm, reply: unknown): PolishTerm {
  if (!reply || typeof reply !== "object") return term;
  const { classification, standard, confidence } = reply as Record<string, unknown>;
  if (!(classification === "monosemous" || classification === "polysemous" || classification === "pun")) return term;
  if (typeof standard !== "string" || !Object.hasOwn(term.counts, standard) || !term.counts[standard]) return { ...term, classification };
  return { ...term, classification, standard, confidence: confidence === "high" ? "high" : "low" };
}
export function decidedPairs(term: PolishTerm): PolishPair[] {
  if (term.classification !== "monosemous" || term.confidence !== "high" || !term.standard) return [];
  const standard = term.standard;
  return Object.keys(term.counts).filter(old => old !== standard && term.counts[old]! > 0 && term.counts[standard]! >= term.counts[old]!)
    .map(old => ({ source: term.source, old, standard }));
}

export function allowedReplacements(row: PolishParagraph, pair: PolishPair, catalog: DirectName[]): TextEdit[] {
  const { old, standard } = pair;
  if (row.protected || old.length < 2 || !standard || old.includes(standard) || standard.includes(old)
    || /[\s⟦⟧]/u.test(old + standard) || pair.applicableBlockIds && !pair.applicableBlockIds.includes(row.blockId)) return [];
  const source = plain(row.source);
  const count = pair.nameId ? directSourceCount(source, pair.source) : directSourceCount(source.toLowerCase(), pair.source.toLowerCase());
  const positions = occurrences(row.target, old);
  if (!count || !positions.length || positions.length + occurrences(row.target, standard).length !== count) return [];
  // A qualified title or a longer catalog entry can carry meaning outside the short form.
  if (new RegExp("\\b" + escapeRegex(pair.source) + "\\s+(?:of|for|in|at)\\s+(?:the\\s+)?[A-Z]", "u").test(source)
    || catalog.some(n => n.source.length > pair.source.length && directSourceCount(n.source, pair.source) && directSourceCount(source, n.source))) return [];
  for (const start of positions) if (row.uses.some(u => u.start < start + old.length && start < u.end
    && (u.start !== start || u.end !== start + old.length || pair.nameId && pair.nameId !== u.nameId
      || !pair.nameId && !catalog.some(n => n.nameId === u.nameId && n.source === pair.source)))) return [];
  return positions.map(start => ({ start, before: old, after: standard }));
}
