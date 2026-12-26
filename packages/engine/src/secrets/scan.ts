/** Every value and name in the files of an API, each once: not once for each reference to it. */
import type { ApiGraph } from "../format.ts";
import { encodePointer, type Document, type Node, type PointerSegment, type Range } from "../model.ts";
import { findSecrets, type SecretHit } from "./formats.ts";

/** Where a text is: a value, or the name of one. */
export interface TextPlace {
  readonly doc: Document;
  readonly text: string;
  readonly range: Range;
  readonly isName: boolean;
  /** The names that lead to it. For a name, those that lead to the object it is in. */
  readonly path: Path | undefined;
}

export interface Path {
  readonly key: PointerSegment;
  readonly above: Path | undefined;
}

/**
 * Referenced files as a whole, with what nothing refers to, and files that are deployed with the API. Numbers only if
 * they are asked for, as the file writes them: `48…` with 16 digits needs no quotes, and as a number it can lose some.
 */
export function* textsOf(graph: ApiGraph, numbers = false): Generator<TextPlace> {
  for (const doc of new Set([...graph.documents.values(), ...(graph.companions ?? [])])) {
    // An alias in YAML is the same node again
    const seen = new Set<Node>();
    const open: { readonly node: Node; readonly path: Path | undefined }[] = [{ node: doc.root, path: undefined }];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      const { node, path } = next;
      if (seen.has(node)) continue;
      seen.add(node);
      if (node.kind === "scalar") {
        if (typeof node.value === "string") yield { doc, text: node.value, range: node.range, isName: false, path };
        else if (numbers && typeof node.value === "number") yield { doc, text: doc.text.slice(node.range.start, node.range.end), range: node.range, isName: false, path };
      } else if (node.kind === "array") {
        for (let i = node.items.length - 1; i >= 0; i--) open.push({ node: node.items[i] as Node, path: { key: i, above: path } });
      } else {
        for (const e of node.entries) yield { doc, text: e.key, range: e.keyRange, isName: true, path };
        for (let i = node.entries.length - 1; i >= 0; i--) {
          const e = node.entries[i] as (typeof node.entries)[number];
          open.push({ node: e.value, path: { key: e.key, above: path } });
        }
      }
    }
  }
}

/** What the active rules with `secret` look for, for each run. A name that one rule finds must not be in what another one says. */
const ownTests = new WeakMap<ApiGraph, ((name: string) => boolean)[]>();
const hidden = new WeakMap<ApiGraph, (name: string) => boolean>();

/** Every active rule calls this before any of them searches. `isSecret` is for what it finds in addition to the formats that are known. */
export function hideNames(graph: ApiGraph, isSecret?: (name: string) => boolean): void {
  const tests = ownTests.get(graph) ?? [];
  if (isSecret !== undefined) tests.push(isSecret);
  ownTests.set(graph, tests);
  hidden.delete(graph);
}

/** Whether a name is a credential for any active rule. Undefined if none of these rules is active. */
export function hiddenNames(graph: ApiGraph): ((name: string) => boolean) | undefined {
  const tests = ownTests.get(graph);
  if (tests === undefined) return undefined;
  let is = hidden.get(graph);
  if (is === undefined) hidden.set(graph, (is = remembered((name) => findSecrets(name).length > 0 || tests.some((t) => t(name)))));
  return is;
}

/** A pointer without names that are credentials: it ends above the first one. */
export function safePointer(path: Path | undefined, isSecret: (name: string) => boolean): { readonly pointer: PointerSegment[]; readonly isCut: boolean } {
  const keys: PointerSegment[] = [];
  for (let p = path; p !== undefined; p = p.above) keys.push(p.key);
  keys.reverse();
  const first = keys.findIndex((k) => typeof k === "string" && isSecret(k));
  return first === -1 ? { pointer: keys, isCut: false } : { pointer: keys.slice(0, first), isCut: true };
}

export interface FoundSecret extends SecretHit {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly where: Where;
  /** From 1, of those that are the same in all that is told about them. */
  readonly number: number;
  readonly range: Range;
}

/** What the pointer leads to: the text itself, or an object that has the credential as a name or somewhere below such a name. */
export type Where = "text" | "name" | "value";

export const whereIs = (isName: boolean, isCut: boolean): Where => (isName ? "name" : isCut ? "value" : "text");

/**
 * Numbers findings that would be the same otherwise, and so be reported once. The number is in the message and with it
 * in the fingerprint: a baseline for two of them doesn't accept a third one, and still fits when one is removed.
 */
export function numbering(): (doc: Document, pointer: readonly PointerSegment[], what: string) => number {
  const known = new Map<string, number>();
  return (doc, pointer, what) => {
    const key = `${what} ${doc.uri}#${encodePointer(pointer)}`;
    const number = (known.get(key) ?? 0) + 1;
    known.set(key, number);
    return number;
  };
}

/** Many findings can be below the same names. */
function remembered(test: (name: string) => boolean): (name: string) => boolean {
  const known = new Map<string, boolean>();
  return (name) => {
    let is = known.get(name);
    if (is === undefined) known.set(name, (is = test(name)));
    return is;
  };
}

const found = new WeakMap<ApiGraph, readonly FoundSecret[]>();

/** Read once for all rules. */
export function secretsIn(graph: ApiGraph): readonly FoundSecret[] {
  let all = found.get(graph) as FoundSecret[] | undefined;
  if (all === undefined) {
    all = [];
    const isSecret = hiddenNames(graph) ?? ((name) => findSecrets(name).length > 0);
    const numberOf = numbering();
    for (const place of textsOf(graph)) {
      const hits = findSecrets(place.text);
      if (hits.length === 0) continue;
      const { pointer, isCut } = safePointer(place.path, isSecret);
      const where = whereIs(place.isName, isCut);
      const rangeOf = rangesIn(place);
      const values = new Set<string>();
      for (const hit of hits) {
        // An example often has the same token twice. All private keys begin with the same line: what comes after it tells them apart
        const end = hit.rule === "private-key" ? place.text.indexOf("-----", hit.end) : hit.end;
        const value = place.text.slice(hit.start, end === -1 ? undefined : end);
        if (values.has(value)) continue;
        values.add(value);
        all.push({ ...hit, doc: place.doc, pointer, where, number: numberOf(place.doc, pointer, `${where} ${hit.kind}`), range: rangeOf(hit) });
      }
    }
    found.set(graph, all);
  }
  return all;
}

/**
 * The places inside a long text, if the file has them without escapes. The same text can be there before a credential
 * without being one, so it is counted in both. In the order of the text, so that each is read once.
 */
function rangesIn({ doc, text, range }: TextPlace): (hit: SecretHit) => Range {
  const source = doc.text.slice(range.start, range.end);
  let [inText, inSource] = [0, 0];
  return ({ start, end }) => {
    if (inSource === -1 || end - start === text.length) return range;
    const value = text.slice(start, end);
    while (inText <= start) {
      const next = text.indexOf(value, inText);
      const at = source.indexOf(value, inSource);
      inText = next + value.length;
      inSource = at === -1 ? -1 : at + value.length;
      if (at === -1) return range;
      if (next === start) return { file: range.file, start: range.start + at, end: range.start + at + value.length };
    }
    return range;
  };
}
