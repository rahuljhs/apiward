import type { ApiGraph, FormatPack, Target } from "./format.ts";
import { at, decodePointer, encodePointer, type Document, type Node, type PointerSegment } from "./model.ts";

/**
 * How a definition is reached: from an operation, through each reference, to the definition that a finding or a change
 * is in. The format pack lists the references and the operations, and everything here takes time in proportion to them:
 * thousands of operations can share a schema, and thousands of schemas can refer to each other.
 */

/** A place in a file. The URI is written like that of the finding or change itself. */
export interface TracePlace {
  readonly uri: string;
  readonly pointer: string;
}

/** One reference. The place is that of the reference itself, so its pointer ends in `/$ref`, for example. */
export interface TraceHop extends TracePlace {
  /** The definition that it leads to. */
  readonly to: TracePlace;
}

/** An operation that leads to the definition. */
export interface TraceUse extends TracePlace {
  /** Such as "GET /orders". */
  readonly name: string;
  /** The references in order, along a shortest way. Empty if it is written in the operation itself. */
  readonly hops: readonly TraceHop[];
}

export interface Trace {
  /** The closest ones first. */
  readonly uses: readonly TraceUse[];
  /** How many other operations lead there too. */
  readonly more?: number;
  /** Set if there are so many operations and references that not all were counted. */
  readonly atLeast?: true;
  /** The definition refers to itself, directly or through others: this reference leads back to it. */
  readonly cycle?: TraceHop;
}

/** A node on the way down from the root of a document, or from what a reference leads to. */
export interface Step {
  readonly node: Node;
  readonly key: PointerSegment;
  /** Missing for the first one. */
  readonly up?: Step;
}

export interface Reference {
  /** Where the first step is: the root of a document, or the target of another reference. */
  readonly start: Pick<Target, "doc" | "pointer">;
  /** The object that has the reference, or what is around the alias. */
  readonly at: Step;
  /** The way from that object to the reference. Undefined if it is no reference, but the same node in another place (a YAML alias). */
  readonly path: readonly PointerSegment[] | undefined;
  readonly to: Target;
}

/** Which data flows through a part of an operation. */
export type Flow = "input" | "output";

/** What an API is used through: an operation, or a path with what isn't part of its operations. */
export interface ApiUse {
  readonly name: string;
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  /** The references from there to its parts, such as that of a path item in another file. */
  readonly through: readonly TraceHopSource[];
  /** With a flow: only what is sent, or only what is received. */
  readonly parts: readonly { readonly target: Target; readonly flows: readonly (Flow | undefined)[] }[];
  /** What is inside the parts belongs to other uses. */
  readonly alone?: true;
}

export interface TraceHopSource {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  readonly to: Target;
}

/** What a format pack finds for traces. */
export interface ApiReferences {
  readonly uses: readonly ApiUse[];
  readonly references: readonly Reference[];
  /** There are more uses, which are too many to list. */
  readonly incomplete?: true;
}

/** The operations that are listed for a definition. The others are counted. */
export const MOST_USES = 3;
/** References from an operation to a definition. Operations that are further away are only counted. */
export const MOST_HOPS = 50;
/** Characters of all traces of one check or comparison, about as they are in the output. With more, operations are only counted. */
export const MOST_TRACES = 20_000_000;
/** Steps to count operations: 32 of them take one for each definition and reference. */
const MOST_COUNTING = 100_000_000;
/** Steps to find the ways from operations that a change names. */
const MOST_SEARCHING = 2_000_000;

/** A definition: a node that a reference leads to, or a part of an operation. */
interface Definition {
  readonly target: Target;
  /** The closest one around it. */
  around: Definition | undefined;
  /** The definitions inside it. */
  readonly inside: Definition[];
  readonly out: Edge[];
  /** Those in a circle have the same number. A definition only leads to lower ones. */
  circle: number;
}

interface Edge {
  readonly from: Definition;
  readonly to: Definition;
  readonly reference: Reference;
}

/** One way to a definition. */
interface Way {
  readonly use: ApiUse;
  readonly hops: number;
  /** The last reference, and the way to the definition that has it. */
  readonly last?: { readonly edge: Edge; readonly before: Way };
}

/** The ways from all operations, or from the parts of them with one flow. */
interface Reached {
  readonly closest: ReadonlyMap<Definition, readonly Way[]>;
  readonly count: (d: Definition) => number;
  readonly complete: boolean;
}

export interface TraceQuestion {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
  /** Only operations where it is part of what is sent, or received, if there are any. */
  readonly flow?: Flow | undefined;
  /** The names of the operations that it is about, if there are any. */
  readonly names?: readonly string[];
}

export class Tracer {
  private readonly uses: readonly ApiUse[];
  private readonly incomplete: boolean;
  private readonly uriOf: (doc: Document) => string;
  private readonly definitions = new Map<Node, Definition>();
  private readonly circles: number;
  /** For definitions in a circle: a reference in the circle that leads back to it. */
  private readonly back = new Map<Definition, Edge>();
  private readonly reached = new Map<Flow | undefined, Reached>();
  private byName: Map<string, ApiUse> | undefined;
  private readonly ways = new Map<string, ReadonlyMap<Definition, Way>>();
  private searching = 0;
  private size = 0;

  /** Undefined if the format has no references. `uriOf` says how to write the address of a file. */
  static for(graph: ApiGraph, pack: FormatPack, version: string, uriOf: (doc: Document) => string): Tracer | undefined {
    const found = pack.references?.(graph, version);
    return found === undefined ? undefined : new Tracer(found, uriOf);
  }

  constructor({ uses, references, incomplete }: ApiReferences, uriOf: (doc: Document) => string) {
    this.uses = uses;
    this.incomplete = incomplete === true;
    this.uriOf = uriOf;
    for (const r of references) this.define(r.to);
    for (const u of uses) for (const p of u.parts) this.define(p.target);
    for (const d of this.definitions.values()) {
      d.around = this.around(d.target.doc, d.target.pointer, d.target.node);
      d.around?.inside.push(d);
    }
    const known = new Map<Step, Definition | undefined>();
    const edges: Edge[] = [];
    for (const reference of references) {
      const from = this.holder(reference.at, known);
      if (from === undefined) continue; // in a component that nothing refers to
      const edge = { from, to: this.definitions.get(reference.to.node) as Definition, reference };
      from.out.push(edge);
      edges.push(edge);
    }
    this.circles = findCircles([...this.definitions.values()]);
    for (const e of edges) if (e.from.circle === e.to.circle && e.reference.path !== undefined && !this.back.has(e.to)) this.back.set(e.to, e);
  }

  /** How a place is reached. Undefined if no operation leads to it. */
  trace(q: TraceQuestion): Trace | undefined {
    const d = this.around(q.doc, q.pointer);
    if (d === undefined) return undefined;
    let reached = this.reachedBy(q.flow);
    if (q.flow !== undefined && reached.count(d) === 0) reached = this.reachedBy(undefined);
    const count = reached.count(d);
    const closest = reached.closest.get(d) ?? [];
    const named = this.namedWays(d, q, closest);
    const all = named.length > 0 ? named : closest;
    if (count === 0 && all.length === 0) return undefined;
    const uses: TraceUse[] = [];
    for (const way of all) {
      const use = this.written(way);
      if (!this.fits(use.hops.reduce((sum, h) => sum + sizeOf(h), AROUND + use.name.length + lengthOf(use)))) break;
      uses.push(use);
    }
    const more = Math.max(count, all.length) - uses.length;
    const cycle = this.cycleOf(d);
    return { uses, ...(more > 0 ? { more } : {}), ...(reached.complete ? {} : { atLeast: true }), ...(cycle !== undefined && this.fits(sizeOf(cycle)) ? { cycle } : {}) };
  }

  private fits(size: number): boolean {
    this.size += size;
    return this.size <= MOST_TRACES;
  }

  private define(target: Target): void {
    if (!this.definitions.has(target.node)) this.definitions.set(target.node, { target, around: undefined, inside: [], out: [], circle: -1 });
  }

  /** The closest definition on the way to a place; not the one of `except`. */
  private around(doc: Document, pointer: readonly PointerSegment[], except?: Node): Definition | undefined {
    let node: Node | undefined = doc.root;
    let found: Definition | undefined;
    for (let i = 0; node !== undefined && node !== except; i++) {
      found = this.definitions.get(node) ?? found;
      if (i === pointer.length) break;
      node = at(node, [pointer[i] as PointerSegment]);
    }
    return found;
  }

  /** The same for a place that is known by its steps, which many places share. */
  private holder(start: Step, known: Map<Step, Definition | undefined>): Definition | undefined {
    const passed: Step[] = [];
    let found: Definition | undefined;
    for (let s: Step | undefined = start; s !== undefined; s = s.up) {
      if (known.has(s)) {
        found = known.get(s);
        break;
      }
      passed.push(s);
      found = this.definitions.get(s.node);
      if (found !== undefined) break;
    }
    for (const s of passed) known.set(s, found);
    return found;
  }

  private reachedBy(flow: Flow | undefined): Reached {
    let known = this.reached.get(flow);
    if (known === undefined) this.reached.set(flow, (known = this.reach(flow)));
    return known;
  }

  private partsOf(use: ApiUse, flow: Flow | undefined): Definition[] {
    return use.parts.flatMap((p) => (p.flows.includes(flow) ? [this.definitions.get(p.target.node) as Definition] : []));
  }

  /**
   * The closest operations of every definition, in one search from all of them. Each definition passes on only the ones
   * it lists: another one that it knows is further away from everything behind it too.
   */
  private reach(flow: Flow | undefined): Reached {
    const closest = new Map<Definition, Way[]>();
    /** False if it is there already, or there are enough. */
    const add = (d: Definition, way: Way): boolean => {
      const ways = closest.get(d);
      if (ways === undefined) closest.set(d, [way]);
      else if (ways.length === MOST_USES || ways.some((w) => w.use === way.use)) return false;
      else ways.push(way);
      return true;
    };
    // By the number of references, then in the order of the operations
    const levels: { readonly d: Definition; readonly way: Way }[][] = Array.from({ length: MOST_HOPS + 1 }, () => []);
    const alone: Way[] = [];
    for (const use of this.uses) {
      const way = { use, hops: use.through.length };
      if (use.alone) alone.push(way);
      else for (const d of this.partsOf(use, flow)) levels[way.hops]?.push({ d, way });
    }
    const order = new Map(this.uses.map((u, i) => [u, i]));
    const place = (w: Way) => order.get(w.use) as number;
    for (const [hops, level] of levels.entries()) {
      level.sort((a, b) => place(a.way) - place(b.way));
      for (const { d, way } of level) spread(d, (x) => add(x, way), (edge) => levels[hops + 1]?.push({ d: edge.to, way: { use: way.use, hops: hops + 1, last: { edge, before: way } } }));
    }
    const others = new Map<Definition, number>();
    for (const way of alone) {
      for (const d of this.partsOf(way.use, flow)) {
        others.set(d, (others.get(d) ?? 0) + 1);
        add(d, way);
      }
    }
    const { counts, complete } = this.countUses(flow);
    return { closest, count: (d) => (counts[d.circle] as number) + (others.get(d) ?? 0), complete: complete && !this.incomplete };
  }

  /** How many operations lead to each circle (a definition that isn't in one is a circle of its own), 32 operations at a time. */
  private countUses(flow: Flow | undefined): { readonly counts: Uint32Array; readonly complete: boolean } {
    const counts = new Uint32Array(this.circles);
    const uses = this.uses.filter((u) => !u.alone);
    // Each circle comes after all that lead to it
    const links: number[] = [];
    for (const d of [...this.definitions.values()].sort((a, b) => b.circle - a.circle)) {
      const to = new Set([...d.inside, ...d.out.map((e) => e.to)].map((x) => x.circle));
      for (const c of to) if (c !== d.circle) links.push(d.circle, c);
    }
    const [from, to] = [0, 1].map((side) => Uint32Array.from({ length: links.length / 2 }, (_, i) => links[2 * i + side] as number)) as [Uint32Array, Uint32Array];
    const blocks = Math.ceil(uses.length / 32);
    const affordable = Math.max(1, Math.floor(MOST_COUNTING / (from.length + this.circles + 1)));
    const reached = new Uint32Array(this.circles);
    for (let b = 0; b < Math.min(blocks, affordable); b++) {
      reached.fill(0);
      for (const [i, use] of uses.slice(b * 32, (b + 1) * 32).entries()) for (const d of this.partsOf(use, flow)) reached[d.circle] = (reached[d.circle] as number) | (1 << i);
      for (let i = 0; i < from.length; i++) reached[to[i] as number] = (reached[to[i] as number] as number) | (reached[from[i] as number] as number);
      for (let c = 0; c < reached.length; c++) counts[c] = (counts[c] as number) + bits(reached[c] as number);
    }
    return { counts, complete: blocks <= affordable };
  }

  /** The closest ways from the operations that a change is about. */
  private namedWays(d: Definition, { names = [], flow }: TraceQuestion, closest: readonly Way[]): Way[] {
    if (names.length === 0) return [];
    if (this.byName === undefined) {
      this.byName = new Map();
      for (const u of this.uses) if (!this.byName.has(u.name)) this.byName.set(u.name, u);
    }
    const named = new Set(names.flatMap((name) => this.byName?.get(name) ?? []));
    // Mostly the closest ones of all operations are among them, and then nothing is closer
    const out = closest.filter((w) => named.has(w.use));
    if (out.length === MOST_USES || out.length === named.size) return out;
    for (const { use } of out) named.delete(use);
    for (const use of named) {
      const way = this.waysFrom(use, flow).get(d) ?? (flow === undefined ? undefined : this.waysFrom(use, undefined).get(d));
      if (way !== undefined) out.push(way);
    }
    return out.sort((a, b) => a.hops - b.hops).slice(0, MOST_USES);
  }

  private waysFrom(use: ApiUse, flow: Flow | undefined): ReadonlyMap<Definition, Way> {
    const key = `${flow ?? ""} ${use.name}`;
    const known = this.ways.get(key);
    if (known !== undefined) return known;
    const found = new Map<Definition, Way>();
    const start: Way = { use, hops: use.through.length };
    let level = this.partsOf(use, flow).map((d) => ({ d, way: start }));
    while (level.length > 0 && this.searching < MOST_SEARCHING) {
      const next: typeof level = [];
      for (const { d, way } of level) {
        spread(
          d,
          (x) => {
            if (found.has(x)) return false;
            this.searching++;
            found.set(x, way);
            return use.alone !== true;
          },
          (edge) => {
            this.searching++;
            if (way.hops < MOST_HOPS && !found.has(edge.to)) next.push({ d: edge.to, way: { use, hops: way.hops + 1, last: { edge, before: way } } });
          },
        );
      }
      level = next;
    }
    this.ways.set(key, found);
    return found;
  }

  /** The reference that closes the circle that a definition is in. It can also lead to one around it. */
  private cycleOf(d: Definition): TraceHop | undefined {
    for (let x: Definition | undefined = d; x !== undefined && x.circle === d.circle; x = x.around) {
      const edge = this.back.get(x);
      if (edge !== undefined) return this.hop(edge);
    }
    return undefined;
  }

  private readonly hops = new Map<Edge, TraceHop>();

  private hop(edge: Edge): TraceHop {
    let known = this.hops.get(edge);
    if (known === undefined) {
      const { start, at: holder, path = [], to } = edge.reference;
      this.hops.set(edge, (known = this.hopFrom({ doc: start.doc, pointer: [...start.pointer, ...keysTo(holder), ...path], to })));
    }
    return known;
  }

  private hopFrom({ doc, pointer, to }: TraceHopSource): TraceHop {
    return { ...this.place(doc, pointer), to: this.place(to.doc, to.pointer) };
  }

  private place(doc: Document, pointer: readonly PointerSegment[]): TracePlace {
    return { uri: this.uriOf(doc), pointer: encodePointer(pointer) };
  }

  private written(way: Way): TraceUse {
    const { use } = way;
    const hops: TraceHop[] = [];
    for (let w: Way = way; w.last !== undefined; w = w.last.before) hops.push(this.hop(w.last.edge));
    return { name: use.name, ...this.place(use.doc, use.pointer), hops: [...use.through.map((h) => this.hopFrom(h)), ...hops.reverse()] };
  }
}

/** Without the operations and references that have a name for which `isSecret`. Such operations are counted. */
export function withoutNames({ uses, more = 0, cycle, ...rest }: Trace, isSecret: (name: string) => boolean): Trace {
  const has = ({ pointer }: TracePlace) => (decodePointer(pointer) ?? []).some((key) => typeof key === "string" && isSecret(key));
  const hopHas = (h: TraceHop) => has(h) || has(h.to);
  const shown = uses.filter((u) => !isSecret(u.name) && !has(u) && !u.hops.some(hopHas));
  const others = more + uses.length - shown.length;
  return { uses: shown, ...(others > 0 ? { more: others } : {}), ...rest, ...(cycle !== undefined && !hopHas(cycle) ? { cycle } : {}) };
}

/** The keys that lead from the first step to this one. */
export function keysTo(step: Step): PointerSegment[] {
  const keys: PointerSegment[] = [];
  for (let s = step; s.up !== undefined; s = s.up) keys.push(s.key);
  return keys.reverse();
}

const lengthOf = (p: TracePlace) => p.uri.length + p.pointer.length;
/** What the output has around a reference: names and spaces. */
const AROUND = 200;
const sizeOf = (h: TraceHop) => AROUND + lengthOf(h) + lengthOf(h.to);

/** Goes to a definition and all that are inside it, also through aliases, as long as `enter` agrees, and says which references they have. */
function spread(start: Definition, enter: (d: Definition) => boolean, refer: (edge: Edge) => void): void {
  const open = [start];
  for (let d = open.pop(); d !== undefined; d = open.pop()) {
    if (!enter(d)) continue;
    for (const e of d.out) {
      if (e.reference.path === undefined) open.push(e.to);
      else refer(e);
    }
    for (let i = d.inside.length - 1; i >= 0; i--) open.push(d.inside[i] as Definition);
  }
}

function bits(n: number): number {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** Numbers the circles of definitions that lead to each other, so that each only leads to lower numbers (Tarjan). Returns how many there are. */
function findCircles(definitions: readonly Definition[]): number {
  let circles = 0;
  let time = 0;
  const entered = new Map<Definition, number>();
  const lowest = new Map<Definition, number>();
  const open: Definition[] = [];
  const next = (d: Definition, i: number) => (i < d.inside.length ? d.inside[i] : d.out[i - d.inside.length]?.to);
  for (const root of definitions) {
    if (entered.has(root)) continue;
    const calls = [{ d: root, i: 0 }];
    for (let c = calls.at(-1); c !== undefined; c = calls.at(-1)) {
      const { d } = c;
      if (c.i === 0) {
        entered.set(d, time);
        lowest.set(d, time++);
        open.push(d);
      }
      const to = next(d, c.i++);
      if (to !== undefined) {
        if (!entered.has(to)) calls.push({ d: to, i: 0 });
        else if (to.circle === -1) lowest.set(d, Math.min(lowest.get(d) as number, entered.get(to) as number));
        continue;
      }
      calls.pop();
      const up = calls.at(-1)?.d;
      if (up !== undefined) lowest.set(up, Math.min(lowest.get(up) as number, lowest.get(d) as number));
      if (lowest.get(d) !== entered.get(d)) continue;
      for (let x = open.pop(); x !== undefined; x = x === d ? undefined : open.pop()) x.circle = circles;
      circles++;
    }
  }
  return circles;
}
