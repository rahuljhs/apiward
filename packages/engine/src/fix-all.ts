import type { CheckResult } from "./engine.ts";
import { applyChanges, fixesFor, type Fix, type FixChange } from "./fix.ts";
import type { Host } from "./host.ts";
import { at, encodePointer, getEntry, positionAt, type Document } from "./model.ts";

/** Apply fixes in all files, and check again until none are left. */

const MAX_ROUNDS = 10; // a corrected name can reveal a mistake inside it

export interface FixedFile {
  readonly uri: string;
  readonly before: string;
  readonly after: string;
}

export interface Fixed {
  readonly uri: string;
  /** In the text as it was when this fix was made. */
  readonly line: number;
  readonly title: string;
  readonly ruleId: string;
}

export interface FixRun {
  /** The result after the fixes. */
  readonly result: CheckResult;
  readonly fixed: readonly Fixed[];
  readonly files: readonly FixedFile[];
  /** Files with fixes that may not be changed. */
  readonly skipped: readonly string[];
}

/** A fix that needs no decision and no one to look at it: for `check --fix`. */
export const safeFix = (fixes: readonly Fix[]): Fix | undefined => fixes.find((f) => f.safe === true);

/** Also one that is most likely right: for someone who sees what changes and can undo it. */
export const likelyFix = (fixes: readonly Fix[]): Fix | undefined => safeFix(fixes) ?? (fixes.length === 1 && fixes[0]?.decision !== true ? fixes[0] : undefined);

/** Adds something that isn't there, rather than correcting what is. */
const adds = (c: FixChange): boolean => ("edit" in c ? c.edit.start === c.edit.end : "add" in c || "append" in c);

/**
 * What seems to be missing may be there, misspelled: `requred: true`, or a path parameter with
 * `in: pah`. So nothing is added while something in the same place can still be corrected.
 */
function mayBeThere({ doc, change }: Fix, corrections: readonly Fix[]): boolean {
  const owner = change.at;
  return corrections.some((c) => c.doc === doc && c.change.at.length > owner.length && c.change.at.length <= owner.length + 3 && owner.every((seg, i) => String(seg) === String(c.change.at[i])));
}

export async function fixAll(disk: Host, run: (host: Host) => Promise<CheckResult>, mayChange: (uri: string) => boolean, pick: (fixes: readonly Fix[]) => Fix | undefined = safeFix): Promise<FixRun> {
  const files = new Map<string, { before: string; after: string }>();
  const host: Host = { readText: async (uri) => files.get(uri)?.after ?? disk.readText(uri) };
  const fixed: Fixed[] = [];
  const skipped = new Set<string>();
  let result = await run(host);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const open = result.issues.filter((i) => i.suppressed === undefined).map((issue) => ({ issue, fixes: fixesFor(issue) })); // the others are accepted on purpose
    const corrections = open.flatMap((o) => o.fixes.filter((f) => !adds(f.change)));
    const picked = open.flatMap(({ issue, fixes }) => {
      const fix = pick(fixes);
      return fix === undefined || (adds(fix.change) && mayBeThere(fix, corrections)) ? [] : [{ issue, fix }];
    });
    // Corrections first: what else is missing is clear only after them, also in other files
    const correcting = picked.some(({ fix }) => !adds(fix.change) && mayChange(fix.doc.uri));
    const byDoc = new Map<string, { doc: Document; fixes: Map<string, { fix: Fix; ruleId: string }> }>();
    for (const { issue, fix } of picked) {
      if (correcting && adds(fix.change)) continue;
      if (!mayChange(fix.doc.uri)) {
        skipped.add(fix.doc.uri);
        continue;
      }
      let entry = byDoc.get(fix.doc.uri);
      if (entry === undefined) byDoc.set(fix.doc.uri, (entry = { doc: fix.doc, fixes: new Map() }));
      // APIs that share a file find the same things in it. One change per place and round.
      const place = encodePointer(fix.change.at);
      if (!entry.fixes.has(place)) entry.fixes.set(place, { fix, ruleId: issue.ruleId });
    }
    let changed = false;
    for (const [uri, { doc, fixes }] of byDoc) {
      const { text, made } = applyChanges(doc, [...fixes.values()].map((f) => f.fix.change));
      if (text === doc.text) continue;
      changed = true;
      files.set(uri, { before: files.get(uri)?.before ?? doc.text, after: text });
      for (const { fix, ruleId } of fixes.values()) {
        if (made.includes(fix.change)) fixed.push({ uri, line: lineOf(fix), title: fix.title, ruleId });
      }
    }
    if (!changed) break;
    result = await run(host);
  }
  return { result, fixed: fixed.sort((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.line - b.line)), files: [...files].map(([uri, f]) => ({ uri, ...f })), skipped: [...skipped].sort() };
}

function lineOf({ doc, change }: Fix): number {
  if ("edit" in change) return positionAt(doc, change.edit.start).line;
  const last = change.at.at(-1);
  const key = typeof last === "string" ? getEntry(at(doc.root, change.at.slice(0, -1)), last)?.keyRange : undefined;
  return positionAt(doc, key?.start ?? at(doc.root, change.at)?.range.start ?? 0).line;
}
