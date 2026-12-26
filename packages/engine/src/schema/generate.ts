/**
 * Example data for a schema (ADR 0008): from its examples, or made up. The same schema and seed always give
 * the same value. What can't be met, such as a pattern with a lookahead, shows in `errors`: the value is
 * validated by the same validator as everything else.
 */
import { encodePointer, fromValue, type Node, type PointerSegment } from "../model.ts";
import { schemaCompiler, Effort, type CompiledSchema, type Dialect, type SchemaError } from "./compile.ts";
import { textFor } from "./pattern.ts";

/** A schema, as the plain value at a place in a document. */
export interface SchemaAt {
  readonly uri: string;
  readonly pointer: readonly PointerSegment[];
  readonly value: unknown;
}

export interface SchemaSource {
  readonly dialect: Dialect;
  /** The plain value of a document. */
  readonly retrieve: (uri: string) => unknown;
  /** What a `$ref` in a document leads to. */
  readonly resolve: (uri: string, ref: string, pointer?: readonly PointerSegment[]) => SchemaAt | undefined;
  /** See `CompileOptions`. */
  readonly refer?: (uri: string, pointer: string, ref: string) => string | undefined;
}

export interface GenerateOptions {
  /** Same seed and schema always give the same value. */
  readonly seed: number;
  readonly prefer?: "examples" | "generated";
  /** `input` leaves out readOnly properties; `output` leaves out writeOnly ones. */
  readonly direction?: "input" | "output";
  /** What the value should be like, such as the request that it answers. */
  readonly like?: Like;
  /** Numbers that are known for properties with this name, instead of made-up ones. Examples stay, and so does what isn't valid. */
  readonly numbers?: (name: string) => number | undefined;
}

/** Values to take over where they are valid. What has an example of its own as a whole stays as it is. */
export interface Like {
  /** Properties with the same name at the same level are taken from it. */
  readonly value?: unknown;
  /** For properties of this object: the first one that is valid. */
  readonly members?: ReadonlyMap<string, readonly unknown[]>;
  /** The same for the objects in the list that this is, or that a property is. */
  readonly items?: ReadonlyMap<string, readonly unknown[]>;
}

export interface Generated {
  readonly value: unknown;
  /** Why the value doesn't match the schema. Empty when it does. */
  readonly errors: readonly SchemaError[];
  /** Whether some of it is from examples or defaults in the schema. */
  readonly given: boolean;
}

/** What a value can look like, to read one that is written as text. */
export interface Shape {
  readonly types: ReadonlySet<string>;
  readonly properties: ReadonlyMap<string, SchemaAt>;
  readonly items?: SchemaAt;
}

/** For all validations that belong to one value, or to one request. Those of real APIs take a few thousand. */
const MOST_STEPS = 10_000_000;
/** Of those, for a value that is like another one. Without that, the rest is enough to make a value as usual. */
const LIKE_STEPS = 3_000_000;
/** To find the variants that a value is like: properties that are compared. */
const CHOICE_STEPS = 1_000_000;
/** Combinations of `oneOf` and `anyOf` variants to try. */
const VARIANTS = 6;
/** Values in one example. After that, only what is required. */
const MAX_VALUES = 2000;
const MAX_REQUIRED = 20_000;
/** Schemas that count together for one value, through `allOf` and `$ref`. */
const MAX_PARTS = 500;
const MAX_ITEMS = 1000;
const OPTIONAL_DEPTH = 5;
const MAX_DEPTH = 40;

type Obj = Readonly<Record<string, unknown>>;
interface Part extends SchemaAt {
  readonly value: Obj;
}
/** Everything that counts for one value. */
interface View {
  readonly parts: readonly Part[];
  /** The value that says which variant it is, and all that say the same. Undefined if it can be that of any schema that extends this one. */
  readonly tag?: readonly [property: string, name: string, same: readonly string[] | undefined];
}

interface Every {
  readonly properties: ReadonlyMap<string, SchemaAt>;
  readonly items: readonly SchemaAt[];
  readonly more: boolean;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** Nothing can be made. */
const NONE = Symbol("none");

/** Validates and generates with the schemas of one API. Validators are kept, so make one of these for each API. */
export class Schemas {
  private readonly source: SchemaSource;
  private readonly shapes = new WeakMap<object, Shape>();
  private readonly compiled = new Map<string, CompiledSchema>();
  /** With `format`, and without. */
  private readonly compilers = new Map<boolean, (schema: unknown) => CompiledSchema>();
  private effort: Effort | undefined;
  private readonly everything = new WeakMap<object, Every>();
  private readonly fixed = new WeakMap<object, ReadonlyMap<string, readonly unknown[] | undefined>>();

  constructor(source: SchemaSource) {
    this.source = source;
  }

  /** Everything that `run` validates shares a limit. What isn't checked because of it has an error that is `unchecked`. */
  together<T>(run: () => T, effort = new Effort(MOST_STEPS)): T {
    const before = this.effort;
    this.effort = effort;
    try {
      return run();
    } finally {
      this.effort = before;
    }
  }

  private options(direction: "input" | "output" | undefined) {
    return { effort: this.effort ?? new Effort(MOST_STEPS), ...(direction === undefined ? {} : { direction }) };
  }

  validate(schema: SchemaAt, value: unknown, direction?: "input" | "output"): SchemaError[] {
    return this.validateNode(schema, fromValue(value), direction);
  }

  /** For examples that people wrote: like the rules for examples, it doesn't look at `format`. */
  validateExample(schema: SchemaAt, value: unknown, direction?: "input" | "output"): SchemaError[] {
    return this.validator(schema, false).validate(fromValue(value), this.options(direction));
  }

  /** The same for a value that was read from text. */
  validateNode(schema: SchemaAt, value: Node, direction?: "input" | "output"): SchemaError[] {
    return this.validator(schema).validate(value, this.options(direction));
  }

  private compiler(assertFormats: boolean): (schema: unknown) => CompiledSchema {
    let compile = this.compilers.get(assertFormats);
    if (compile === undefined) {
      const { dialect, retrieve, refer } = this.source;
      compile = schemaCompiler({ dialect, baseUri: "apiward:values", retrieve, ...(refer !== undefined ? { refer } : {}), assertFormats, skipBadPatterns: true, anchor: (uri, name) => this.source.resolve(uri, `#${name}`)?.pointer });
      this.compilers.set(assertFormats, compile);
    }
    return compile;
  }

  private validator(schema: SchemaAt, assertFormats = true): CompiledSchema {
    const $ref = `${schema.uri}#${encodePointer(schema.pointer).replaceAll("%", "%25")}`;
    const key = `${assertFormats} ${$ref}`;
    let v = this.compiled.get(key);
    if (v === undefined) {
      this.compiled.set(key, (v = this.compiler(assertFormats)({ $ref })));
    }
    return v;
  }

  generate(schema: SchemaAt, options: GenerateOptions): Generated {
    return this.effort === undefined ? this.together(() => this.variants(schema, options)) : this.variants(schema, options);
  }

  private variants(schema: SchemaAt, options: GenerateOptions): Generated {
    const like = options.like === undefined ? undefined : this.effort?.part(LIKE_STEPS, (steps) => this.together(() => this.likest(schema, options), steps));
    if (like !== undefined) return like;
    let first: Generated | undefined;
    for (let variant = 0; variant < VARIANTS; variant++) {
      const run = new Run(this, options, variant);
      const value = run.make([schema], "", 0, new Set());
      const found = value === NONE ? { value: undefined, errors: [problem("Apiward can't make an example for this schema")], given: false } : { value, errors: this.validate(schema, value, options.direction), given: run.given };
      if (found.errors.length === 0) return found;
      if (first === undefined || (isUnchecked(found.errors) && !isUnchecked(first.errors))) first = found;
      if (!run.chose) break; // the others would be the same
    }
    return first as Generated;
  }

  /** Undefined if no variant is valid with `options.like`, or it has nothing to take. */
  private likest(schema: SchemaAt, options: GenerateOptions): Generated | undefined {
    if (options.like === undefined || !this.mayTake(schema, options.like)) return undefined;
    for (let variant = 0; variant < VARIANTS; variant++) {
      const run = new Run(this, options, variant);
      const value = run.make([schema], "", 0, new Set(), options.like);
      if (value !== NONE && run.taken > 0 && this.validate(schema, value, options.direction).length === 0) return { value, errors: [], given: run.given };
      if (!run.chose) break;
    }
    return undefined;
  }

  /** Whether there is a name in both. Most answers to GET have none, and then no value is made for nothing. */
  private mayTake(schema: SchemaAt, { value, members, items }: Like): boolean {
    const all = this.every(schema);
    if (all.more || (Array.isArray(value) && all.items.length > 0)) return true;
    if ([...(members?.keys() ?? []), ...(isObj(value) ? Object.keys(value) : [])].some((name) => all.properties.has(name))) return true;
    if (items === undefined || items.size === 0) return false;
    const lists = [...all.items, ...[...all.properties.values()].flatMap((p) => this.every(p).items)];
    return lists.some((list) => {
      const { more, properties } = this.every(list);
      return more || [...items.keys()].some((name) => properties.has(name));
    });
  }

  /** What a value can have in any of its variants. `more`: there can be other names, or too many schemas to look at. */
  private every(schema: SchemaAt): Every {
    const known = isObj(schema.value) ? this.everything.get(schema.value) : undefined;
    if (known !== undefined) return known;
    const properties = new Map<string, SchemaAt>();
    const items: SchemaAt[] = [];
    const seen = new Set<unknown>();
    const left = [schema];
    let more = false;
    for (let at = left.pop(); at !== undefined; at = left.pop()) {
      if (!isObj(at.value) || seen.has(at.value)) continue;
      if (seen.size >= MAX_PARTS) {
        more = true;
        break;
      }
      seen.add(at.value);
      const { value } = at;
      const to = typeof value["$ref"] === "string" ? this.source.resolve(at.uri, value["$ref"], at.pointer) : undefined;
      if (to !== undefined) left.push(to);
      for (const key of ["allOf", "oneOf", "anyOf"]) {
        const list = value[key];
        if (Array.isArray(list)) for (let i = 0; i < Math.min(list.length, MAX_PARTS + 1); i++) left.push(below(at, key, i));
      }
      if (isObj(value["properties"])) for (const name of Object.keys(value["properties"])) if (!properties.has(name)) properties.set(name, below(at, "properties", name));
      if (isObj(value["additionalProperties"])) more = true;
      if (isObj(value["items"])) items.push(below(at, "items"));
    }
    const found = { properties, items, more };
    if (isObj(schema.value)) this.everything.set(schema.value, found);
    return found;
  }

  /** The types that a value can have, its properties and its items, also in variants. Kept, as requests ask for them. */
  shape(schema: SchemaAt): Shape {
    const known = isObj(schema.value) ? this.shapes.get(schema.value) : undefined;
    if (known !== undefined) return known;
    const types = new Set<string>();
    const properties = new Map<string, SchemaAt>();
    let items: SchemaAt | undefined;
    for (let variant = 0, more = true; more && variant < VARIANTS; variant++) {
      more = false;
      const { parts } = this.view([schema], variant, () => (more = true));
      for (const t of typesOf(parts)) types.add(t);
      for (const p of parts) {
        const props = p.value["properties"];
        if (isObj(props)) for (const name of Object.keys(props)) if (!properties.has(name)) properties.set(name, below(p, "properties", name));
        if (isObj(p.value["items"])) items ??= below(p, "items");
      }
    }
    if (types.size === 0 && properties.size > 0) types.add("object");
    if (types.size === 0 && items !== undefined) types.add("array");
    const shape = { types, properties, ...(items !== undefined ? { items } : {}) };
    if (isObj(schema.value)) this.shapes.set(schema.value, shape);
    return shape;
  }

  /** The properties of a schema, with the values that they can have if there are only some. */
  fixedIn(schema: SchemaAt): ReadonlyMap<string, readonly unknown[] | undefined> {
    const known = isObj(schema.value) ? this.fixed.get(schema.value) : undefined;
    if (known !== undefined) return known;
    const out = new Map<string, readonly unknown[] | undefined>();
    for (const { value } of this.view([schema], 0).parts) {
      const props = value["properties"];
      if (!isObj(props)) continue;
      for (const [name, p] of Object.entries(props)) {
        const only = !isObj(p) ? undefined : Object.hasOwn(p, "const") ? [p["const"]] : Array.isArray(p["enum"]) ? p["enum"] : undefined;
        out.set(name, only ?? out.get(name));
      }
    }
    if (isObj(schema.value)) this.fixed.set(schema.value, out);
    return out;
  }

  /** Follow `$ref` and `allOf`, and take one variant of each `oneOf` and `anyOf`: the one that `choose` prefers, or by the number. */
  view(schemas: readonly SchemaAt[], variant: number, chose?: () => void, choose?: Choose): View {
    const parts: Part[] = [];
    const seen = new Set<unknown>();
    let tag: View["tag"];
    /** `named` is the schema that `name` is of. */
    const left: { at: SchemaAt; name?: string | undefined; named?: SchemaAt | undefined }[] = schemas.map((at) => ({ at })).toReversed();
    for (let next = left.pop(); next !== undefined && parts.length < MAX_PARTS; next = left.pop()) {
      const { at } = next;
      let { name, named } = next;
      if (!isObj(at.value) || seen.has(at.value)) continue;
      seen.add(at.value);
      const ref = at.value["$ref"];
      if (typeof ref === "string") {
        const to = this.source.resolve(at.uri, ref, at.pointer);
        if (name === undefined && to !== undefined) [name, named] = [to.pointer.at(-1)?.toString(), to];
        if (to !== undefined) left.push({ at: to, name, named });
        if (this.source.dialect === "oas3.0") continue; // what is next to it doesn't count
      }
      const part = at as Part;
      parts.push(part);
      const says = part.value["discriminator"];
      const property = isObj(says) && typeof says["propertyName"] === "string" ? says["propertyName"] : typeof says === "string" ? says : undefined;
      const mapping = isObj(says) && isObj(says["mapping"]) ? Object.entries(says["mapping"]) : [];
      const namesOf = (to: SchemaAt | undefined, fallback: string) => [...mapping.flatMap(([name, m]) => (typeof m === "string" && (m === fallback || (to !== undefined && this.source.resolve(at.uri, m)?.value === to.value)) ? [name] : [])), fallback];
      for (const key of ["oneOf", "anyOf"]) {
        const list = part.value[key];
        if (!Array.isArray(list) || list.length === 0) continue;
        const useful = list.flatMap((s, i) => (isObj(s) && s["type"] === "null" ? [] : [i]));
        const options = useful.length > 0 ? useful : [0];
        const leads = (chosen: SchemaAt) => (isObj(chosen.value) && typeof chosen.value["$ref"] === "string" ? this.source.resolve(at.uri, chosen.value["$ref"], chosen.pointer) : undefined);
        const preferred = options.length < 2 ? undefined : choose?.(options.map((i) => below(part, key, i)), property === undefined ? undefined : { property, names: (schema) => {
          const to = leads(schema);
          const name = to?.pointer.at(-1)?.toString();
          return name === undefined ? [] : namesOf(to, name);
        } });
        if (options.length > 1 && preferred === undefined) chose?.();
        const chosen = preferred ?? below(part, key, options[variant % options.length] as number);
        const to = leads(chosen);
        const variantName = to?.pointer.at(-1)?.toString();
        if (property !== undefined && variantName !== undefined) {
          const names = namesOf(to, variantName);
          tag = [property, names[0] as string, names];
        }
        left.push({ at: chosen });
      }
      // Without variants, it is about the schemas that extend this one
      if (property !== undefined && tag === undefined && name !== undefined && !Array.isArray(part.value["oneOf"]) && !Array.isArray(part.value["anyOf"])) {
        const names = namesOf(named, name);
        tag = [property, names[0] as string, named?.value === at.value ? undefined : names];
      }
      const all = part.value["allOf"];
      if (Array.isArray(all)) for (let i = all.length - 1; i >= 0; i--) left.push({ at: below(part, "allOf", i), name, named });
    }
    return tag === undefined ? { parts } : { parts, tag };
  }
}

/** One of the variants, or undefined for any. `tag` is how a discriminator tells them apart. */
type Choose = (variants: readonly SchemaAt[], tag: { readonly property: string; readonly names: (variant: SchemaAt) => readonly string[] } | undefined) => SchemaAt | undefined;

/** Nothing is known to be wrong, but not all of it was checked. */
export const isUnchecked = (errors: readonly SchemaError[]): boolean => errors[0]?.unchecked === true;

function problem(message: string): SchemaError {
  return { instancePointer: [], schemaPointer: "", keyword: "", message, instance: fromValue(null) };
}

function below(p: SchemaAt, ...keys: PointerSegment[]): SchemaAt {
  let value = p.value;
  for (const k of keys) value = (value as Record<PointerSegment, unknown>)[k];
  return { uri: p.uri, pointer: [...p.pointer, ...keys], value };
}

function typesOf(parts: readonly Part[]): string[] {
  let types: string[] | undefined;
  for (const { value } of parts) {
    const t = value["type"];
    const own = (Array.isArray(t) ? t : [t]).filter((x) => typeof x === "string");
    if (own.length === 0) continue;
    types = types === undefined ? own : own.flatMap((x) => (types?.includes(x) || (x === "integer" && types?.includes("number")) ? [x] : x === "number" && types?.includes("integer") ? ["integer"] : []));
  }
  return types ?? [];
}

const HINTS: readonly (readonly [string, readonly string[]])[] = [
  ["object", ["properties", "required", "additionalProperties", "minProperties"]],
  ["array", ["items", "prefixItems", "minItems", "maxItems"]],
  ["string", ["pattern", "format", "minLength", "maxLength"]],
  ["number", ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]],
];

const WORDS = ["amber", "birch", "cedar", "delta", "ember", "fjord", "grove", "harbor", "island", "juniper", "kestrel", "lagoon", "meadow", "north", "olive", "pebble"];

/** One attempt at a value. */
class Run {
  chose = false;
  /** Something is from an example or default. */
  given = false;
  /** How many values are from `like`. */
  taken = 0;
  private choices = 0;
  private values = 0;
  private readonly schemas: Schemas;
  private readonly options: GenerateOptions;
  private readonly variant: number;

  constructor(schemas: Schemas, options: GenerateOptions, variant: number) {
    this.schemas = schemas;
    this.options = options;
    this.variant = variant;
  }

  /** `above` are the schemas that this one is inside. */
  make(schemas: readonly SchemaAt[], path: string, depth: number, above: ReadonlySet<unknown>, like?: Like): unknown {
    if (schemas.some((s) => s.value === false) || ++this.values > MAX_REQUIRED || depth > MAX_DEPTH) return NONE;
    return this.fromView(schemas, this.look(schemas, like?.value), path, depth, above, like);
  }

  private fits(schemas: readonly SchemaAt[], value: unknown): boolean {
    return schemas.every((s) => this.schemas.validate(s, value, this.options.direction).length === 0);
  }

  /** The first of the values that can be taken as it is, or what the parts of one can be taken from. */
  private take(schemas: readonly SchemaAt[], { parts }: View, values: readonly unknown[]): { readonly value: unknown } | { readonly like: unknown } | undefined {
    for (const value of values) {
      if (value === undefined) continue;
      // Its parts can be described in another way than those of the answer
      const whole = Array.isArray(value) ? !value.some((v) => typeof v === "object" && v !== null) || !parts.some((p) => isObj(p.value["items"]) || Array.isArray(p.value["prefixItems"])) : !isObj(value) || !parts.some((p) => isObj(p.value["properties"]));
      if (!whole) return { like: value };
      if (!this.fits(schemas, value)) continue;
      this.taken++;
      return { value };
    }
    return undefined;
  }

  private look(schemas: readonly SchemaAt[], like?: unknown): View {
    return this.schemas.view(schemas, this.variant, () => (this.chose = true), isObj(like) ? this.choosing(like) : undefined);
  }

  /** The variant that has most of the properties of a value, and no other fixed values. */
  private choosing(like: Obj): Choose {
    return (variants, tag) => {
      const names = Object.keys(like);
      let best: { readonly variant: SchemaAt; readonly score: number } | undefined;
      for (const variant of variants.slice(0, MAX_PARTS)) {
        if ((this.choices += names.length + 1) > CHOICE_STEPS) return undefined;
        if (tag !== undefined && Object.hasOwn(like, tag.property) && tag.names(variant).some((name) => name === like[tag.property])) return variant;
        const fixed = this.schemas.fixedIn(variant);
        let score = 0;
        for (const name of names) {
          if (!fixed.has(name)) continue;
          const only = fixed.get(name);
          if (only === undefined) score++;
          else if (only.includes(like[name])) score += 2;
          else {
            score = 0;
            break;
          }
        }
        if (score > (best?.score ?? 0)) best = { variant, score };
      }
      return best?.variant;
    };
  }

  /** Of the last object: those in a list have the same. */
  private last: { readonly parts: readonly unknown[]; readonly properties: ReadonlyMap<string, SchemaAt[]> } | undefined;

  private propertiesOf(parts: readonly Part[]): ReadonlyMap<string, SchemaAt[]> {
    const { last } = this;
    if (last !== undefined && last.parts.length === parts.length && parts.every((p, i) => p.value === last.parts[i])) return last.properties;
    const properties = new Map<string, SchemaAt[]>();
    for (const p of parts) {
      const props = p.value["properties"];
      if (!isObj(props)) continue;
      for (const name of Object.keys(props)) properties.set(name, [...(properties.get(name) ?? []), below(p, "properties", name)]);
    }
    this.last = { parts: parts.map((p) => p.value), properties };
    return properties;
  }

  private fromView(schemas: readonly SchemaAt[], view: View, path: string, depth: number, above: ReadonlySet<unknown>, like?: Like): unknown {
    const { parts } = view;
    const fits = (value: unknown) => this.fits(schemas, value);
    // An example of a part says less than the request does; that of the whole answer stays
    if (this.options.prefer !== "generated" && (path === "" || like?.value === undefined)) {
      for (const { value } of parts) {
        const given = [value["example"], ...(Array.isArray(value["examples"]) ? value["examples"] : []), value["default"]].slice(0, 10);
        for (const v of given) {
          if (v === undefined || !fits(v)) continue;
          this.given = true;
          return path === "" ? v : this.withMembers(v, parts, like, fits);
        }
      }
    }
    const random = randomFor(this.options.seed, path);
    const fixed = parts.find((p) => Object.hasOwn(p.value, "const"));
    if (fixed !== undefined) return fixed.value["const"];
    const known = path === "" ? undefined : this.options.numbers?.(path.slice(path.lastIndexOf("/") + 1));
    const list = parts.map((p) => p.value["enum"]).find(Array.isArray);
    if (list !== undefined && list.length > 0) {
      if (known !== undefined && list.includes(known) && fits(known)) return known;
      const some = list.slice(0, 100);
      const start = this.options.prefer === "generated" ? Math.floor(random() * some.length) : 0;
      return [...some.slice(start), ...some.slice(0, start)].find((v) => v !== null && (parts.length === 1 || fits(v))) ?? some[0];
    }
    const types = typesOf(parts);
    const type = types.find((t) => t !== "null") ?? types[0] ?? HINTS.find(([, keys]) => parts.some((p) => keys.some((k) => Object.hasOwn(p.value, k))))?.[0];
    switch (type) {
      case "object":
        return this.object(view, path, depth, above, like);
      case "array":
        return this.array(parts, path, depth, above, like);
      case "string":
        return text(parts, random, fits);
      case "number":
      case "integer":
        return known !== undefined && fits(known) ? known : number(parts, type === "integer", random);
      case "boolean":
        return random() < 0.5;
      case "null":
        return null;
      default:
        return path === "" ? {} : word(random);
    }
  }

  /** The example of an item in a list, with what the list is asked for. */
  private withMembers(example: unknown, parts: readonly Part[], like: Like | undefined, fits: (value: unknown) => boolean): unknown {
    if (!isObj(example) || like?.members === undefined) return example;
    const properties = this.propertiesOf(parts);
    let out = example;
    for (const [name, values] of like.members) {
      const next = properties.has(name) ? values.map((value) => ({ ...out, [name]: value })).find(fits) : undefined;
      if (next === undefined) continue;
      out = next;
      this.taken++;
    }
    return out;
  }

  private object({ parts, tag }: View, path: string, depth: number, above: ReadonlySet<unknown>, like?: Like): unknown {
    const other = isObj(like?.value) ? like.value : {};
    const likes = (name: string) => [...(like?.members?.get(name) ?? []), ...(Object.hasOwn(other, name) ? [other[name]] : [])];
    const inside = new Set([...above, ...parts.map((p) => p.value)]);
    const required = new Set(parts.flatMap((p) => (Array.isArray(p.value["required"]) ? p.value["required"].filter((r) => typeof r === "string") : [])));
    const properties = this.propertiesOf(parts);
    // In a long list, not all of the properties are looked at for each item
    const looked = this.values <= MAX_VALUES ? properties : new Map([...new Set([...required, ...Object.keys(other)])].flatMap((name) => {
      const schemas = properties.get(name);
      return schemas === undefined ? [] : [[name, schemas] as const];
    }));
    const extra = parts.filter((p) => isObj(p.value["additionalProperties"])).map((p) => below(p, "additionalProperties"));
    const most = limit(parts, "maxProperties", Math.min) ?? Infinity;
    const least = limit(parts, "minProperties", Math.max) ?? 0;
    const out = new Map<string, unknown>();
    const hidden = this.options.direction === "input" ? "readOnly" : this.options.direction === "output" ? "writeOnly" : undefined;
    for (const [name, schemas] of looked) {
      const must = required.has(name);
      // What a request has comes to an end
      const sent = Object.hasOwn(other, name);
      if (!must && ((!sent && (depth >= OPTIONAL_DEPTH || this.values > MAX_VALUES)) || out.size >= most - required.size)) continue;
      const view = this.look(schemas, other[name]);
      if (hidden !== undefined && view.parts.some((p) => p.value[hidden] === true)) continue;
      if (!must && !sent && view.parts.some((p) => inside.has(p.value))) continue; // it would go on forever
      const said = other[name];
      const own = tag?.[0] === name && typeof said === "string" && (tag[2] === undefined || tag[2].includes(said)) && this.fits(schemas, said) ? said : tag?.[1];
      const tagged = tag?.[0] === name && own !== undefined && schemas.every((s) => this.schemas.validate(s, own).length === 0);
      const same = like === undefined || tagged ? undefined : this.take(schemas, view, likes(name));
      if (tagged && said === own) this.taken++;
      const next = like === undefined ? undefined : { ...(same !== undefined && "like" in same ? { value: same.like } : {}), ...(like.items !== undefined && typesOf(view.parts).includes("array") ? { items: like.items } : {}) };
      const value = tagged ? own : same !== undefined && "value" in same ? same.value : ++this.values > MAX_REQUIRED || depth >= MAX_DEPTH || schemas.some((s) => s.value === false) ? NONE : this.fromView(schemas, view, `${path}/${name}`, depth + 1, inside, next);
      if (value !== NONE) out.set(name, value);
      else if (must) return NONE;
    }
    const more = (name: string) => {
      const same = Object.hasOwn(other, name) ? this.take(extra, this.look(extra, other[name]), [other[name]]) : undefined;
      if (same !== undefined && "value" in same) return void out.set(name, same.value);
      const value = same !== undefined ? this.make(extra, `${path}/${name}`, depth + 1, inside, { value: same.like }) : extra.length > 0 ? this.make(extra, `${path}/${name}`, depth + 1, inside) : word(randomFor(this.options.seed, `${path}/${name}`));
      if (value !== NONE) out.set(name, value);
    };
    for (const name of required) if (!properties.has(name)) tag?.[0] === name ? out.set(name, tag[1]) : more(name);
    // The entries of a map
    if (extra.length > 0) for (const name of Object.keys(other)) if (!properties.has(name) && !out.has(name) && out.size < most) more(name);
    if (properties.size === 0 && out.size === 0 && extra.length > 0 && most > 0 && depth < OPTIONAL_DEPTH && !this.look(extra).parts.some((p) => inside.has(p.value))) more(word(randomFor(this.options.seed, `${path}/`)));
    for (let i = 1; out.size < least && i <= MAX_ITEMS; i++) more(`key${i}`);
    return Object.fromEntries(out);
  }

  private array(parts: readonly Part[], path: string, depth: number, above: ReadonlySet<unknown>, like?: Like): unknown {
    const first = parts.find((p) => Array.isArray(p.value["prefixItems"]));
    const start = (first?.value["prefixItems"] as unknown[] | undefined)?.slice(0, MAX_ITEMS).map((_, i) => below(first as Part, "prefixItems", i)) ?? [];
    const items = parts.filter((p) => isObj(p.value["items"])).map((p) => below(p, "items"));
    const least = limit(parts, "minItems", Math.max) ?? 0;
    const most = limit(parts, "maxItems", Math.min) ?? Infinity;
    if (least > MAX_ITEMS) return NONE;
    const endless = items.length > 0 && this.look(items).parts.some((p) => above.has(p.value));
    const others = Array.isArray(like?.value) && like.value.length >= least && like.value.length <= Math.min(most, MAX_ITEMS) ? like.value : undefined;
    const count = others?.length ?? Math.min(most, Math.max(least, start.length, endless || depth >= OPTIONAL_DEPTH || this.values > MAX_VALUES || (items.length === 0 && start.length > 0) ? 0 : 1));
    const unique = parts.some((p) => p.value["uniqueItems"] === true);
    const seen = new Set<string>();
    const out: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const schemas = start[i] !== undefined ? [start[i] as SchemaAt] : items;
      let value: unknown = NONE;
      for (let attempt = 0; attempt < (unique ? 20 : 1); attempt++) {
        const at = `${path}/${i}${attempt === 0 ? "" : `~${attempt}`}`;
        const same = others === undefined || attempt > 0 || schemas.length === 0 ? undefined : this.take(schemas, this.look(schemas, others[i]), [others[i]]);
        const next = same !== undefined && "like" in same ? { value: same.like } : like?.items !== undefined ? { members: like.items } : undefined;
        value = schemas.length === 0 ? word(randomFor(this.options.seed, at)) : same !== undefined && "value" in same ? same.value : this.make(schemas, at, depth + 1, above, next);
        if (!unique || !seen.has(JSON.stringify(value))) break;
        const choices = this.look(schemas).parts.map((p) => p.value["enum"]).find(Array.isArray);
        value = choices?.find((c) => !seen.has(JSON.stringify(c))) ?? value;
      }
      if (value === NONE) {
        if (out.length >= least) break;
        return NONE;
      }
      seen.add(JSON.stringify(value));
      out.push(value);
    }
    return out;
  }
}

/** The strictest of the limits that the schemas have. */
function limit(parts: readonly Part[], key: string, strictest: (...n: number[]) => number): number | undefined {
  const all = parts.map((p) => p.value[key]).filter((n) => typeof n === "number");
  return all.length === 0 ? undefined : all.reduce((a, b) => strictest(a, b));
}

const word = (random: () => number) => WORDS[Math.floor(random() * WORDS.length)] as string;

function text(parts: readonly Part[], random: () => number, fits: (value: string) => boolean): unknown {
  const least = limit(parts, "minLength", Math.max) ?? 0;
  const most = limit(parts, "maxLength", Math.min) ?? Infinity;
  if (least > 100_000) return NONE;
  const pattern = parts.map((p) => p.value["pattern"]).find((p) => typeof p === "string");
  const format = parts.map((p) => p.value["format"]).find((f) => typeof f === "string" && Object.hasOwn(FORMATTED, f)) as string | undefined;
  const formatted = format === undefined ? undefined : withFormat(format, random, least, most);
  if (formatted !== undefined && (pattern === undefined || fits(formatted))) return formatted;
  if (pattern !== undefined) {
    let first: string | undefined;
    for (const more of new Set([0, 1, 2, 3, least - 1, least])) {
      const found = more < 0 ? undefined : textFor(pattern, random, more);
      if (found === undefined || found.length < least || found.length > most) continue;
      if (fits(found)) return found;
      first ??= found;
    }
    if (first !== undefined) return first;
  }
  const start = Math.floor(random() * WORDS.length);
  const whole = [...WORDS.slice(start), ...WORDS.slice(0, start)].find((w) => w.length >= least && w.length <= most);
  if (whole !== undefined) return whole;
  let out = word(random);
  while (out.length < least) out += ` ${word(random)}`;
  return out.length <= most ? out : out.slice(0, most).replace(/ $/, "x");
}

/** Of the right length, if the format has such values. */
function withFormat(format: string, random: () => number, least: number, most: number): string {
  const make = FORMATTED[format] as (r: () => number, w: string) => string;
  const first = make(random, word(random));
  const right = (s: string) => s.length >= least && s.length <= most;
  if (right(first)) return first;
  const short = make(random, "a");
  const long = short.length < least ? make(random, "a".repeat(1 + least - short.length)) : short;
  return [...WORDS.map((w) => make(random, w)), short, long].find(right) ?? first;
}

const digits = (random: () => number, n: number, radix = 10) => Array.from({ length: n }, () => Math.floor(random() * radix).toString(radix)).join("");
const two = (n: number) => String(n).padStart(2, "0");
const day = (random: () => number) => `2026-${two(1 + Math.floor(random() * 12))}-${two(1 + Math.floor(random() * 28))}`;
const time = (random: () => number) => `${two(Math.floor(random() * 24))}:${two(Math.floor(random() * 60))}:${two(Math.floor(random() * 60))}Z`;

/** Names and addresses that are reserved for examples (RFC 2606, 5737 and 3849). */
const FORMATTED: Readonly<Record<string, (random: () => number, word: string) => string>> = {
  "date-time": (r) => `${day(r)}T${time(r)}`,
  date: day,
  time,
  duration: (r) => `P${1 + Math.floor(r() * 30)}D`,
  email: (_r, w) => `${w}@example.com`,
  "idn-email": (_r, w) => `${w}@example.com`,
  hostname: (_r, w) => `${w}.example.com`,
  "idn-hostname": (_r, w) => `${w}.example.com`,
  ipv4: (r) => `192.0.2.${1 + Math.floor(r() * 254)}`,
  ipv6: (r) => `2001:db8::${1 + Math.floor(r() * 9)}`,
  uri: (_r, w) => `https://example.com/${w}`,
  url: (_r, w) => `https://example.com/${w}`,
  "uri-reference": (_r, w) => `/${w}`,
  iri: (_r, w) => `https://example.com/${w}`,
  "iri-reference": (_r, w) => `/${w}`,
  "uri-template": (_r, w) => `/${w}/{id}`,
  uuid: (r) => `${digits(r, 8, 16)}-${digits(r, 4, 16)}-4${digits(r, 3, 16)}-8${digits(r, 3, 16)}-${digits(r, 12, 16)}`,
  byte: () => "YXBpd2FyZA==",
  "json-pointer": (_r, w) => `/${w}`,
  "relative-json-pointer": () => "0",
  regex: (_r, w) => `^${w}$`,
};

function number(parts: readonly Part[], whole: boolean, random: () => number): unknown {
  // Up to 3.0, `exclusiveMinimum: true` is about `minimum`
  const bound = (key: "minimum" | "maximum", exclusive: string, strictest: (...n: number[]) => number) => {
    const out = [...parts.map((p) => [p.value[key], p.value[exclusive] === true] as const), ...parts.map((p) => [p.value[exclusive], true] as const)].filter((b): b is readonly [number, boolean] => typeof b[0] === "number");
    const value = out.length === 0 ? undefined : out.map(([n]) => n).reduce((a, b) => strictest(a, b));
    return { value, open: out.some(([n, open]) => open && n === value) };
  };
  const from = bound("minimum", "exclusiveMinimum", Math.max);
  const to = bound("maximum", "exclusiveMaximum", Math.min);
  const step = parts.map((p) => p.value["multipleOf"]).find((n): n is number => typeof n === "number" && n > 0) ?? (whole ? 1 : undefined);
  const low = from.value ?? (to.value === undefined ? 1 : Math.min(1, to.value - 100));
  const high = to.value ?? low + 100;
  const inside = (n: number) => (from.open ? n > low : n >= low) && (to.open ? n < high : n <= high);
  if (step === undefined) {
    const nice = Math.round((low + random() * (high - low)) * 100) / 100;
    return inside(nice) ? nice : inside((low + high) / 2) ? (low + high) / 2 : low;
  }
  const least = Math.ceil(low / step) + (from.open && Math.ceil(low / step) * step === low ? 1 : 0);
  const most = Math.floor(high / step) - (to.open && Math.floor(high / step) * step === high ? 1 : 0);
  if (most < least) return NONE;
  const n = (least + Math.floor(random() * (most - least + 1))) * step;
  return Number(n.toPrecision(15));
}

/** Numbers from 0 to 1 that depend only on the seed and the place in the value. */
function randomFor(seed: number, path: string): () => number {
  let state = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < path.length; i++) state = Math.imul(state ^ path.charCodeAt(i), 0x01000193) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
