import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { applyChanges, encodePointer, fixesFor, positionAt, at, getEntry, type CheckResult, type Document, type Fix, type Host } from "@apiward/engine";

/** `check --fix`: apply the fixes that need no decision, and check again until none are left. */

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
  /** Files with safe fixes that may not be changed. */
  readonly skipped: readonly string[];
}

export async function fixAll(disk: Host, run: (host: Host) => Promise<CheckResult>, mayChange: (uri: string) => boolean): Promise<FixRun> {
  const files = new Map<string, { before: string; after: string }>();
  const host: Host = { readText: async (uri) => files.get(uri)?.after ?? disk.readText(uri) };
  const fixed: Fixed[] = [];
  const skipped = new Set<string>();
  let result = await run(host);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const byDoc = new Map<string, { doc: Document; fixes: Map<string, { fix: Fix; ruleId: string }> }>();
    for (const issue of result.issues) {
      if (issue.suppressed !== undefined) continue; // accepted on purpose
      const fix = fixesFor(issue).find((f) => f.safe === true);
      if (fix === undefined) continue;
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
  const last = change.at.at(-1);
  const key = typeof last === "string" ? getEntry(at(doc.root, change.at.slice(0, -1)), last)?.keyRange : undefined;
  return positionAt(doc, key?.start ?? at(doc.root, change.at)?.range.start ?? 0).line;
}

/** Write a fixed file, unless it changed since it was read. */
export async function writeFixed(file: FixedFile): Promise<boolean> {
  const path = fileURLToPath(file.uri);
  const bytes = await readFile(path, "utf8"); // unlike the host, keeps a byte order mark
  const bom = bytes.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (bytes.slice(bom.length) !== file.before) return false;
  await writeFile(path, bom + file.after);
  return true;
}
