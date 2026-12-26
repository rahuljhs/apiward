import { getEntry, type Document, type Node, type PointerSegment, type ScalarNode } from "../model.ts";
import {
  FUNCTIONS,
  type Comparable,
  type ComparisonOp,
  type FunctionArg,
  type FunctionCall,
  type JsonPathQuery,
  type LogicalExpr,
  type Selector,
} from "./ast.ts";
import { Effort } from "../schema/compile.ts";
import { SELECT_STEPS, surely } from "../schema/match.ts";
import { iRegexp } from "./iregexp.ts";

export interface Match {
  readonly node: Node;
  /** Path from the query root: object keys as strings, array indexes as numbers. */
  readonly path: readonly PointerSegment[];
}

/** A match that may lie in another document, reached through references. */
export interface PlacedMatch extends Match {
  readonly doc: Document;
}

/** Where a reference node leads, or undefined when `node` isn't a (resolvable) reference. */
export type FollowRef = (doc: Document, node: Node) => { readonly doc: Document; readonly pointer: readonly PointerSegment[]; readonly node: Node } | undefined;

/** Persistent path: shared parent links, turned into arrays only for final matches. */
interface PathLink {
  readonly parent: PathLink | null;
  readonly seg: PointerSegment;
}

interface Item {
  readonly node: Node;
  readonly path: PathLink | null;
  /** The member name or index this node sits under. */
  readonly key?: PointerSegment;
  readonly doc?: Document;
}

interface Env {
  readonly root: Item;
  readonly follow?: FollowRef;
  /** For all of `match()` and `search()`. */
  readonly steps: Effort;
}

const NOTHING: unique symbol = Symbol("Nothing");
type Value = Node | typeof NOTHING;

const NO_RANGE = { file: "", start: 0, end: 0 } as const;

function scalar(value: string | number | boolean | null): ScalarNode {
  return { kind: "scalar", value, range: NO_RANGE };
}

export function evaluate(query: JsonPathQuery, root: Node): Match[] {
  const item: Item = { node: root, path: null };
  return run(query, { root: item, steps: new Effort(SELECT_STEPS) }, item).map((i) => ({ node: i.node, path: toArray(i.path) }));
}

/**
 * Evaluate as if every reference were replaced by what it points to. Matches are
 * reported where they are written (which may be another file), and `..` visits
 * each written node once, so shared parts aren't repeated and cycles end.
 */
export function evaluateAcross(query: JsonPathQuery, doc: Document, follow: FollowRef): PlacedMatch[] {
  const item: Item = { node: doc.root, path: null, doc };
  return run(query, { root: item, follow, steps: new Effort(SELECT_STEPS) }, item).map((i) => ({ node: i.node, path: toArray(i.path), doc: i.doc as Document }));
}

function toArray(link: PathLink | null): PointerSegment[] {
  const out: PointerSegment[] = [];
  for (let l = link; l !== null; l = l.parent) out.push(l.seg);
  return out.reverse();
}

const MAX_REF_HOPS = 32;

/** What a reference leads to; undefined when the node isn't one. */
function target(item: Item, env: Env): Item | undefined {
  if (env.follow === undefined || item.doc === undefined) return undefined;
  let cur: Item | undefined;
  for (let hop = 0; hop < MAX_REF_HOPS; hop++) {
    const from: Item = cur ?? item;
    const t = from.node.kind === "object" ? env.follow(from.doc as Document, from.node) : undefined;
    if (t === undefined) break;
    let path: PathLink | null = null;
    for (const seg of t.pointer) path = { parent: path, seg };
    const key: PointerSegment | undefined = item.key;
    cur = { node: t.node, path, doc: t.doc, ...(key !== undefined ? { key } : {}) };
  }
  return cur;
}

function child(parent: Item, node: Node, seg: PointerSegment): Item {
  return { node, path: { parent: parent.path, seg }, key: seg, ...(parent.doc ? { doc: parent.doc } : {}) };
}

/** Visit children as written, in document order. */
function forEachWritten(item: Item, skipRef: boolean, visit: (item: Item) => void): void {
  const n = item.node;
  if (n.kind === "object") {
    for (const e of n.entries) if (!(skipRef && e.key === "$ref")) visit(child(item, e.value, e.key));
  } else if (n.kind === "array") {
    for (let i = 0; i < n.items.length; i++) visit(child(item, n.items[i] as Node, i));
  }
}

/** Children as written. */
function written(item: Item, skipRef = false): Item[] {
  const out: Item[] = [];
  forEachWritten(item, skipRef, (child) => out.push(child));
  return out;
}

/** Children, seen through a reference: the target's, plus any written next to `$ref`. */
function children(item: Item, env: Env): Item[] {
  const t = target(item, env);
  if (t === undefined) return written(item);
  const beside = written(item, true);
  const own = new Set(beside.map((c) => c.key));
  return [...beside, ...written(t).filter((c) => !own.has(c.key as PointerSegment))];
}

/** Push non-scalar descendants in reverse so the stack visits them in document order. */
function pushDescendants(stack: Item[], item: Item, skipRef: boolean): void {
  const n = item.node;
  if (n.kind === "object") {
    for (let i = n.entries.length - 1; i >= 0; i--) {
      const e = n.entries[i] as (typeof n.entries)[number];
      if (!(skipRef && e.key === "$ref") && e.value.kind !== "scalar") stack.push(child(item, e.value, e.key));
    }
  } else if (n.kind === "array") {
    for (let i = n.items.length - 1; i >= 0; i--) {
      const value = n.items[i] as Node;
      if (value.kind !== "scalar") stack.push(child(item, value, i));
    }
  }
}

/** Evaluate a query to a nodelist. */
function run(query: JsonPathQuery, env: Env, current: Item): Item[] {
  let items: Item[] = [query.root === "$" ? env.root : current];
  for (const segment of query.segments) {
    const out: Item[] = [];
    const seen = env.follow === undefined ? undefined : new Set<Node>();
    for (const item of items) {
      if (segment.descendant) {
        // Pre-order: the node itself, then its descendants in document order.
        const stack: Item[] = [item];
        while (stack.length > 0) {
          const d = stack.pop() as Item;
          if (seen !== undefined) {
            if (seen.has(d.node)) continue;
            seen.add(d.node);
          }
          const t = target(d, env);
          const skipRef = t !== undefined;
          applySelectors(segment.selectors, d, undefined, env, out, true, skipRef);
          if (t !== undefined) stack.push(t); // after what is written here
          pushDescendants(stack, d, skipRef);
        }
      } else {
        applySelectors(segment.selectors, item, undefined, env, out);
      }
    }
    items = out;
  }
  return items;
}

/** `kids`: the children to select from; by default all of them, seen through references. */
function applySelectors(selectors: readonly Selector[], item: Item, kids: readonly Item[] | undefined, env: Env, out: Item[], localOnly = false, skipRef = false): void {
  for (const sel of selectors) {
    if (sel.kind === "name") {
      if (localOnly) {
        if (!(skipRef && sel.name === "$ref") && item.node.kind === "object")
          for (const e of item.node.entries) if (e.key === sel.name) out.push(child(item, e.value, e.key));
        continue;
      }
      const e = getEntry(item.node, sel.name);
      if (e !== undefined) out.push(child(item, e.value, e.key));
      else if (kids === undefined) {
        const t = target(item, env);
        const te = t && getEntry(t.node, sel.name);
        if (t !== undefined && te !== undefined) out.push(child(t, te.value, te.key));
      }
      continue;
    }
    if (sel.kind === "wildcard") {
      if (kids !== undefined) for (const c of kids) out.push(c);
      else if (localOnly) forEachWritten(item, skipRef, (c) => out.push(c));
      else for (const c of children(item, env)) out.push(c);
      continue;
    }
    if (sel.kind === "filter") {
      const add = (c: Item) => { if (test(sel.expr, env, c)) out.push(c); };
      if (kids !== undefined) for (const c of kids) add(c);
      else if (localOnly) forEachWritten(item, skipRef, add);
      else for (const c of children(item, env)) add(c);
      continue;
    }
    const arr = kids === undefined && !localOnly ? (target(item, env) ?? item) : item;
    const n = arr.node;
    if (n.kind !== "array") continue;
    const len = n.items.length;
    const pick = (i: number) => out.push(child(arr, n.items[i]!, i));
    if (sel.kind === "index") {
      const i = sel.index < 0 ? len + sel.index : sel.index;
      if (i >= 0 && i < len) pick(i);
      continue;
    }
    const step = sel.step ?? 1;
    if (step === 0) continue;
    const norm = (i: number) => (i >= 0 ? i : len + i);
    if (step > 0) {
      const lower = Math.min(Math.max(norm(sel.start ?? 0), 0), len);
      const upper = Math.min(Math.max(norm(sel.end ?? len), 0), len);
      for (let i = lower; i < upper; i += step) pick(i);
    } else {
      const upper = Math.min(Math.max(norm(sel.start ?? len - 1), -1), len - 1);
      const lower = Math.min(Math.max(sel.end === undefined ? -1 : norm(sel.end), -1), len - 1);
      for (let i = upper; lower < i; i += step) pick(i);
    }
  }
}

// ---------------------------------------------------------------------------
// Filter expressions

function test(e: LogicalExpr, env: Env, current: Item): boolean {
  switch (e.kind) {
    case "or":
      return e.items.some((x) => test(x, env, current));
    case "and":
      return e.items.every((x) => test(x, env, current));
    case "not":
      return !test(e.expr, env, current);
    case "test":
      if (e.target.kind === "query") return run(e.target, env, current).length > 0;
      return truthyCall(e.target, env, current);
    case "compare":
      return compare(e.op, comparable(e.left, env, current), comparable(e.right, env, current));
  }
}

function comparable(c: Comparable, env: Env, current: Item): Value {
  switch (c.kind) {
    case "literal":
      return scalar(c.value);
    case "query": {
      const r = run(c, env, current);
      return r.length === 1 ? r[0]!.node : NOTHING;
    }
    case "call":
      return callValue(c, env, current);
  }
}

function argValue(a: FunctionArg, env: Env, current: Item): Value {
  if (a.kind === "literal" || a.kind === "query" || a.kind === "call") return comparable(a, env, current);
  return NOTHING; // logical expressions are never ValueType (rejected at parse time)
}

function argNodes(a: FunctionArg, env: Env, current: Item): Item[] {
  return a.kind === "query" ? run(a, env, current) : [];
}

function callValue(c: FunctionCall, env: Env, current: Item): Value {
  switch (c.name) {
    case "length": {
      const v = argValue(c.args[0]!, env, current);
      if (v === NOTHING) return NOTHING;
      if (v.kind === "scalar") {
        if (typeof v.value !== "string") return NOTHING;
        let n = 0;
        for (const _ of v.value) n++;
        return scalar(n);
      }
      if (v.kind === "array") return scalar(v.items.length);
      return scalar(new Set(v.entries.map((e) => e.key)).size);
    }
    case "count":
      return scalar(argNodes(c.args[0]!, env, current).length);
    case "value": {
      const nodes = argNodes(c.args[0]!, env, current);
      return nodes.length === 1 ? nodes[0]!.node : NOTHING;
    }
    case "key": {
      const nodes = argNodes(c.args[0]!, env, current);
      const key = nodes.length === 1 ? nodes[0]!.key : undefined;
      return key === undefined ? NOTHING : scalar(key);
    }
    case "type": {
      const nodes = argNodes(c.args[0]!, env, current);
      if (nodes.length !== 1) return NOTHING;
      const n = (target(nodes[0]!, env) ?? nodes[0]!).node;
      return scalar(n.kind !== "scalar" ? n.kind : n.value === null ? "null" : typeof n.value);
    }
    default:
      return NOTHING; // match/search are LogicalType (rejected as values at parse time)
  }
}

function truthyCall(c: FunctionCall, env: Env, current: Item): boolean {
  if (FUNCTIONS[c.name].result === "nodes") return false; // no built-in NodesType functions
  if (c.name !== "match" && c.name !== "search") return false;
  const s = argValue(c.args[0]!, env, current);
  const p = argValue(c.args[1]!, env, current);
  if (s === NOTHING || p === NOTHING || s.kind !== "scalar" || p.kind !== "scalar") return false;
  if (typeof s.value !== "string" || typeof p.value !== "string") return false;
  const re = iRegexp(p.value, c.name);
  return re !== undefined && surely(re, s.value, env.steps);
}

// ---------------------------------------------------------------------------
// Comparison (§2.3.5.2.2)

function compare(op: ComparisonOp, a: Value, b: Value): boolean {
  switch (op) {
    case "==":
      return equal(a, b);
    case "!=":
      return !equal(a, b);
    case "<":
      return less(a, b);
    case "<=":
      return less(a, b) || equal(a, b);
    case ">":
      return less(b, a);
    case ">=":
      return less(b, a) || equal(a, b);
  }
}

function equal(a: Value, b: Value): boolean {
  if (a === NOTHING || b === NOTHING) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "scalar") return a.value === (b as ScalarNode).value;
  if (a.kind === "array") {
    const bi = (b as typeof a).items;
    return a.items.length === bi.length && a.items.every((x, i) => equal(x, bi[i]!));
  }
  const bo = b as typeof a;
  const am = uniqueMembers(a);
  const bm = uniqueMembers(bo);
  if (am.size !== bm.size) return false;
  for (const [k, v] of am) {
    const w = bm.get(k);
    if (w === undefined || !equal(v, w)) return false;
  }
  return true;
}

function uniqueMembers(n: Node & { kind: "object" }): Map<string, Node> {
  const m = new Map<string, Node>();
  for (const e of n.entries) if (!m.has(e.key)) m.set(e.key, e.value);
  return m;
}

function less(a: Value, b: Value): boolean {
  if (a === NOTHING || b === NOTHING || a.kind !== "scalar" || b.kind !== "scalar") return false;
  if (typeof a.value === "number" && typeof b.value === "number") return a.value < b.value;
  if (typeof a.value === "string" && typeof b.value === "string") return codePointCompare(a.value, b.value) < 0;
  return false;
}

/** Compare by Unicode scalar values (not UTF-16 code units). */
function codePointCompare(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    if (x > 0xffff) i++;
  }
  return a.length - b.length;
}
