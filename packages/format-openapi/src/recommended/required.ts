import { get, isArray, isObject, isString, type ApiGraph, type Node, type Rule, type RuleContext } from "@apiward/engine";
import { follow, type Place } from "../kong/api.ts";
import { operationsOf, type Family } from "../types.ts";
import { hasAny } from "./keys.ts";
import { recommendedMeta } from "./meta.ts";
import { comparisons, reportsTypos, requiredTypos } from "./typos.ts";

/** For all schemas that are put together from several: thousands of them can share a large part. */
const MOST_STEPS = 2_000_000;

type Side = "request" | "response";

interface Undescribed extends Place {
  readonly name: string;
  /** The property next to it that this is a clear typo of. */
  readonly similar?: string;
  /** The schema that was looked at, if this is only a part of it. */
  readonly within?: string;
}

/** With one of these, a schema that has variants is more than a choice between them. */
const STRUCTURE = ["$ref", "$dynamicRef", "properties", "required", "allOf", "patternProperties", "additionalProperties", "unevaluatedProperties", "if", "then", "else", "dependentSchemas"];

/** What a schema can say next to a `$ref`, from 3.1 on, that matters here. */
const BESIDE = new Set([...STRUCTURE.slice(1), "oneOf", "anyOf", "items", "prefixItems", "contains", "unevaluatedItems"]);
const STRUCTURES = new Set(STRUCTURE);
/** A schema without any of these requires nothing, and has no schemas inside. */
const LOOKED_AT = new Set(["$ref", ...BESIDE]);

function sub(p: Place, ...keys: (string | number)[]): Place[] {
  let node: Node | undefined = p.node;
  for (const k of keys) node = isArray(node) ? node.items[Number(k)] : get(node, String(k));
  return node === undefined ? [] : [{ doc: p.doc, pointer: [...p.pointer, ...keys], node }];
}
function subs(p: Place, key: string): Place[] {
  const node = get(p.node, key);
  if (isArray(node)) return node.items.map((item, i) => ({ doc: p.doc, pointer: [...p.pointer, key, i], node: item }));
  return isObject(node) ? node.entries.map((e) => ({ doc: p.doc, pointer: [...p.pointer, key, e.key], node: e.value })) : [];
}

/** Where a schema has those of the values inside. */
const MAPS = ["properties", "patternProperties", "prefixItems"];
const SINGLE = ["items", "additionalProperties", "unevaluatedProperties", "unevaluatedItems", "contains"];

/** Goes through the schemas of requests and responses, and finds the names in `required` that nothing describes. */
class Search {
  readonly found: Record<Side, Undescribed[]> = { request: [], response: [] };
  private readonly ctx: RuleContext;
  private readonly alone: boolean;
  private readonly seen = new Set<Node>();
  private readonly told = new Map<Node, Set<string>>();
  private readonly ids = new Map<Node, number>();
  private readonly groups = new Set<string>();
  private readonly typos = new Map<Node, ReadonlyMap<number, string>>();
  private readonly targets = new Map<Node, Place>();
  private readonly budget = comparisons();
  private left = MOST_STEPS;

  /** Some schemas weren't looked at, as there are too many ways to put them together. */
  get isShort(): boolean {
    return this.left < 0;
  }

  constructor(ctx: RuleContext, family: Family) {
    this.ctx = ctx;
    this.alone = family === "2.0" || family === "3.0"; // nothing next to a `$ref` counts
  }

  /** What requests need comes first: a schema that both use is reported once, as the more important one. */
  run(roots: Readonly<Record<Side, readonly Place[]>>): void {
    for (const side of ["request", "response"] as const) {
      const open: Place[][] = roots[side].map((p) => [p]);
      for (let group = open.pop(); group !== undefined; group = open.pop()) this.look(side, group, open);
    }
  }

  /** Several schemas are about the same value when parts of an `allOf` describe the same property. */
  private look(side: Side, given: readonly Place[], open: Place[][]): void {
    const group = [...new Map(given.map((p) => this.target(p)).map((p) => [p.node, p])).values()];
    const [first] = group;
    if (first === undefined || (group.length > 1 && (this.left -= group.length) < 0) || !this.isNew(group)) return;
    const oneOf = get(first.node, "oneOf");
    const anyOf = get(first.node, "anyOf");
    const choices = Number(oneOf !== undefined) + Number(anyOf !== undefined);
    if (group.length === 1 && choices < 2 && !hasAny(first.node, STRUCTURES)) {
      // A choice between schemas: each has to describe what it requires
      if (oneOf !== undefined) for (const variant of subs(first, "oneOf")) open.push([variant]);
      if (anyOf !== undefined) for (const variant of subs(first, "anyOf")) open.push([variant]);
      this.children([first], open);
      return;
    }
    const { parts, conditions, isWhole } = this.partsOf(group);
    // A part that can't be read can describe any of the names, but the schemas inside the others are still there
    if (isWhole) this.judge(side, parts, conditions, first);
    this.children(parts, open);
  }

  private isNew(group: readonly Place[]): boolean {
    const [first] = group;
    if (group.length === 1 && first !== undefined) return !this.seen.has(first.node) && this.seen.add(first.node) !== undefined;
    const key = group.map(({ node }) => this.ids.get(node) ?? (this.ids.set(node, this.ids.size), this.ids.size - 1)).sort((a, b) => a - b).join();
    return !this.groups.has(key) && this.groups.add(key) !== undefined;
  }

  /** Where a schema is that is only a reference: the first one on the way that says something itself. */
  private target(p: Place): Place {
    const passed = new Set<Node>();
    while (get(p.node, "$ref") !== undefined && !passed.has(p.node) && (this.alone || !hasAny(p.node, BESIDE))) {
      const known = this.targets.get(p.node);
      const next = known ?? this.ctx.resolve(p.doc, p.node);
      if (next === undefined) break;
      passed.add(p.node);
      p = { doc: next.doc, pointer: next.pointer, node: next.node };
      if (known !== undefined) break;
    }
    for (const node of passed) this.targets.set(node, p);
    return p;
  }

  /** The schemas that are about the same value, and whether these are all. An `if` can describe a property, but what it requires is only a question. */
  private partsOf(group: readonly Place[]): { readonly parts: Place[]; readonly conditions: Place[]; readonly isWhole: boolean } {
    let isWhole = true;
    const conditions: Place[] = [];
    const parts = new Map<Node, Place>();
    const open = [...group];
    for (let p = open.pop(); p !== undefined; p = open.pop()) {
      if (parts.has(p.node)) continue;
      if (parts.size > 0 && --this.left < 0) return { parts: [], conditions, isWhole: false };
      if (get(p.node, "$dynamicRef") !== undefined) isWhole = false;
      parts.set(p.node, p);
      if (get(p.node, "$ref") !== undefined) {
        const target = this.ctx.resolve(p.doc, p.node);
        if (target === undefined) isWhole = false;
        else open.push({ doc: target.doc, pointer: target.pointer, node: target.node });
        if (this.alone) continue;
      }
      for (const key of ["allOf", "oneOf", "anyOf", "dependentSchemas"]) {
        if (!this.canAfford(get(p.node, key))) return { parts: [], conditions, isWhole: false };
        for (const part of subs(p, key)) open.push(part);
      }
      for (const key of ["then", "else"]) open.push(...sub(p, key));
      conditions.push(...sub(p, "if").map((c) => this.target(c)));
    }
    return { parts: [...parts.values()].filter((p) => !this.alone || get(p.node, "$ref") === undefined), conditions, isWhole };
  }

  /** Where the names are that apiward/likely-typo reports, and what is meant. */
  private typosIn(node: Node): ReadonlyMap<number, string> {
    let found = this.typos.get(node);
    if (found === undefined) this.typos.set(node, (found = new Map(requiredTypos(node, this.budget).found.map((t) => [t.index, t.word]))));
    return found;
  }

  /** Whether there is time to go through a list or an object. */
  private canAfford(node: Node | undefined): boolean {
    this.left -= isArray(node) ? node.items.length : isObject(node) ? node.entries.length : 0;
    return this.left >= 0;
  }

  private judge(side: Side, parts: readonly Place[], conditions: readonly Place[], whole: Place): void {
    if (parts.some(({ node }) => describesAny(node))) return;
    const maps = [...parts, ...conditions].flatMap((p) => get(p.node, "properties") ?? []);
    for (const p of parts) {
      const required = get(p.node, "required");
      if (!isArray(required) || !canBeObject(p.node)) continue;
      // Others can have the same part
      if (parts.length > 1 && (this.left -= required.items.length * (1 + maps.length)) < 0) return;
      const missing = required.items.flatMap((n, index) => {
        if (!isString(n)) return [];
        return maps.some((m) => get(m, n.value) !== undefined) ? [] : [{ n, index, name: n.value }];
      });
      if (missing.length === 0) continue;
      const typos = this.typosIn(p.node);
      let told = this.told.get(p.node);
      if (told === undefined) this.told.set(p.node, (told = new Set()));
      const within = p.node === whole.node ? undefined : nameOf(whole);
      for (const { n, index, name } of missing) {
        if (told.has(name)) continue;
        const similar = typos.get(index);
        told.add(name);
        this.found[side].push({ doc: p.doc, pointer: [...p.pointer, "required", index], node: n, name, ...(similar !== undefined ? { similar } : {}), ...(within !== undefined ? { within } : {}) });
      }
    }
  }

  /** The schemas of the values inside. */
  private children(parts: readonly Place[], open: Place[][]): void {
    const [only] = parts;
    if (only !== undefined && parts.length === 1) {
      // Mostly there is one, and most properties have nothing to look at: their addresses aren't needed
      for (const key of MAPS) {
        const node = get(only.node, key);
        if (isArray(node)) node.items.forEach((item, i) => hasAny(item, LOOKED_AT) && open.push([{ doc: only.doc, pointer: [...only.pointer, key, i], node: item }]));
        else if (isObject(node)) for (const e of node.entries) if (hasAny(e.value, LOOKED_AT)) open.push([{ doc: only.doc, pointer: [...only.pointer, key, e.key], node: e.value }]);
      }
      for (const key of SINGLE) for (const place of sub(only, key)) open.push([place]);
      return;
    }
    const names = new Map<string, Place[]>();
    for (const p of parts) {
      for (const key of MAPS) {
        if (!this.canAfford(get(p.node, key))) return;
        for (const place of subs(p, key)) {
          const name = `${key}/${String(place.pointer.at(-1))}`;
          const known = names.get(name);
          if (known === undefined) names.set(name, [place]);
          else known.push(place);
        }
      }
      for (const key of SINGLE) for (const place of sub(p, key)) {
        const known = names.get(key);
        if (known === undefined) names.set(key, [place]);
        else known.push(place);
      }
    }
    for (const group of names.values()) open.push(group);
  }
}

/** `additionalProperties` with a schema says what every other name has. A pattern counts for all names, so that none has to be tried on them. */
function describesAny(node: Node): boolean {
  return ["patternProperties", "additionalProperties", "unevaluatedProperties"].some((k) => {
    const value = get(node, k);
    return isObject(value) && value.entries.length > 0;
  });
}

function canBeObject(node: Node): boolean {
  const type = get(node, "type");
  if (type === undefined) return true;
  return (isArray(type) ? type.items : [type]).some((t) => isString(t) && t.value === "object");
}

/** "Order" for `#/components/schemas/Order`; nothing for a schema without a name. */
function nameOf({ pointer }: Place): string | undefined {
  const [a, b, c] = pointer;
  if (pointer.length === 2 && a === "definitions") return String(b);
  return pointer.length === 3 && a === "components" && b === "schemas" ? String(c) : undefined;
}

/**
 * The schemas of what is sent, from the operations on: where a component is used says who sends it. Webhooks and callbacks
 * are sent by the API, and answered by others.
 */
function rootsOf(ctx: RuleContext, family: Family): Record<Side, Place[]> {
  const roots: Record<Side, Place[]> = { request: [], response: [] };
  const seen: Record<Side, Set<Node>> = { request: new Set(), response: new Set() };
  /** Where a reference leads, once for each side: thousands of operations can share a part. */
  const once = (side: Side, places: readonly Place[]) => places.map((p) => follow(ctx, p)).filter(({ node }) => !seen[side].has(node) && seen[side].add(node) !== undefined);
  const holds = (side: Side, places: readonly Place[]) => {
    const add = (p: Place) => {
      for (const h of [p, ...once(side, subs(p, "content"))]) roots[side].push(...sub(h, "schema"), ...sub(h, "itemSchema"));
    };
    for (const p of once(side, places)) {
      add(p);
      for (const header of once(side, subs(p, "headers"))) add(header);
    }
  };
  const doc = ctx.graph.entry;
  if (doc === undefined) return roots;
  const root: Place = { doc, pointer: [], node: doc.root };
  // Not recursive: callbacks can have callbacks, thousands deep
  const open = [["paths", false] as const, ["webhooks", true] as const].map(([key, isReverse]) => ({ places: sub(root, key).flatMap(all), isReverse }));
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const [sent, answered]: [Side, Side] = next.isReverse ? ["response", "request"] : ["request", "response"];
    for (const item of once(sent, next.places)) {
      holds(sent, subs(item, "parameters"));
      for (const o of operationsOf(item.node, family)) for (const op of once(sent, sub(item, ...o.path))) {
        holds(sent, [...subs(op, "parameters"), ...sub(op, "requestBody")]);
        holds(answered, sub(op, "responses").flatMap(all));
        for (const callback of once("response", sub(op, "callbacks").flatMap(all))) open.push({ places: all(callback), isReverse: true });
      }
    }
  }
  return roots;
}

/** What is in a map, without extensions. */
const all = (p: Place): Place[] => (isObject(p.node) ? p.node.entries.flatMap((e) => (e.key.startsWith("x-") ? [] : [{ doc: p.doc, pointer: [...p.pointer, e.key], node: e.value }])) : []);

/** Both rules ask for the same. */
const known = new WeakMap<ApiGraph, Pick<Search, "found" | "isShort">>();

function rule(name: string, side: Side, severity: "warn" | "info", why: string): (family: Family) => Rule {
  return (family) => ({
    meta: recommendedMeta(name, "design", severity, why),
    create: (ctx) => {
      return {
        visit: {},
        end: () => {
          let found = known.get(ctx.graph);
          if (found === undefined) {
            const search = new Search(ctx, family);
            search.run(rootsOf(ctx, family));
            known.set(ctx.graph, (found = { found: search.found, isShort: search.isShort }));
          }
          for (const { doc, pointer, node, name, similar, within } of found.found[side]) {
            // With a fix, if that rule isn't off
            if (similar !== undefined && reportsTypos.has(ctx.graph)) continue;
            const where = within === undefined ? "" : ` (in "${within}")`;
            ctx.reportAt(doc, pointer, node, `"${name}" is required, but no property describes it`, undefined, undefined, similar === undefined ? where : `${where}; did you mean "${similar}"?`);
          }
          const doc = ctx.graph.entry;
          if (found.isShort && doc !== undefined) ctx.reportAt(doc, [], doc.root, "`required` wasn't checked in all schemas, as there are too many ways in which they are put together");
        },
      };
    },
  });
}

const WHY = "Often a property was renamed or removed, and its name in `required` was forgotten.";

export const requiredPropertyDescribed = rule("required-property-described", "request", "warn", `Callers have to send this without knowing its type or what it means. ${WHY}`);
export const returnedPropertyDescribed = rule("returned-property-described", "response", "info", `Generated clients leave out a field that has no description, so nobody sees that it is there. ${WHY}`);
