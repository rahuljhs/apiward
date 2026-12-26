/** What a request has that its contract doesn't describe. OpenAPI allows most of it, so it is only a hint, such as at a typo. */
import { closest, encodePointer, type MockIssue, type PointerSegment } from "@apiward/engine";
import { isObj, step, type Place, type Places } from "./place.ts";

/** What a value can have, in all variants of its schema. */
interface Described {
  readonly names: ReadonlyMap<string, readonly Place[]>;
  /** Of names that no schema has. */
  readonly rest: readonly Place[];
  readonly items: readonly Place[];
  readonly prefix: readonly (readonly Place[])[];
  /** Names that are asked for without a description. */
  readonly named: ReadonlySet<string>;
  /** Any name is right. */
  readonly open: boolean;
  /** A list can have any items. */
  readonly anyItems: boolean;
}

/** Schemas that count together for one value. */
const MOST_PARTS = 5000;
/** A step is a schema that is asked about one value. This is only a hint, so it stops there. */
const MOST_STEPS = 1_000_000;
/** Of schemas, for one request: thousands can each lead to all of the others. */
const MOST_LOOKS = 100_000;
const MOST_FOUND = 20;
const LONGEST_NAME = 100;

const VARIANTS = ["allOf", "oneOf", "anyOf"];
/** With one of these, a schema isn't for just any object. */
const EITHER = ["$ref", "$dynamicRef", "oneOf", "anyOf", "enum", "const", "not", "if"];
const DESCRIBING = {
  object: [...EITHER, "properties", "additionalProperties", "patternProperties", "unevaluatedProperties", "dependentRequired", "dependentSchemas"],
  array: [...EITHER, "items", "prefixItems", "unevaluatedItems"],
};
const MORE = ["if", "then", "else", "not"];

/** Kept for each API, by the value of the schema. */
class Descriptions {
  private readonly places: Places;
  private readonly known = new WeakMap<object, Described>();
  /** Schemas that can still be looked at for this request. */
  private left = 0;

  constructor(places: Places) {
    this.places = places;
  }

  of(schema: Place): Described {
    this.left = MOST_LOOKS;
    return this.describe(schema);
  }

  private describe(schema: Place): Described {
    const key = isObj(schema.value) ? schema.value : undefined;
    const known = key && this.known.get(key);
    if (known !== undefined) return known;
    const found = this.collect(schema);
    // Another request can look further
    if (key !== undefined && this.left > 0) this.known.set(key, found);
    return found;
  }

  private collect(schema: Place): Described {
    const names = new Map<string, Place[]>();
    const rest: Place[] = [];
    const items: Place[] = [];
    const prefix: Place[][] = [];
    const named = new Set<string>();
    let open = false;
    let anyItems = false;
    const seen = new Set<unknown>();
    /** `extended` is a schema that another one has in its `allOf`. */
    interface Look { readonly at: Place; readonly extended: boolean }
    const left: Look[] = [{ at: schema, extended: false }];
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { at, extended } = next;
      const { value } = at;
      if (!isObj(value) || seen.has(value)) continue;
      seen.add(value);
      if (seen.size > MOST_PARTS || --this.left <= 0) {
        open = true; // nobody knows
        break;
      }
      const push = (place: Place, how = extended) => void left.push({ at: place, extended: how });
      const add = (key: string) => {
        const place = step(at, key);
        if (place !== undefined) push(place);
      };
      // One that leads nowhere is told elsewhere, and it can have any name
      for (const key of ["$ref", "$dynamicRef"]) {
        const ref = value[key];
        if (typeof ref !== "string") continue;
        const to = this.places.resolve(at.uri, ref, at.pointer);
        if (to === undefined) open = true;
        else push(to);
      }
      for (const key of VARIANTS) {
        const list = step(at, key);
        if (list !== undefined && Array.isArray(list.value)) for (let i = 0; i < Math.min(list.value.length, MOST_PARTS); i++) {
          const one = step(list, i) as Place;
          push(one, extended || key === "allOf");
          if (key === "allOf") continue;
          if (this.isFree(one, "object", isObj(value["properties"]))) open = true;
          if (this.isFree(one, "array", false)) anyItems = true;
        }
      }
      for (const key of MORE) add(key);
      const dependent = step(at, "dependentSchemas");
      if (isObj(dependent?.value)) for (const name of Object.keys(dependent.value)) push(step(dependent, name) as Place);
      if (Array.isArray(value["required"])) for (const name of value["required"]) if (typeof name === "string") named.add(name);
      const dependentNames = value["dependentRequired"];
      if (isObj(dependentNames)) for (const list of Object.values(dependentNames)) if (Array.isArray(list)) for (const name of list) if (typeof name === "string") named.add(name);
      const says = value["discriminator"];
      const tag = isObj(says) ? says["propertyName"] : says;
      if (typeof tag === "string") named.add(tag);
      // Without variants, it is about the schemas that extend this one, and have more properties
      if (says !== undefined && !extended && value["oneOf"] === undefined && value["anyOf"] === undefined) open = true;
      const properties = step(at, "properties");
      if (isObj(properties?.value)) {
        for (const name of Object.keys(properties.value)) {
          const place = step(properties, name) as Place;
          const same = names.get(name);
          if (same === undefined) names.set(name, [place]);
          else same.push(place);
        }
      }
      for (const key of ["additionalProperties", "unevaluatedProperties"]) {
        const more = step(at, key);
        if (more === undefined || more.value === false) continue;
        open = true;
        if (isObj(more.value)) rest.push(more);
      }
      if (isObj(value["patternProperties"]) && Object.keys(value["patternProperties"]).length > 0) open = true;
      const item = step(at, "items");
      if (isObj(item?.value)) items.push(item);
      const first = step(at, "prefixItems");
      if (first !== undefined && Array.isArray(first.value)) for (let i = 0; i < Math.min(first.value.length, MOST_PARTS); i++) (prefix[i] ??= []).push(step(first, i) as Place);
    }
    return { names, named, rest, items, prefix, open: open || names.size === 0, anyItems };
  }

  /** Whether a variant can be an object with any properties, or a list with any items. `shared`: next to the variants there are properties for all of them. */
  private isFree(variant: Place, kind: "object" | "array", shared: boolean, depth = 0): boolean {
    const place = this.places.at(variant);
    const value = place?.value;
    if (value === true) return true;
    if (place === undefined || !isObj(value) || depth > 5 || DESCRIBING[kind].some((key) => Object.hasOwn(value, key) && value[key] !== true)) return false;
    const { type } = value;
    if (type !== undefined && type !== kind && !(Array.isArray(type) && type.includes(kind))) return false;
    if (Object.hasOwn(value, "required") && (shared || type === undefined)) return false;
    const all = step(place, "allOf");
    return all === undefined || (Array.isArray(all.value) && all.value.length <= 20 && all.value.every((_, i) => this.isFree(step(all, i) as Place, kind, shared, depth + 1)));
  }

  /** Properties at any depth of a value that no schema describes. */
  inValue(schema: Place, value: unknown): MockIssue[] {
    const out: MockIssue[] = [];
    let steps = 0;
    this.left = MOST_LOOKS;
    /** `up` is the way back, so that deep values don't need a pointer for each level. */
    interface Step { readonly value: unknown; readonly schemas: readonly Place[]; readonly key?: PointerSegment; readonly up?: Step }
    const pointerOf = (step: Step, name: string) => {
      const path: PointerSegment[] = [name];
      for (let s: Step | undefined = step; s?.key !== undefined; s = s.up) path.push(s.key);
      return encodePointer(path.reverse());
    };
    const left: Step[] = [{ value, schemas: [schema] }];
    const spend = (n: number) => (steps += n) <= MOST_STEPS;
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { value, schemas } = next;
      if (typeof value !== "object" || value === null || schemas.length === 0) continue;
      if (!spend(schemas.length)) return out;
      const described = schemas.map((s) => this.describe(s));
      const from = next;
      /** `to` can be the same list for many values, so it is made only once. */
      const go = (key: PointerSegment, v: unknown, to: readonly Place[]) => {
        if (typeof v === "object" && v !== null && to.length > 0) left.push({ value: v, schemas: to, key, up: from });
      };
      if (Array.isArray(value)) {
        if (described.some((d) => d.anyItems)) continue;
        const items = distinct(described.flatMap((d) => d.items));
        const first = described.flatMap((d) => (d.prefix.length > 0 ? [d.prefix.length] : []));
        for (const [i, v] of value.entries()) {
          if (!spend(1 + (first.length > 0 ? described.length : 0))) return out;
          go(i, v, first.some((n) => n > i) ? distinct(described.flatMap((d) => d.prefix[i] ?? [])) : items);
        }
        continue;
      }
      const open = described.some((d) => d.open);
      const rest = open ? distinct(described.flatMap((d) => d.rest)) : [];
      for (const [name, v] of Object.entries(value)) {
        const mine = described.flatMap((d) => d.names.get(name) ?? []);
        if (!spend(1 + described.length + mine.length)) return out;
        if (mine.length > 0) go(name, v, distinct(mine));
        else if (described.some((d) => d.named.has(name))) continue;
        else if (open) go(name, v, rest);
        else {
          const pointer = pointerOf(from, name);
          const where = pointer.slice(0, pointer.lastIndexOf("/"));
          out.push({ ruleId: "mock/property-unknown", severity: "warn", in: "body", pointer, message: `The body${where === "" ? "" : ` at ${where}`}: property ${quoted(name)} isn't in the contract${meant(name, described.flatMap((d) => [...d.names.keys()]))}` });
          if (out.length >= MOST_FOUND) return out;
        }
      }
    }
    return out;
  }
}

const kept = new WeakMap<Places, Descriptions>();
export function descriptionsOf(places: Places): Descriptions {
  const known = kept.get(places) ?? new Descriptions(places);
  kept.set(places, known);
  return known;
}

const distinct = (places: readonly Place[]): readonly Place[] => (places.length < 2 ? places : [...new Map(places.map((p) => [p.value, p])).values()]);

const quoted = (name: string) => JSON.stringify(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name);

/** ". Did you mean …?", if one of them is close. */
function meant(name: string, known: Iterable<string>): string {
  const near = name.length > LONGEST_NAME ? [] : closest(name, known);
  return near.length === 0 ? "" : `. Did you mean ${near.map(quoted).join(" or ")}?`;
}

/** Names in a query or a form. `pairs` have the text after the `=`, if there was one. */
export function unknownNames(sent: Iterable<{ readonly name: string; readonly valued: boolean }>, isKnown: (name: string) => boolean, known: ReadonlySet<string>, where: "query" | "body"): MockIssue[] {
  const out: MockIssue[] = [];
  const seen = new Set<string>();
  for (const { name, valued } of sent) {
    if (seen.has(name) || isKnown(name)) continue;
    seen.add(name);
    const hint = meant(name, known);
    // `?eyJhbGciOi…`: without a "=", it can be a value, and those stay out of the log
    const shown = valued || hint !== "" ? ` ${quoted(name)}` : "";
    const what = where === "query" ? (shown === "" ? "A query parameter without a value" : `Query parameter${shown}`) : shown === "" ? "A form field without a value" : `Form field${shown}`;
    out.push({ ruleId: where === "query" ? "mock/parameter-unknown" : "mock/property-unknown", severity: "warn", in: where, ...(shown === "" ? {} : { name }), message: `${what} isn't in the contract${hint}` });
    if (out.length >= MOST_FOUND) break;
  }
  return out;
}
