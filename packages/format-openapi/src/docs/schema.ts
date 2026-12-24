/** Schemas for reading: `allOf` and `$ref` put together, a few levels at a time. */
import type { DocsSchema } from "@apiward/engine";
import { isObj, pointerText, step, type Obj, type Place, type Places } from "../mock/place.ts";

/** What is deeper comes when it is opened: schemas can contain themselves. */
const DEPTH = 2;
const MOST_SCHEMAS = 300;
/** Of one schema, through `allOf` and `$ref`. */
const MOST_PARTS = 200;
const MOST_VALUES = 100;
const LONGEST = 300;

interface Part extends Place {
  readonly value: Obj;
}

interface Parts {
  readonly parts: readonly Part[];
  /** A reference that leads nowhere. */
  readonly lost?: string;
}

export class SchemaDocs {
  private readonly places: Places;
  private readonly later = new Map<string, Place>();
  private readonly known = new WeakMap<object, Parts>();
  private left = 0;

  constructor(places: Places) {
    this.places = places;
  }

  show(schema: Place): DocsSchema {
    this.left = MOST_SCHEMAS;
    return this.view(schema, 0);
  }

  byKey(key: string): DocsSchema | undefined {
    const place = this.later.get(key);
    return place && this.show(place);
  }

  private view(schema: Place, depth: number): DocsSchema {
    const { parts } = this.partsOf(schema);
    return { ...this.own(schema, 0), ...(isObj(schema.value) ? this.inside(schema, parts, depth) : {}) };
  }

  /** What is known without what is inside. */
  private own(schema: Place, lists: number): DocsSchema {
    this.left--;
    if (typeof schema.value === "boolean") return { type: schema.value ? "any" : "nothing", facts: [] };
    const { parts, lost } = this.partsOf(schema);
    if (lost !== undefined && parts.every((p) => "$ref" in p.value)) return { type: "unknown", facts: [], problem: `"$ref": ${JSON.stringify(lost)} leads nowhere` };
    const first = <T>(key: string, is: (v: unknown) => v is T): T | undefined => parts.map((p) => p.value[key]).find(is);
    const about = first("description", isText) ?? first("title", isText);
    const values = first("enum", Array.isArray) as readonly unknown[] | undefined;
    const fixed = parts.find((p) => Object.hasOwn(p.value, "const"));
    const example = parts.flatMap((p) => p.value["example"] ?? (Array.isArray(p.value["examples"]) ? p.value["examples"].slice(0, 1) : [])).find((v) => v !== undefined && v !== null);
    const access = parts.some((p) => p.value["readOnly"] === true) ? "read-only" : parts.some((p) => p.value["writeOnly"] === true) ? "write-only" : undefined;
    // Also in a list of lists
    const each = lists > 2 ? undefined : itemsOf(parts);
    const items = each && this.own(each, lists + 1);
    return {
      type: this.typeOf(schema, 0),
      ...(about !== undefined ? { about } : {}),
      facts: factsOf(parts),
      ...(values !== undefined || fixed !== undefined ? { values: (values ?? [fixed?.value["const"]]).slice(0, MOST_VALUES).map(json) } : {}),
      ...(example !== undefined && typeof example !== "object" ? { example: String(example).slice(0, LONGEST) } : {}),
      ...(parts.some((p) => p.value["deprecated"] === true) ? { deprecated: true } : {}),
      ...(access !== undefined ? { access } : {}),
      ...(lost !== undefined ? { problem: `"$ref": ${JSON.stringify(lost)} leads nowhere, so a part of this is missing` } : {}),
      ...(items !== undefined && (items.about ?? items.values ?? items.example ?? items.items ?? items.problem ?? items.facts[0]) !== undefined ? { items } : {}),
    };
  }

  /** Properties and variants. For a list, those of its items. */
  private inside(schema: Place, parts: readonly Part[], depth: number): Pick<DocsSchema, "properties" | "variants" | "more"> {
    const required = new Set(parts.flatMap((p) => (Array.isArray(p.value["required"]) ? p.value["required"] : [])));
    const properties = new Map<string, Place>();
    for (const p of parts) {
      const map = step(p, "properties");
      if (isObj(map?.value)) for (const name of Object.keys(map.value)) if (!properties.has(name)) properties.set(name, step(map, name) as Place);
      const patterns = step(p, "patternProperties");
      if (isObj(patterns?.value)) for (const name of Object.keys(patterns.value)) properties.set(`/${name}/`, step(patterns, name) as Place);
      const others = step(p, "additionalProperties");
      if (isObj(others?.value) && Object.keys(others.value).length > 0) properties.set("(any other name)", others);
    }
    const choices = (["oneOf", "anyOf"] as const).flatMap((key) => parts.flatMap((p) => {
      const list = step(p, key);
      if (!Array.isArray(list?.value)) return [];
      // "Or null" is in the type already
      const places = list.value.map((_, i) => step(list, i) as Place).filter((v) => !(isObj(v.value) && v.value["type"] === "null"));
      return places.length > 0 ? [{ how: key === "oneOf" ? "One of" : "Any of", list: places }] : [];
    }));
    const count = choices.reduce((n, c) => n + c.list.length, properties.size);
    if (count === 0) {
      const items = itemsOf(parts);
      const first = firstItems(parts);
      if (first !== undefined) {
        const least = parts.map((p) => p.value["minItems"]).find((n) => typeof n === "number") ?? 0;
        first.forEach((place, i) => {
          properties.set(`[${i}]`, place);
          if (i < least) required.add(`[${i}]`);
        });
        if (items !== undefined && typeof items.value !== "boolean") properties.set("(each further item)", items);
        return this.listed(schema, properties, choices, required, depth);
      }
      if (items === undefined || typeof items.value === "boolean") return {};
      // A list in a list in a list … ends with a key
      if (depth > DEPTH + 3 || this.left <= 0) return this.key(items);
      return this.inside(items, this.partsOf(items).parts, depth + 0.5);
    }
    return this.listed(schema, properties, choices, required, depth);
  }

  private listed(schema: Place, properties: ReadonlyMap<string, Place>, choices: readonly { readonly how: string; readonly list: readonly Place[] }[], required: ReadonlySet<unknown>, depth: number): Pick<DocsSchema, "properties" | "variants" | "more"> {
    const many = this.left < choices.reduce((n, c) => n + c.list.length, properties.size);
    if (depth >= DEPTH || (many && depth > 0)) return this.key(schema);
    // Very many of them: each is there, and opens on its own
    const show = (place: Place): DocsSchema => (many ? { type: this.typeOf(place, 0), facts: [], ...this.key(place) } : this.view(place, depth + 1));
    return {
      ...(properties.size > 0 ? { properties: [...properties].map(([name, place]) => ({ name, required: required.has(name), schema: show(place) })) } : {}),
      ...(choices.length > 0 ? { variants: choices.map(({ how, list }) => ({ how, list: list.map(show) })) } : {}),
    };
  }

  private key(place: Place): { readonly more: string } {
    const more = `${place.uri}#${pointerText(place.pointer)}`;
    this.later.set(more, place);
    return { more };
  }

  /** The schema and all that counts with it. */
  private partsOf(schema: Place): Parts {
    if (!isObj(schema.value)) return { parts: [] };
    const known = this.known.get(schema.value);
    if (known !== undefined) return known;
    const found = this.findParts(schema);
    this.known.set(schema.value, found);
    return found;
  }

  private findParts(schema: Place): Parts {
    const parts: Part[] = [];
    const seen = new Set<unknown>();
    const next: Place[] = [schema];
    let lost: string | undefined;
    for (let place = next.shift(); place !== undefined && parts.length < MOST_PARTS; place = next.shift()) {
      const { value } = place;
      if (!isObj(value) || seen.has(value)) continue;
      seen.add(value);
      parts.push({ ...place, value });
      // In the order in which they are written: what a base has comes before what is added to it
      const inside: Place[] = [];
      const ref = value["$ref"];
      if (typeof ref === "string") {
        const target = this.places.resolve(place.uri, ref, place.pointer);
        if (target === undefined) lost ??= ref;
        else inside.push(target);
      }
      const all = step(place, "allOf");
      if (Array.isArray(all?.value)) inside.push(...all.value.slice(0, MOST_PARTS).map((_, i) => step(all, i) as Place));
      next.unshift(...inside);
    }
    return { parts, ...(lost !== undefined ? { lost } : {}) };
  }

  private typeOf(schema: Place, depth: number): string {
    if (schema.value === true) return "any";
    if (schema.value === false) return "nothing";
    const { parts } = this.partsOf(schema);
    const given = parts.map((p) => p.value["type"]).find((t) => typeof t === "string" || Array.isArray(t));
    const types = (Array.isArray(given) ? given : [given]).filter(isText);
    const has = (key: string) => parts.some((p) => Object.hasOwn(p.value, key));
    if (types.length === 0) types.push(has("properties") || has("additionalProperties") ? "object" : has("items") || has("prefixItems") ? "array" : has("oneOf") || has("anyOf") ? "" : has("enum") || has("const") ? "value" : "any");
    const name = parts.map(nameOf).find((n) => n !== undefined);
    const empty = types.includes("null") || parts.some((p) => p.value["nullable"] === true || ["oneOf", "anyOf"].some((k) => Array.isArray(p.value[k]) && (p.value[k] as unknown[]).some((v) => isObj(v) && v["type"] === "null")));
    const texts = types.filter((t) => t !== "null").map((t) => {
      if (t !== "array") return t === "object" || t === "" ? (name ?? (t === "" ? "one of several" : t)) : t;
      const items = itemsOf(parts);
      const first = firstItems(parts);
      if (first !== undefined) return depth > 1 ? "array" : `[${[...first.slice(0, 5).map((p) => this.typeOf(p, depth + 1)), ...(first.length > 5 || items?.value !== false ? ["…"] : [])].join(", ")}]`;
      return items === undefined || depth > 3 ? "array" : `array of ${this.typeOf(items, depth + 1)}`;
    });
    return [...texts, ...(empty ? ["null"] : [])].join(" or ") || "null";
  }
}

const itemsOf = (parts: readonly Part[]) => parts.map((p) => step(p, "items")).find((i) => i !== undefined && !Array.isArray(i.value));

/** The items that have a schema of their own by their position. */
function firstItems(parts: readonly Part[]): Place[] | undefined {
  const list = parts.map((p) => step(p, "prefixItems")).find((l) => Array.isArray(l?.value) && l.value.length > 0);
  return list && (list.value as unknown[]).map((_, i) => step(list, i) as Place);
}

const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const json = (v: unknown) => (JSON.stringify(v) ?? "").slice(0, LONGEST);

/** `Pet` for `#/components/schemas/Pet`, or for a file of its own. */
function nameOf(place: Place): string | undefined {
  const last = place.pointer.at(-1);
  if (last === undefined) return decoded(place.uri.slice(place.uri.lastIndexOf("/") + 1).replace(/\.[a-z]{1,5}$/i, ""));
  return ["schemas", "definitions", "$defs"].includes(String(place.pointer.at(-2))) ? String(last) : undefined;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function factsOf(parts: readonly Part[]): string[] {
  const of = (key: string) => parts.map((p) => p.value[key]).find((v) => v !== undefined);
  const number = (key: string) => {
    const v = of(key);
    return typeof v === "number" ? v : undefined;
  };
  const out: string[] = [];
  const format = of("format");
  if (isText(format)) out.push(format);
  const range = (least: string, most: string, what: string) => {
    const [a, b] = [number(least), number(most)];
    if (a !== undefined && a === b) out.push(`exactly ${a}${what}`);
    else if (a !== undefined && b !== undefined) out.push(`${a} to ${b}${what}`);
    else if (a !== undefined && (a > 0 || what === "")) out.push(`at least ${a}${what}`);
    else if (b !== undefined) out.push(`at most ${b}${what}`);
  };
  // In 3.0 the exclusive ones are true or false, and later numbers
  if (of("exclusiveMinimum") === true || of("exclusiveMaximum") === true) {
    if (number("minimum") !== undefined) out.push(`${of("exclusiveMinimum") === true ? "more than" : "at least"} ${number("minimum")}`);
    if (number("maximum") !== undefined) out.push(`${of("exclusiveMaximum") === true ? "less than" : "at most"} ${number("maximum")}`);
  } else range("minimum", "maximum", "");
  if (number("exclusiveMinimum") !== undefined) out.push(`more than ${number("exclusiveMinimum")}`);
  if (number("exclusiveMaximum") !== undefined) out.push(`less than ${number("exclusiveMaximum")}`);
  if (number("multipleOf") !== undefined) out.push(`multiple of ${number("multipleOf")}`);
  range("minLength", "maxLength", " characters");
  range("minItems", "maxItems", " items");
  range("minProperties", "maxProperties", " properties");
  if (of("uniqueItems") === true) out.push("no item twice");
  const pattern = of("pattern");
  if (isText(pattern)) out.push(`matches ${pattern.slice(0, LONGEST)}`);
  const usual = of("default");
  if (usual !== undefined) out.push(`default ${json(usual)}`);
  if (parts.some((p) => p.value["additionalProperties"] === false)) out.push("no other properties");
  return out;
}
