import { getEntry, type Node, type PointerSegment, type ScalarNode } from "../model.ts";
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
import { iRegexp } from "./iregexp.ts";

export interface Match {
  readonly node: Node;
  /** Path from the query root: object keys as strings, array indexes as numbers. */
  readonly path: readonly PointerSegment[];
}

/** Persistent path: shared parent links, turned into arrays only for final matches. */
interface PathLink {
  readonly parent: PathLink | null;
  readonly seg: PointerSegment;
}

interface Item {
  readonly node: Node;
  readonly path: PathLink | null;
}

const NOTHING: unique symbol = Symbol("Nothing");
type Value = Node | typeof NOTHING;

const NO_RANGE = { file: "", start: 0, end: 0 } as const;

function scalar(value: string | number | boolean | null): ScalarNode {
  return { kind: "scalar", value, range: NO_RANGE };
}

export function evaluate(query: JsonPathQuery, root: Node): Match[] {
  const items = run(query, root, root, true);
  return items.map((i) => ({ node: i.node, path: toArray(i.path) }));
}

function toArray(link: PathLink | null): PointerSegment[] {
  const out: PointerSegment[] = [];
  for (let l = link; l !== null; l = l.parent) out.push(l.seg);
  return out.reverse();
}

/** Evaluate a query to a nodelist. `track` = whether paths are needed. */
function run(query: JsonPathQuery, root: Node, current: Node, track: boolean): Item[] {
  let items: Item[] = [{ node: query.root === "$" ? root : current, path: null }];
  for (const segment of query.segments) {
    const out: Item[] = [];
    for (const item of items) {
      if (segment.descendant) {
        // Pre-order: the node itself, then its descendants in document order.
        const stack: Item[] = [item];
        while (stack.length > 0) {
          const d = stack.pop() as Item;
          applySelectors(segment.selectors, d, root, out, track);
          const n = d.node;
          if (n.kind === "object") {
            for (let i = n.entries.length - 1; i >= 0; i--) {
              const e = n.entries[i]!;
              stack.push({ node: e.value, path: track ? { parent: d.path, seg: e.key } : null });
            }
          } else if (n.kind === "array") {
            for (let i = n.items.length - 1; i >= 0; i--) {
              stack.push({ node: n.items[i]!, path: track ? { parent: d.path, seg: i } : null });
            }
          }
        }
      } else {
        applySelectors(segment.selectors, item, root, out, track);
      }
    }
    items = out;
  }
  return items;
}

function child(parent: Item, node: Node, seg: PointerSegment, track: boolean): Item {
  return { node, path: track ? { parent: parent.path, seg } : null };
}

function applySelectors(selectors: readonly Selector[], item: Item, root: Node, out: Item[], track: boolean): void {
  const n = item.node;
  for (const sel of selectors) {
    switch (sel.kind) {
      case "name": {
        if (n.kind !== "object") break;
        const e = getEntry(n, sel.name);
        if (e !== undefined) out.push(child(item, e.value, e.key, track));
        break;
      }
      case "wildcard":
        if (n.kind === "object") for (const e of n.entries) out.push(child(item, e.value, e.key, track));
        else if (n.kind === "array") n.items.forEach((v, i) => out.push(child(item, v, i, track)));
        break;
      case "index": {
        if (n.kind !== "array") break;
        const i = sel.index < 0 ? n.items.length + sel.index : sel.index;
        if (i >= 0 && i < n.items.length) out.push(child(item, n.items[i]!, i, track));
        break;
      }
      case "slice": {
        if (n.kind !== "array") break;
        const len = n.items.length;
        const step = sel.step ?? 1;
        if (step === 0) break;
        const norm = (i: number) => (i >= 0 ? i : len + i);
        if (step > 0) {
          const lower = Math.min(Math.max(norm(sel.start ?? 0), 0), len);
          const upper = Math.min(Math.max(norm(sel.end ?? len), 0), len);
          for (let i = lower; i < upper; i += step) out.push(child(item, n.items[i]!, i, track));
        } else {
          const upper = Math.min(Math.max(norm(sel.start ?? len - 1), -1), len - 1);
          const lower = Math.min(Math.max(sel.end === undefined ? -1 : norm(sel.end), -1), len - 1);
          for (let i = upper; lower < i; i += step) out.push(child(item, n.items[i]!, i, track));
        }
        break;
      }
      case "filter":
        if (n.kind === "object") {
          for (const e of n.entries) if (test(sel.expr, root, e.value)) out.push(child(item, e.value, e.key, track));
        } else if (n.kind === "array") {
          n.items.forEach((v, i) => {
            if (test(sel.expr, root, v)) out.push(child(item, v, i, track));
          });
        }
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Filter expressions

function test(e: LogicalExpr, root: Node, current: Node): boolean {
  switch (e.kind) {
    case "or":
      return e.items.some((x) => test(x, root, current));
    case "and":
      return e.items.every((x) => test(x, root, current));
    case "not":
      return !test(e.expr, root, current);
    case "test":
      if (e.target.kind === "query") return run(e.target, root, current, false).length > 0;
      return truthyCall(e.target, root, current);
    case "compare":
      return compare(e.op, comparable(e.left, root, current), comparable(e.right, root, current));
  }
}

function comparable(c: Comparable, root: Node, current: Node): Value {
  switch (c.kind) {
    case "literal":
      return scalar(c.value);
    case "query": {
      const r = run(c, root, current, false);
      return r.length === 1 ? r[0]!.node : NOTHING;
    }
    case "call":
      return callValue(c, root, current);
  }
}

function argValue(a: FunctionArg, root: Node, current: Node): Value {
  if (a.kind === "literal" || a.kind === "query" || a.kind === "call") return comparable(a, root, current);
  return NOTHING; // logical expressions are never ValueType (rejected at parse time)
}

function argNodes(a: FunctionArg, root: Node, current: Node): Item[] {
  return a.kind === "query" ? run(a, root, current, false) : [];
}

function callValue(c: FunctionCall, root: Node, current: Node): Value {
  switch (c.name) {
    case "length": {
      const v = argValue(c.args[0]!, root, current);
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
      return scalar(argNodes(c.args[0]!, root, current).length);
    case "value": {
      const nodes = argNodes(c.args[0]!, root, current);
      return nodes.length === 1 ? nodes[0]!.node : NOTHING;
    }
    default:
      return NOTHING; // match/search are LogicalType (rejected as values at parse time)
  }
}

function truthyCall(c: FunctionCall, root: Node, current: Node): boolean {
  if (FUNCTIONS[c.name].result === "nodes") return false; // no built-in NodesType functions
  if (c.name !== "match" && c.name !== "search") return false;
  const s = argValue(c.args[0]!, root, current);
  const p = argValue(c.args[1]!, root, current);
  if (s === NOTHING || p === NOTHING || s.kind !== "scalar" || p.kind !== "scalar") return false;
  if (typeof s.value !== "string" || typeof p.value !== "string") return false;
  const re = iRegexp(p.value, c.name);
  return re !== undefined && re.test(s.value);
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
