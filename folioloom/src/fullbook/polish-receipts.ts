import { occurrences, type NameUse } from "./direct-name-revisions.js";

export interface TextEdit { start: number; before: string; after: string }

export function replaceSpans(text: string, edits: readonly TextEdit[]): string {
  let end = 0, result = "";
  for (const edit of edits) {
    if (edit.start < end || text.slice(edit.start, edit.start + edit.before.length) !== edit.before)
      throw new Error("polish edit differs from the attested span");
    result += text.slice(end, edit.start) + edit.after;
    end = edit.start + edit.before.length;
  }
  return result + text.slice(end);
}

export function migrateUses(uses: NameUse[], before: string, after: string, edits?: readonly TextEdit[]): NameUse[] | undefined {
  const moved: NameUse[] = [];
  for (const use of uses) {
    if (before.slice(use.start, use.end) !== use.target) return undefined;
    let start = use.start, target = use.target;
    if (edits) {
      for (const edit of edits) {
        const end = edit.start + edit.before.length;
        if (end <= use.start) start += edit.after.length - edit.before.length;
        else if (edit.start >= use.end) break;
        else if (edit.start === use.start && end === use.end) target = edit.after;
        else return undefined;
      }
    } else {
      const original = occurrences(before, target), next = occurrences(after, target);
      if (original.length !== next.length || !original.includes(use.start)) return undefined;
      start = next[original.indexOf(use.start)]!;
    }
    if (after.slice(start, start + target.length) !== target) return undefined;
    moved.push({ ...use, start, end: start + target.length, target });
  }
  return moved;
}
