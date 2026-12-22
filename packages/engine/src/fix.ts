import type { ParseResult } from "./format.ts";
import { withoutQuery } from "./host.ts";
import type { Issue, Location } from "./issue.ts";
import { get, getEntry, toValue, type ArrayNode, type Document, type Node, type ObjectNode, type PointerSegment } from "./model.ts";
import { parseJson } from "./syntax/json.ts";
import { parseYaml } from "./syntax/yaml/index.ts";

/** A change to a document's text, for formats other than YAML and JSON. */
export interface TextChange {
  readonly edit: TextEdit;
  /** What it is about. One change is made for each place at a time. */
  readonly at: readonly PointerSegment[];
  /** Whether the format can read the changed text. */
  readonly parses: (text: string) => boolean;
}

/** One change to a document's values. Comments and formatting around it stay as they are. */
export type FixChange =
  | TextChange
  /** Replace a string, number or boolean. */
  | { readonly set: unknown; readonly at: readonly PointerSegment[] }
  | { readonly rename: string; readonly at: readonly PointerSegment[] }
  /** Add a key to an object, after the first of these keys it has (default: at the end). */
  | { readonly add: string; readonly value: unknown; readonly at: readonly PointerSegment[]; readonly after?: readonly string[] }
  /** Add an item to the end of an array. */
  | { readonly append: unknown; readonly at: readonly PointerSegment[] };

type ValueChange = Exclude<FixChange, TextChange>;

export interface Fix {
  /** What it does, as an instruction: `Rename to "description"`. */
  readonly title: string;
  readonly doc: Document;
  readonly change: FixChange;
  /**
   * There is only one sensible answer and the API's meaning doesn't change, so it may be
   * applied without asking (`check --fix`). Leave it out when in doubt.
   */
  readonly safe?: boolean;
  /** It answers a question that only a person can, such as whether an operation is public. Never applied together with others. */
  readonly decision?: boolean;
}

export interface TextEdit {
  /** Offsets into the document's text. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Fixes are worked out only when someone asks. They are kept beside the issue, not on it,
 * so reports and copies of it (a waived issue, a message to a worker) stay plain data.
 */
const fixes = new WeakMap<Location, () => readonly Fix[]>();

export function setFixes(location: Location, make: () => readonly Fix[]): void {
  fixes.set(location, make);
}

export function fixesFor(issue: Issue): readonly Fix[] {
  return fixes.get(issue.location)?.() ?? [];
}

/**
 * The text edit for a change, or undefined when it can't be made safely. The edited
 * text is parsed again, and has to differ in exactly the way that was asked for.
 */
export function editFor(doc: Document, change: FixChange): TextEdit | undefined {
  if ("edit" in change) return change.parses(splice(doc.text, change.edit)) ? change.edit : undefined;
  const isYaml = isYamlUri(doc.uri);
  const wanted = JSON.stringify(applied(toValue(doc.root), change));
  if (wanted === undefined) return undefined;
  for (const edit of candidates(doc, change, isYaml)) {
    const text = doc.text.slice(0, edit.start) + edit.text + doc.text.slice(edit.end);
    const result = (isYaml ? parseYaml : parseJson)(text, doc.uri);
    if (!isSound(result)) continue;
    if (sameValue(toValue(result.doc.root), JSON.parse(wanted))) return edit;
  }
  return undefined;
}

/**
 * Make several changes to one document. Those that can't be made safely are left out;
 * `made` has the others.
 */
export function applyChanges(doc: Document, changes: readonly FixChange[]): { text: string; made: readonly FixChange[] } {
  const texts = changes.filter((c) => "edit" in c);
  if (texts.length > 0) return applyTexts(doc, texts);
  const isYaml = isYamlUri(doc.uri);
  const parse = isYaml ? parseYaml : parseJson;
  // Renames last and innermost first, so that every path still holds when its turn comes
  const ordered = changes.filter((c): c is ValueChange => !("edit" in c)).sort((a, b) => Number("rename" in a) - Number("rename" in b) || ("rename" in a ? b.at.length - a.at.length : 0));

  // All at once, checked once: large files take a while to parse
  const edits = ordered.map((c) => candidates(doc, c, isYaml).next().value as TextEdit | undefined);
  const sorted = edits.filter((e) => e !== undefined).sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === ordered.length && sorted.every((e, i) => i === 0 || (sorted[i - 1] as TextEdit).end < e.start)) {
    let text = "";
    let from = 0;
    for (const e of sorted) {
      text += doc.text.slice(from, e.start) + e.text;
      from = e.end;
    }
    text += doc.text.slice(from);
    const wanted = ordered.reduce<unknown>((v, c) => (v === undefined ? undefined : applied(v, c)), toValue(doc.root));
    const result = parse(text, doc.uri);
    if (wanted !== undefined && isSound(result) && sameValue(toValue(result.doc.root), wanted)) return { text, made: ordered };
  }

  let current = doc;
  const made: FixChange[] = [];
  for (const change of ordered) {
    const e = editFor(current, change);
    if (e === undefined) continue;
    const next = parse(current.text.slice(0, e.start) + e.text + current.text.slice(e.end), doc.uri).doc;
    if (next === undefined) continue;
    current = next;
    made.push(change);
  }
  return { text: current.text, made };
}

const splice = (text: string, e: TextEdit) => text.slice(0, e.start) + e.text + text.slice(e.end);

/** From the end to the start, so that every position still holds when its turn comes. */
function applyTexts(doc: Document, changes: readonly TextChange[]): { text: string; made: readonly FixChange[] } {
  const ordered = [...changes].sort((a, b) => b.edit.start - a.edit.start || b.edit.end - a.edit.end);
  const apart = ordered.filter((c, i) => i === 0 || c.edit.end <= (ordered[i - 1] as TextChange).edit.start);
  const all = apart.reduce((text, c) => splice(text, c.edit), doc.text);
  if (apart[0]?.parses(all)) return { text: all, made: apart };
  let { text } = doc;
  const made = apart.filter((c) => {
    const next = splice(text, c.edit);
    if (!c.parses(next)) return false;
    text = next;
    return true;
  });
  return { text, made };
}

export function isYamlUri(uri: string): boolean {
  return /\.ya?ml$/i.test(withoutQuery(uri));
}

export function isSound(result: ParseResult): result is ParseResult & { readonly doc: Document } {
  return result.doc !== undefined && !result.diagnostics.some((d) => (d.severity ?? "error") === "error");
}

/** The change made to plain values; undefined if it doesn't fit them. */
function applied(root: unknown, change: ValueChange): unknown {
  const copy = JSON.parse(JSON.stringify(root)) as unknown;
  const path = [...change.at];
  const last = "set" in change || "rename" in change ? path.pop() : undefined;
  let target = copy as Record<PointerSegment, unknown>;
  for (const seg of path) {
    if (typeof target !== "object" || target === null || !Object.hasOwn(target, seg)) return undefined;
    target = target[seg] as Record<PointerSegment, unknown>;
  }
  if (typeof target !== "object" || target === null) return undefined;
  if ("append" in change) {
    if (!Array.isArray(target)) return undefined;
    target.push(change.append);
  } else if ("add" in change) {
    if (Array.isArray(target) || Object.hasOwn(target, change.add)) return undefined;
    target[change.add] = change.value;
  } else {
    if (last === undefined || !Object.hasOwn(target, last)) return undefined;
    if ("set" in change) target[last] = change.set;
    else {
      if (Array.isArray(target) || Object.hasOwn(target, change.rename)) return undefined;
      target[change.rename] = target[last];
      delete target[last];
    }
  }
  return copy;
}

/** Equal whatever the order of keys. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function* candidates(doc: Document, change: ValueChange, isYaml: boolean): Generator<TextEdit> {
  const parent = nodeAt(doc.root, "set" in change || "rename" in change ? change.at.slice(0, -1) : change.at);
  if (parent === undefined) return;
  const scalar = (v: unknown) => (isYaml ? yamlScalar(v) : JSON.stringify(v));

  if ("rename" in change) {
    const key = parent.kind === "object" ? getEntry(parent, String(change.at.at(-1)))?.keyRange : undefined;
    if (key === undefined) return;
    const quote = isYaml ? doc.text[key.start] : '"';
    yield { start: key.start, end: key.end, text: quote === '"' ? JSON.stringify(change.rename) : quote === "'" ? `'${change.rename.replaceAll("'", "''")}'` : yamlScalar(change.rename) };
    return;
  }
  if ("set" in change) {
    const node = nodeAt(parent, change.at.slice(-1));
    if (node?.kind !== "scalar") return;
    const { start, end } = node.range;
    const quote = isYaml ? doc.text[start] : '"';
    if (typeof change.set === "string" && quote === '"') yield { start, end, text: JSON.stringify(change.set) };
    else if (typeof change.set === "string" && quote === "'") yield { start, end, text: `'${change.set.replaceAll("'", "''")}'` };
    yield { start, end, text: scalar(change.set) };
    return;
  }

  const value = "add" in change ? change.value : change.append;
  const key = "add" in change ? change.add : undefined;
  if (parent.kind === "scalar" || ("add" in change) !== (parent.kind === "object")) return;
  const open = doc.text[parent.range.start];
  if (!isYaml || open === "{" || open === "[") {
    yield* inFlow(doc, parent, key, value, isYaml);
    return;
  }

  // Block style: whole lines, as deep as the neighbours
  const eol = doc.text.includes("\r\n") ? "\r\n" : "\n";
  if (parent.kind === "object") {
    const first = parent.entries[0];
    if (first === undefined) return;
    const indent = " ".repeat(column(doc, first.keyRange.start));
    const lines = blockLines(value, key as string).join(eol + indent);
    const preferred = ("after" in change ? (change.after ?? []) : []).flatMap((k) => getEntry(parent, k) ?? []);
    for (const entry of [...preferred.slice(0, 1), parent.entries[parent.entries.length - 1] as typeof first]) {
      const at = lineEnd(doc, entry.value.range.end);
      yield { start: at, end: at, text: eol + indent + lines };
    }
    yield { start: first.keyRange.start, end: first.keyRange.start, text: lines + eol + indent };
    return;
  }
  const first = parent.items[0];
  const last = parent.items[parent.items.length - 1];
  if (first === undefined || last === undefined) return;
  const dash = doc.text.lastIndexOf("-", first.range.start - 1);
  if (dash === -1) return;
  const at = lineEnd(doc, last.range.end);
  const indent = " ".repeat(column(doc, dash));
  yield { start: at, end: at, text: eol + indent + blockItem(value).join(eol + indent) };
}

/** Add to `{ … }` or `[ … ]`: on a line of its own when the neighbours are. */
function* inFlow(doc: Document, parent: ObjectNode | ArrayNode, key: string | undefined, value: unknown, isYaml: boolean): Generator<TextEdit> {
  const eol = doc.text.includes("\r\n") ? "\r\n" : "\n";
  const starts = parent.kind === "object" ? parent.entries.map((e) => e.keyRange.start) : parent.items.map((i) => i.range.start);
  const ends = parent.kind === "object" ? parent.entries.map((e) => e.value.range.end) : parent.items.map((i) => i.range.end);
  const lastStart = starts[starts.length - 1];
  const lastEnd = ends[ends.length - 1];
  const oneLine = (key !== undefined ? `${isYaml ? yamlScalar(key) : JSON.stringify(key)}: ` : "") + (isYaml ? yamlFlow(value) : jsonInline(value));
  const inside = parent.range.start + 1;
  if (lastStart === undefined || lastEnd === undefined) {
    const pad = parent.kind === "object" ? " " : "";
    if (doc.text.slice(inside, parent.range.end - 1).trim() === "") yield { start: inside, end: parent.range.end - 1, text: pad + oneLine + pad };
    return;
  }
  const line = doc.text.slice(doc.text.lastIndexOf("\n", lastStart - 1) + 1, lastStart);
  if (line.trim() !== "" || doc.text.slice(inside, lastStart).indexOf("\n") === -1) {
    yield { start: lastEnd, end: lastEnd, text: `, ${oneLine}` };
    return;
  }
  // `line` is this level's indentation; one step is what it adds to the line that opens the parent
  const openLine = /^[ \t]*/.exec(doc.text.slice(doc.text.lastIndexOf("\n", parent.range.start) + 1))?.[0] ?? "";
  const step = line.startsWith(openLine) && line.length > openLine.length ? line.slice(openLine.length) : "  ";
  const text = isYaml ? oneLine : (key !== undefined ? `${JSON.stringify(key)}: ` : "") + JSON.stringify(value, null, step).replaceAll("\n", eol + line);
  yield { start: lastEnd, end: lastEnd, text: `,${eol}${line}${text}` };
}

function nodeAt(node: Node | undefined, path: readonly PointerSegment[]): Node | undefined {
  for (const seg of path) {
    if (node?.kind === "object") node = get(node, String(seg));
    else if (node?.kind === "array") node = node.items[Number(seg)];
    else return undefined;
  }
  return node;
}

export function column(doc: Document, offset: number): number {
  return offset - (doc.text.lastIndexOf("\n", offset - 1) + 1);
}

/** The end of the line this offset is on, after any comment. */
export function lineEnd(doc: Document, offset: number): number {
  const from = doc.text[offset - 1] === "\n" ? offset - 1 : offset;
  const next = doc.text.indexOf("\n", from);
  const end = next === -1 ? doc.text.length : next;
  return doc.text[end - 1] === "\r" ? end - 1 : end;
}

// ---------------------------------------------------------------------------
// Writing values

/** Plain where every YAML tool, 1.1 or 1.2, reads the same string. */
const PLAIN = /^(?:[A-Za-z_/$][\w./$-]*(?: [\w./$-]+)*|[A-Za-z][\w.-]*(?::[\w./-]+)+|https?:\/\/[\w./-]+|\d+\.\d+\.\d+)$/;
const SPECIAL = /^(?:true|false|null|yes|no|on|off|y|n)$/i;

export function yamlScalar(v: unknown): string {
  return typeof v === "string" && PLAIN.test(v) && !SPECIAL.test(v) ? v : JSON.stringify(v);
}

export function yamlFlow(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(yamlFlow).join(", ")}]`;
  if (typeof v !== "object" || v === null) return yamlScalar(v);
  const entries = Object.entries(v);
  return entries.length === 0 ? "{}" : `{ ${entries.map(([k, x]) => `${yamlScalar(k)}: ${yamlFlow(x)}`).join(", ")} }`;
}

function jsonInline(v: unknown): string {
  return JSON.stringify(v, null, 1).replace(/\n\s*/g, " ");
}

function isSimple(v: unknown): boolean {
  return typeof v !== "object" || v === null || Object.keys(v).length === 0;
}

export function blockLines(v: unknown, key: string): string[] {
  const head = `${yamlScalar(key)}:`;
  if (isSimple(v)) return [`${head} ${yamlFlow(v)}`];
  if (Array.isArray(v)) return [head, ...v.flatMap(blockItem).map((l) => `  ${l}`)];
  return [head, ...Object.entries(v as object).flatMap(([k, x]) => blockLines(x, k)).map((l) => `  ${l}`)];
}

export function blockItem(v: unknown): string[] {
  if (isSimple(v) || Array.isArray(v)) return [`- ${yamlFlow(v)}`];
  return Object.entries(v as object).flatMap(([k, x]) => blockLines(x, k)).map((l, i) => (i === 0 ? `- ${l}` : `  ${l}`));
}

// ---------------------------------------------------------------------------
// Suggestions

/** The known words someone most likely meant: the same letters in another case, or one or two typos away. */
export function closest(word: string, known: Iterable<string>): string[] {
  let best = word.length <= 3 ? 1 : 2;
  let out: string[] = [];
  for (const k of new Set(known)) {
    if (k === word) continue;
    const d = k.toLowerCase() === word.toLowerCase() ? 0 : typos(word, k, best);
    if (d > best || d >= Math.min(word.length, k.length)) continue;
    if (d < best) out = [];
    best = d;
    out.push(k);
  }
  return out.length <= 3 ? out.sort() : [];
}

/**
 * Whether `word` is clearly `meant` with a typo: other capitals, or one letter off (two in a
 * longer word). `real` are words that mean something themselves, so they aren't typos.
 */
export function isClearTypo(word: string, meant: string, real: ReadonlySet<string> = new Set()): boolean {
  if (real.has(word)) return false;
  if (word.toLowerCase() === meant.toLowerCase()) return true;
  const allowed = word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0;
  return typos(word, meant, allowed) <= allowed;
}

/**
 * Letters added, removed, changed or swapped with the next one; anything over `max` is `max + 1`. Only looks
 * at places up to `max` apart, so the time grows with the length and not with its square.
 */
function typos(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const over = max + 1;
  const width = 2 * max + 1;
  // row[k] is for j = i - max + k
  const at = (row: readonly number[], i: number, j: number) => row[j - i + max] ?? over;
  let before: number[] = [];
  let prev = Array.from({ length: width }, (_, k) => (k >= max ? k - max : over));
  for (let i = 1; i <= a.length; i++) {
    const row: number[] = [];
    for (let k = 0; k < width; k++) {
      const j = i - max + k;
      if (j < 0 || j > b.length) row.push(over);
      else if (j === 0) row.push(Math.min(i, over));
      else {
        const same = a[i - 1] === b[j - 1];
        let d = Math.min(at(prev, i - 1, j) + 1, (row[k - 1] ?? over) + 1, at(prev, i - 1, j - 1) + (same ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, at(before, i - 2, j - 2) + 1);
        row.push(Math.min(d, over));
      }
    }
    if (row.every((d) => d >= over)) return over;
    before = prev;
    prev = row;
  }
  return at(prev, a.length, b.length);
}
