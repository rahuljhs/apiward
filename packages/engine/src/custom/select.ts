import { CONCEPTS, conceptKey, type Concept } from "../format.ts";
import { evaluateAcross, parseJsonPath, patternProblems, queryJsonPath, type JsonPathQuery } from "../jsonpath/index.ts";
import { at, getEntry, type Document, type Node, type PointerSegment } from "../model.ts";
import type { RuleContext, Visit } from "../rules.ts";
import type { Effort } from "../schema/index.ts";
import { surely } from "../schema/match.ts";
import type { Located } from "./types.ts";

/**
 * `given`: an RFC 9535 JSONPath (or a list of them), or a semantic selector.
 *
 * Semantic selectors: `{ type: Operation, method: get }`, `{ type: Parameter, in: query }`,
 * `{ type: Response, key: { match: "^[45]" } }` (the key the node sits under: status code,
 * path, method, name), `{ type: Schema, where: request }`, `{ type: X, parent: Y }`.
 *
 * Extension: a trailing `~` selects the *keys* of the matched members instead of
 * their values (`$.paths[*]~` → each path string), as in Spectral. It is only
 * allowed at the very end of the query.
 *
 * JSONPath, the matched value and each `field` step see through `$ref`s, also
 * into other files, unless the rule sets `resolved: false`; then JSONPath runs on
 * the entry document as written. Semantic selectors always follow `$ref`s,
 * because they ride on the engine's typed walk.
 */
export type Given =
  | { readonly kind: "path"; readonly queries: readonly { readonly ast: JsonPathQuery; readonly keys: boolean; readonly source: string }[] }
  | { readonly kind: "type"; readonly type: string; readonly filters: readonly Filter[] };

export type Filter =
  | { readonly on: "where"; readonly value: "request" | "response" }
  | { readonly on: "parent"; readonly value: string }
  | { readonly on: "key"; readonly values: readonly string[] }
  | { readonly on: "method"; readonly values: readonly string[] }
  | { readonly on: "keyMatch"; readonly re: RegExp }
  | { readonly on: "property"; readonly name: string; readonly values: readonly unknown[] };

const JSONPATH_PLUS = /@property\b|@parentProperty\b|@parent\b|@path\b|@root\b/;

export function parseGiven(raw: unknown): Given | string {
  if (typeof raw === "string" || (Array.isArray(raw) && raw.length > 0 && raw.every((r) => typeof r === "string"))) {
    const sources = typeof raw === "string" ? [raw] : (raw as string[]);
    const queries = [];
    for (const source of sources) {
      let text = source.trim();
      const keys = text.endsWith("~");
      if (keys) text = text.slice(0, -1);
      if (text.includes("~")) return `"${source}": "~" is only allowed at the end of the query (it selects keys)`;
      const plus = JSONPATH_PLUS.exec(text);
      if (plus) {
        return `"${source}": ${plus[0]} is a JSONPath-Plus extension, not RFC 9535 JSONPath; use key(@) or type(@) in a filter, select the parent and use \`field\`, a trailing "~" for keys, or a semantic selector ({ type: … })`;
      }
      const parsed = parseJsonPath(text);
      if ("error" in parsed) return `"${source}" is not valid JSONPath (RFC 9535): ${parsed.error.message} at character ${parsed.error.offset + 1}`;
      const invalid = patternProblems(parsed.ast).find((p) => p.invalid);
      if (invalid !== undefined) return `"${source}": ${invalid.message}`;
      queries.push({ ast: parsed.ast, keys, source });
    }
    return { kind: "path", queries };
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    // { concept: Field } visits a shared concept in every format that maps it (docs/design/rules.md §3a).
    if (o["concept"] !== undefined) {
      if (o["type"] !== undefined) return 'use either "concept" or "type" in a selector, not both';
      if (typeof o["concept"] !== "string" || !(CONCEPTS as readonly string[]).includes(o["concept"])) {
        return `"concept" must be one of: ${CONCEPTS.join(", ")}`;
      }
    } else if (typeof o["type"] !== "string" || o["type"] === "") {
      return 'a semantic selector needs "type" or "concept", e.g. { type: Operation } or { concept: Field }';
    }
    const filters: Filter[] = [];
    for (const [k, v] of Object.entries(o)) {
      if (k === "type" || k === "concept") continue;
      if (k === "where") {
        if (v !== "request" && v !== "response") return '"where" must be "request" or "response"';
        filters.push({ on: "where", value: v });
      } else if (k === "parent") {
        if (typeof v !== "string") return '"parent" must be a type name';
        filters.push({ on: "parent", value: v });
      } else if (k === "key" && typeof v === "object" && v !== null && !Array.isArray(v)) {
        const src = (v as Record<string, unknown>)["match"];
        if (typeof src !== "string" || Object.keys(v).length !== 1) return '"key" must be a key, a list of keys, or { match: "<regex>" }';
        try {
          filters.push({ on: "keyMatch", re: new RegExp(src) });
        } catch (err) {
          return `"key.match" is not a valid regular expression: ${(err as Error).message}`;
        }
      } else if (k === "method" || k === "key") {
        const values = typeof v === "string" ? [v] : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;
        if (values === undefined) return `"${k}" must be a string or a list of strings`;
        filters.push(k === "method" ? { on: "method", values: values.map((x) => x.toLowerCase()) } : { on: "key", values });
      } else {
        if (v !== null && typeof v === "object" && !Array.isArray(v)) return `"${k}" must be a value or a list of values`;
        filters.push({ on: "property", name: k, values: Array.isArray(v) ? v : [v] });
      }
    }
    const type = typeof o["concept"] === "string" ? conceptKey(o["concept"] as Concept) : (o["type"] as string);
    return { kind: "type", type, filters };
  }
  return '"given" must be a JSONPath string, a list of them, or a semantic selector such as { type: Operation }';
}

/** What probably isn't meant in a `given` that works. */
export function givenWarnings(given: Given): string[] {
  return given.kind === "path" ? given.queries.flatMap((q) => patternProblems(q.ast).map((p) => `"${q.source}": ${p.message}`)) : [];
}

/** Whether a semantic-selector visit passes the selector's filters. */
export function passesFilters(filters: readonly Filter[], node: Node, visit: Visit, steps: Effort): boolean {
  for (const f of filters) {
    switch (f.on) {
      case "where": {
        let side: "request" | "response" | undefined;
        if (visit.type === "Parameter" || visit.type === "RequestBody") side = "request";
        else if (visit.type === "Response" || visit.type === "Header") side = "response";
        for (let i = visit.ancestors.length - 1; i >= 0 && side === undefined; i--) {
          const t = visit.ancestors[i]!.type;
          if (t === "RequestBody" || t === "Parameter") side = "request";
          else if (t === "Response" || t === "Header") side = "response";
        }
        if (side !== f.value) return false;
        break;
      }
      case "parent":
        if (visit.parent?.type !== f.value) return false;
        break;
      case "key": {
        const key = visit.parent?.key;
        if (typeof key !== "string" || !f.values.includes(key)) return false;
        break;
      }
      case "method": {
        // Any case: methods are lower-case keys, except under OpenAPI 3.2's additionalOperations
        const key = visit.parent?.key;
        if (typeof key !== "string" || !f.values.includes(key.toLowerCase())) return false;
        break;
      }
      case "keyMatch": {
        const key = visit.parent?.key;
        if (typeof key !== "string" || !surely(f.re, key, steps)) return false;
        break;
      }
      case "property": {
        const v = getEntry(node, f.name)?.value;
        if (v?.kind !== "scalar" || !f.values.includes(v.value)) return false;
        break;
      }
    }
  }
  return true;
}

/** Documents a JSONPath rule runs on: every root of a file-set API, else the entry. */
export function rootsOf(ctx: RuleContext): readonly Document[] {
  const g = ctx.graph;
  return g.roots ?? (g.entry ? [g.entry] : []);
}

const MAX_REF_HOPS = 32;

/** Follow `$ref`s from a located node (bounded, cycle-safe). */
export function resolveLocated(ctx: RuleContext, loc: Located): Located {
  let cur = loc;
  for (let hop = 0; hop < MAX_REF_HOPS && cur.node !== undefined && cur.key === undefined; hop++) {
    const target = ctx.resolve(cur.doc, cur.node);
    if (target === undefined) break;
    cur = { doc: target.doc, pointer: target.pointer, node: target.node, anchor: { pointer: target.pointer, node: target.node } };
  }
  return cur;
}

/**
 * Matches of a JSONPath `given`. With `follow` (rules that don't set
 * `resolved: false`), the query sees through `$ref`s into shared components and
 * other files, and each place is returned once however many references lead to it.
 */
export function selectPath(ctx: RuleContext, doc: Document, q: { ast: JsonPathQuery; keys: boolean }, follow: boolean): Located[] {
  const matches = follow ? evaluateAcross(q.ast, doc, (d, n) => ctx.resolve(d, n)) : queryJsonPath(q.ast, doc.root).map((m) => ({ ...m, doc }));
  const out: Located[] = [];
  const seen = new Map<Node, Set<PointerSegment | undefined>>();
  for (const m of matches) {
    let loc: Located;
    if (q.keys) {
      const key = m.path.at(-1);
      if (key === undefined) continue; // `$~`: the root has no key
      const parentPointer = m.path.slice(0, -1);
      const parent = at(m.doc.root, parentPointer) ?? m.doc.root;
      loc = { doc: m.doc, pointer: m.path, node: m.node, key, anchor: { pointer: parentPointer, node: parent } };
    } else {
      loc = { doc: m.doc, pointer: m.path, node: m.node, anchor: { pointer: m.path, node: m.node } };
      if (follow) loc = resolveLocated(ctx, loc);
    }
    if (follow) {
      const id = loc.key === undefined ? (loc.node as Node) : loc.anchor.node;
      let keys = seen.get(id);
      if (keys === undefined) seen.set(id, (keys = new Set()));
      if (keys.has(loc.key)) continue;
      keys.add(loc.key);
    }
    out.push(loc);
  }
  return out;
}

const MAX_EXPANSIONS = 5000;

/**
 * A value with its nested `$ref`s followed, for functions that look deeper than
 * one level. Built on demand; a reference back to something that contains it
 * stays a reference, so recursive schemas end.
 */
export function followedView(ctx: RuleContext, doc: Document, node: Node): Node {
  let budget = MAX_EXPANSIONS;
  const view = (d: Document, n: Node, inside: readonly Node[]): Node => {
    let cur = { doc: d, node: n };
    let chain = inside;
    for (let hop = 0; hop < MAX_REF_HOPS && budget > 0; hop++) {
      const t = cur.node.kind === "object" ? ctx.resolve(cur.doc, cur.node) : undefined;
      if (t === undefined) break;
      if (chain.includes(t.node)) return n;
      budget--;
      chain = [...chain, t.node];
      cur = t;
    }
    const { doc: at, node: v } = cur;
    const once = (value: Node): (() => Node) => {
      let made: Node | undefined;
      return () => (made ??= view(at, value, chain));
    };
    if (v.kind === "object") {
      const entries = v.entries.map((e) => {
        if (e.value.kind === "scalar") return e;
        const get = once(e.value);
        return { key: e.key, keyRange: e.keyRange, get value() { return get(); } };
      });
      return { kind: "object", range: v.range, entries };
    }
    if (v.kind === "array" && v.items.some((i) => i.kind !== "scalar")) return { kind: "array", range: v.range, items: v.items.map((i) => view(at, i, chain)) };
    return v;
  };
  return view(doc, node, [node]);
}

export type Field =
  | { readonly kind: "key" }
  | { readonly kind: "path"; readonly ast: JsonPathQuery }
  | { readonly kind: "steps"; readonly steps: readonly string[] };

export function parseField(raw: unknown): Field | string {
  if (typeof raw !== "string" || raw === "") return '"field" must be a non-empty string';
  if (raw === "@key") return { kind: "key" };
  if (raw === "$" || raw.startsWith("$.") || raw.startsWith("$[")) {
    const parsed = parseJsonPath(raw);
    if ("error" in parsed) return `"field" is not valid JSONPath: ${parsed.error.message}`;
    const invalid = patternProblems(parsed.ast).find((p) => p.invalid);
    if (invalid !== undefined) return `"field": ${invalid.message}`;
    return { kind: "path", ast: parsed.ast };
  }
  return { kind: "steps", steps: raw.split(".") };
}

/** Apply `field` to a target, following `$ref`s at each step when `resolved`. */
export function applyField(ctx: RuleContext, loc: Located, field: Field, resolved: boolean): Located[] {
  if (field.kind === "key") {
    const key = loc.key ?? loc.pointer.at(-1);
    if (key === undefined) return [];
    const parentPointer = loc.pointer.slice(0, -1);
    const parent = at(loc.doc.root, parentPointer) ?? loc.doc.root;
    return [{ doc: loc.doc, pointer: loc.pointer, node: loc.node, key, anchor: { pointer: parentPointer, node: parent } }];
  }
  // Wildcards also match plain values (a path's `summary` in $.paths[*][*]): they have no fields to check
  if (loc.node === undefined || loc.node.kind === "scalar") return [];
  if (field.kind === "path") {
    return queryJsonPath(field.ast, loc.node).map((m) => {
      const pointer = [...loc.pointer, ...m.path];
      const l: Located = { doc: loc.doc, pointer, node: m.node, anchor: { pointer, node: m.node } };
      return resolved ? resolveLocated(ctx, l) : l;
    });
  }
  let cur: Located = loc;
  for (const step of field.steps) {
    const node: Node | undefined = cur.node;
    if (node === undefined) return [cur];
    const child = node.kind === "array" && /^\d+$/.test(step) ? node.items[Number(step)] : getEntry(node, step)?.value;
    const pointer: PointerSegment[] = [...cur.pointer, node.kind === "array" ? Number(step) : step];
    if (child === undefined) {
      // Missing: report at the nearest existing node, with the full intended pointer in messages.
      return [{ doc: cur.doc, pointer, node: undefined, anchor: cur.anchor }];
    }
    cur = { doc: cur.doc, pointer, node: child, anchor: { pointer, node: child } };
    if (resolved) cur = resolveLocated(ctx, cur);
  }
  return [cur];
}
