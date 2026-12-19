import type { ApiGraph } from "../format.ts";
import { at, decodePointer, get, getEntry, isString, positionAt, type Document, type Node, type PointerSegment, type Position } from "../model.ts";
import type { Change } from "./run.ts";

/** Showing changes in the new revision's files, for editors. Changes must come from `diffApis` without `root`. */

export interface Place {
  readonly uri: string;
  readonly start: Position;
  readonly end: Position;
}

/** Whether `after` has errors in its files that `before` doesn't. What follows a syntax error can look removed, so don't compare. */
export function newErrors(before: ApiGraph, after: ApiGraph): boolean {
  const errors = (g: ApiGraph) => g.diagnostics.filter((d) => (d.severity ?? "error") === "error").map((d) => `${d.ruleId} ${d.uri} ${d.message}`);
  const known = new Set(errors(before));
  return errors(after).some((e) => !known.has(e));
}

function only(graph: ApiGraph): Document | undefined {
  return graph.entry ?? (graph.roots?.length === 1 ? graph.roots[0] : undefined);
}

/** Where a change is in the current files. Something that was removed is shown at the closest thing around it that is still there. */
export function placeOf(change: Change, before: ApiGraph, after: ApiGraph): Place | undefined {
  if (change.after !== undefined) {
    const doc = after.documents.get(change.after.uri);
    if (doc !== undefined) return markOf(doc, decodePointer(change.after.pointer) ?? []);
  }
  const old = change.before && before.documents.get(change.before.uri);
  const doc = old && (after.documents.get(old.uri) ?? (old === only(before) ? only(after) : undefined)); // the one file may have another name
  if (change.before !== undefined && old !== undefined && doc !== undefined) return markOf(doc, surviving(old.root, doc.root, decodePointer(change.before.pointer) ?? []));
  const entry = after.entry ?? after.roots?.[0];
  return entry && markOf(entry, []);
}

/** As much of `pointer` as still leads to the same thing. */
function surviving(before: Node, after: Node, pointer: readonly string[]): string[] {
  const out: string[] = [];
  let old: Node | undefined = before;
  let now: Node | undefined = after;
  for (const [i, segment] of pointer.entries()) {
    old = old && at(old, [segment]);
    if (now.kind === "array") {
      // Positions shift when an item is removed, so look for the item itself
      const id = old && identity(old);
      const index: number = id === undefined ? (i === pointer.length - 1 ? -1 : Number(segment)) : now.items.findIndex((item) => identity(item) === id);
      const item: Node | undefined = now.items[index];
      if (item === undefined) break;
      out.push(String(index));
      now = item;
    } else {
      const next: Node | undefined = at(now, [segment]);
      if (next === undefined) break;
      out.push(segment);
      now = next;
    }
  }
  return out;
}

/** What tells items of a list apart: a parameter's name and place, or what a reference points to. */
function identity(node: Node): string | undefined {
  if (node.kind === "scalar") return JSON.stringify(node.value);
  if (node.kind === "array") return undefined;
  const text = (key: string) => {
    const v = get(node, key);
    return v !== undefined && isString(v) ? v.value : undefined;
  };
  const id = text("$ref") ?? text("name");
  return id === undefined ? undefined : `${id} ${text("in") ?? ""}`;
}

/** The key of what's there, or its first line. */
export function markOf(doc: Document, pointer: readonly PointerSegment[]): Place {
  const parent = pointer.length > 0 ? at(doc.root, pointer.slice(0, -1)) : undefined;
  const key = parent && getEntry(parent, String(pointer.at(-1)))?.keyRange;
  const range = (key && key.end > key.start ? key : undefined) ?? at(doc.root, pointer)?.range ?? doc.root.range;
  const start = positionAt(doc, range.start);
  const end = positionAt(doc, range.end);
  return { uri: doc.uri, start, end: end.line === start.line ? end : { line: start.line, column: Number.MAX_SAFE_INTEGER } };
}
