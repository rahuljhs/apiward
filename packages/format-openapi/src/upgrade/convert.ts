import { get, isString, rewrite, type ApiGraph, type Document, type Entry, type Node, type ObjectNode, type Plan, type PlanEntry, type PointerSegment, type SemanticTypeTree } from "@apiward/engine";
import { fragmentToPointer, isRemote, isUnchecked, splitRef } from "../assemble.ts";
import type { Family } from "../types.ts";
import { meantFamily, writtenVersion } from "../version.ts";

/** Something a person should look at after an upgrade. */
export interface UpgradeNote {
  /** Notes with the same text are about the same thing in several places. */
  readonly text: string;
  readonly uri: string;
  /** What it is about, in the document as it is after this step. */
  readonly pointer: readonly PointerSegment[];
}

export interface UpgradedFile {
  readonly uri: string;
  readonly before: string;
  readonly after: string;
  /** False if its comments couldn't be kept. */
  readonly kept: boolean;
}

/**
 * What a step does with an object of each type: its new entries, or undefined to keep it.
 * Types are those of the version that is upgraded.
 */
export type Conversions = Readonly<Record<string, (node: ObjectNode, c: Conversion) => readonly PlanEntry[] | undefined>>;

export const made = (value: unknown, flow = false): Plan => ({ make: "value", value, ...(flow && { flow }) });
export const objectOf = (entries: readonly PlanEntry[], like?: Node): Plan => ({ make: "object", entries, like });

/** One step from a version to the next, for all files of an API. */
export class Conversion {
  readonly graph: ApiGraph;
  readonly notes: UpgradeNote[] = [];
  /** Where the children of an object are after the upgrade, if not under the same key. */
  readonly moves = new Map<Node, (key: PointerSegment) => readonly PointerSegment[]>();
  private readonly tree: SemanticTypeTree;
  private readonly family: Family | undefined;
  /** The type of every object that is used, and its document. */
  private readonly types = new Map<Node, { readonly type: string; readonly doc: Document; readonly pointer: readonly PointerSegment[] }>();
  private readonly plans = new Map<Node, Plan>();
  private readonly conversions: Conversions;

  constructor(graph: ApiGraph, tree: SemanticTypeTree, family: Family, conversions: Conversions) {
    this.graph = graph;
    this.tree = tree;
    this.family = family;
    this.conversions = conversions;
    if (graph.entry !== undefined) this.visit(graph.entry, graph.entry.root, tree.root, []);
    // Parts of a referenced document that nothing uses yet are upgraded with it
    for (const doc of graph.documents.values()) {
      if (!this.isOwn(doc)) continue;
      this.extensions(doc, doc.root);
      if (["openapi", "swagger", "components"].some((k) => get(doc.root, k) !== undefined)) this.visit(doc, doc.root, tree.root, []);
    }
  }

  /** Objects of a type, such as "Schema". */
  *all(type: string): Generator<ObjectNode> {
    for (const [node, t] of this.types) if (t.type === type && node.kind === "object" && this.isOwn(t.doc)) yield node;
  }

  /** The document that an object is written in. */
  documentOf(node: Node): Document | undefined {
    return this.types.get(node)?.doc;
  }

  files(): UpgradedFile[] {
    for (const node of this.remote) this.note(REMOTE, node);
    const out: UpgradedFile[] = [];
    for (const doc of this.graph.documents.values()) {
      if (!this.isOwn(doc)) continue;
      const plan = this.convert(doc.root);
      if (plan === doc.root) continue;
      const { text, kept } = rewrite(doc, plan);
      if (text !== doc.text) out.push({ uri: doc.uri, before: doc.text, after: text, kept });
    }
    return out;
  }

  /** The node as it is after this step. The same node if nothing in it changes. */
  convert(node: Node): Plan {
    if (node.kind === "scalar") return node;
    const known = this.plans.get(node);
    if (known !== undefined) return known;
    const plan = this.plan(node);
    this.plans.set(node, plan);
    return plan;
  }

  /** An entry with its value converted. */
  entry(e: Entry): PlanEntry {
    return { key: e.key, value: e.key === "$ref" && isString(e.value) ? this.reference(e.value) : this.convert(e.value), source: e };
  }

  /** Something to look at in an object, or in one of its entries if that is still there. */
  note(text: string, node: Node, key?: string): void {
    const at = this.types.get(node);
    if (at !== undefined) this.notes.push({ text, uri: at.doc.uri, pointer: this.relocate(at.doc, key === undefined ? at.pointer : [...at.pointer, key]) });
  }

  /** Where this step puts a place of a document. */
  relocate(doc: Document, pointer: readonly PointerSegment[]): readonly PointerSegment[] {
    let node: Node | undefined = doc.root;
    const path: PointerSegment[] = [];
    for (const key of pointer) {
      path.push(...((node === undefined ? undefined : this.moves.get(node)?.(key)) ?? [key]));
      node = node?.kind === "object" ? get(node, String(key)) : node?.kind === "array" ? node.items[Number(key)] : undefined;
    }
    return path;
  }

  private readonly targets = new Map<Node, Node | undefined>();

  /** The object itself, or what its `$ref`s lead to; undefined if that is nothing, or a circle. */
  target(node: Node): Node | undefined {
    const passed = new Set<Node>();
    let at: Node | undefined = node;
    let doc = this.types.get(node)?.doc;
    if (doc === undefined) return undefined;
    while (at !== undefined) {
      if (this.targets.has(at)) {
        at = this.targets.get(at);
        break;
      }
      const ref = get(at, "$ref");
      if (!isString(ref)) break;
      if (passed.has(at) || doc === undefined) at = undefined;
      else {
        passed.add(at);
        const t = this.graph.resolve(doc, ref.value, ref);
        at = t?.node;
        doc = t?.doc;
      }
    }
    for (const n of passed) this.targets.set(n, at);
    return at;
  }

  private plan(node: Exclude<Node, { kind: "scalar" }>): Plan {
    if (node.kind === "array") {
      const items = node.items.map((item, index) => ({ value: this.convert(item), source: { array: node, index } }));
      return items.every((x, i) => x.value === node.items[i]) ? node : { make: "array", like: node, items };
    }
    const type = this.types.get(node)?.type;
    const own = type === undefined ? undefined : this.conversions[type]?.(node, this);
    const entries = own ?? node.entries.map((e) => this.entry(e));
    return entries.length === node.entries.length && entries.every((e, i) => e.value === node.entries[i]?.value && e.key === node.entries[i]?.key) ? node : objectOf(entries, node);
  }

  /** A `$ref` whose target has moved inside its document. */
  private reference(value: Node & { value: string }): Plan {
    const from = this.refs.get(value);
    if (from === undefined) return value;
    const { uriPart, fragment } = splitRef(value.value);
    const pointer = fragmentToPointer(fragment);
    const target = this.graph.resolve(from, value.value, value);
    if (pointer === undefined || target === undefined || !this.isOwn(target.doc)) return value;
    if (pointer.length !== target.pointer.length) return value; // it starts at an `$id`, which moves with it
    const path = this.relocate(target.doc, target.pointer);
    if (path.length === target.pointer.length && path.every((s, i) => s === target.pointer[i])) return value;
    return made(`${uriPart}#${path.map((s) => `/${encodeURIComponent(String(s).replaceAll("~", "~0").replaceAll("/", "~1")).replace(/%(24|2B|40|7B|7D|3A|2C)/g, (m) => (m === "%7B" || m === "%7D" ? m : decodeURIComponent(m)))}`).join("")}`);
  }

  private readonly refs = new Map<Node, Document>();
  private readonly remote: Node[] = [];

  /** Like the walk that checks the rules: it gives every node its type. */
  private visit(doc: Document, root: Node, rootType: string, start: readonly PointerSegment[]): void {
    // A list instead of calls: a chain of references can be longer than the stack
    type Place = readonly [doc: Document, node: Node, type: string, pointer: readonly PointerSegment[]];
    const left: Place[] = [[doc, root, rootType, start]];
    for (let place = left.pop(); place !== undefined; place = left.pop()) {
      const [doc, node, type, pointer] = place;
      if (node.kind === "scalar" || this.types.has(node)) continue;
      this.types.set(node, { type, doc, pointer });
      const def = this.tree.types[type];
      const next: Place[] = [];
      const ref = get(node, "$ref");
      if (isString(ref)) {
        this.refs.set(ref, doc);
        const target = this.graph.resolve(doc, ref.value, ref);
        if (target !== undefined) next.push([target.doc, target.node, type, target.pointer]);
        else if (isUnchecked(this.graph, doc, splitRef(ref.value).uriPart, ref)) this.remote.push(node);
        // What is beside it is visited as well: in a later version it counts
      }
      if (def !== undefined && node.kind === "array") {
        if (def.items !== undefined) for (const [i, item] of node.items.entries()) next.push([doc, item, def.items, [...pointer, i]]);
      } else if (def !== undefined && node.kind === "object") {
        for (const e of node.entries) {
          const child = def.properties !== undefined && Object.hasOwn(def.properties, e.key) ? def.properties[e.key] : def.keyPattern === undefined || def.keyPattern.test(e.key) ? def.additionalProperties : undefined;
          if (child !== undefined) next.push([doc, e.value, child, [...pointer, e.key]]);
        }
      }
      for (const n of next.reverse()) left.push(n);
    }
  }

  /** References in extensions, such as `x-webhooks`: what they lead to may move too. */
  private extensions(doc: Document, node: Node, inside = false): void {
    if (node.kind === "array") for (const item of node.items) this.extensions(doc, item, inside);
    if (node.kind !== "object") return;
    for (const e of node.entries) {
      if (inside && e.key === "$ref" && isString(e.value)) this.refs.set(e.value, doc);
      else if (!["example", "examples", "default", "enum"].includes(e.key)) this.extensions(doc, e.value, inside || e.key.startsWith("x-"));
    }
  }

  /** Whether this step may change the document. */
  private isOwn(doc: Document): boolean {
    if (isRemote(doc.uri, this.graph.entry?.uri)) return false;
    const v = get(doc.root, "openapi") ?? get(doc.root, "swagger");
    return v?.kind !== "scalar" || v.value === null || meantFamily(writtenVersion(doc) ?? "") === this.family;
  }
}

const REMOTE = "This $ref leads to a remote file, which wasn't upgraded. Make sure that what is there fits the new version";
