/** Every value and name in the files of an API, each once: not once for each reference to it. */
import type { ApiGraph } from "../format.ts";
import type { Document, Node, PointerSegment, Range } from "../model.ts";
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

/** Referenced files as a whole, with what nothing refers to, and files that are deployed with the API. */
export function* textsOf(graph: ApiGraph): Generator<TextPlace> {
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

/** A pointer that has no name for which `isSecret`: it ends above the first one. */
export function safePointer(path: Path | undefined, isSecret: (name: string) => boolean): PointerSegment[] {
  const keys: PointerSegment[] = [];
  for (let p = path; p !== undefined; p = p.above) keys.push(p.key);
  keys.reverse();
  const first = keys.findIndex((k) => typeof k === "string" && isSecret(k));
  return first === -1 ? keys : keys.slice(0, first);
}

export interface FoundSecret extends SecretHit {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly isName: boolean;
  readonly range: Range;
}

export const isSecretName = (name: string): boolean => findSecrets(name).length > 0;

/** Many findings can be below the same names. */
export function remembered(test: (name: string) => boolean): (name: string) => boolean {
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
    const isSecret = remembered(isSecretName);
    for (const place of textsOf(graph)) {
      const hits = findSecrets(place.text);
      if (hits.length === 0) continue;
      const pointer = safePointer(place.path, isSecret);
      const kinds = new Set<string>();
      for (const hit of hits) {
        // Two of a kind in one text are one finding: nothing that is told about them would differ
        if (kinds.has(hit.kind)) continue;
        kinds.add(hit.kind);
        all.push({ ...hit, doc: place.doc, pointer, isName: place.isName, range: rangeIn(place, hit) });
      }
    }
    found.set(graph, all);
  }
  return all;
}

/** The place inside a long text, if the file has it without escapes. */
function rangeIn({ doc, text, range }: TextPlace, hit: SecretHit): Range {
  if (hit.end - hit.start === text.length) return range;
  const at = doc.text.slice(range.start, range.end).indexOf(text.slice(hit.start, hit.end));
  return at === -1 ? range : { file: range.file, start: range.start + at, end: range.start + at + hit.end - hit.start };
}
