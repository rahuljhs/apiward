import type { ApiGraph } from "../format.ts";
import type { Document, Entry, Node, PointerSegment } from "../model.ts";

/** A node together with where it is: what diff code passes around. */
export interface Located {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly node: Node;
}

export interface Matched<T> {
  readonly removed: T[];
  readonly added: T[];
  readonly matched: [before: T, after: T][];
}

/**
 * Match two lists by a key. The first item with a key wins on each side;
 * order follows `before`, then the additions in `after` order.
 */
export function matchBy<T>(before: readonly T[], after: readonly T[], key: (item: T) => string): Matched<T> {
  const afterByKey = new Map<string, T>();
  for (const a of after) {
    const k = key(a);
    if (!afterByKey.has(k)) afterByKey.set(k, a);
  }
  const seen = new Set<string>();
  const removed: T[] = [];
  const matched: [T, T][] = [];
  for (const b of before) {
    const k = key(b);
    if (seen.has(k)) continue;
    seen.add(k);
    const a = afterByKey.get(k);
    if (a === undefined) removed.push(b);
    else matched.push([b, a]);
  }
  const added: T[] = [];
  for (const [k, a] of afterByKey) if (!seen.has(k)) added.push(a);
  return { removed, added, matched };
}

/** Match the entries of two object nodes by key (or by a derived key). */
export function matchEntries(
  before: Node | undefined,
  after: Node | undefined,
  key: (entry: Entry) => string = (e) => e.key,
): Matched<Entry> {
  const b = before?.kind === "object" ? before.entries : [];
  const a = after?.kind === "object" ? after.entries : [];
  return matchBy(b, a, key);
}

/**
 * Follow reference chains (`refOf` says whether a node is a reference) to the
 * node they point at. Stops at unresolvable references and after 64 hops.
 */
export function deref(
  graph: ApiGraph,
  loc: Located,
  refOf: (node: Node) => string | undefined,
): Located {
  let current = loc;
  for (let hops = 0; hops < 64; hops++) {
    const ref = refOf(current.node);
    if (ref === undefined) return current;
    const target = graph.resolve(current.doc, ref, current.node);
    if (target === undefined) return current;
    current = target;
  }
  return current;
}

/**
 * Cycle guard for walking two trees in parallel: each (before, after, tag)
 * triple is entered once. `tag` separates walks that must not share state,
 * e.g. the input and output direction.
 */
export class PairGuard {
  private readonly seen = new WeakMap<Node, WeakMap<Node, Set<string>>>();

  /** True the first time the pair is entered. */
  enter(before: Node, after: Node, tag = ""): boolean {
    let inner = this.seen.get(before);
    if (inner === undefined) this.seen.set(before, (inner = new WeakMap()));
    let tags = inner.get(after);
    if (tags === undefined) inner.set(after, (tags = new Set()));
    if (tags.has(tag)) return false;
    tags.add(tag);
    return true;
  }
}

/** Memo table keyed by a pair of nodes plus a tag. */
export class PairMemo<V> {
  private readonly table = new WeakMap<Node, WeakMap<Node, Map<string, V>>>();

  get(before: Node, after: Node, tag = ""): V | undefined {
    return this.table.get(before)?.get(after)?.get(tag);
  }

  set(before: Node, after: Node, tag: string, value: V): void {
    let inner = this.table.get(before);
    if (inner === undefined) this.table.set(before, (inner = new WeakMap()));
    let byTag = inner.get(after);
    if (byTag === undefined) inner.set(after, (byTag = new Map()));
    byTag.set(tag, value);
  }
}
