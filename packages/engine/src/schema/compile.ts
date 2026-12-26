import { getEntry, type Entry, type Node, type ObjectNode, type PointerSegment } from "../model.ts";
import { PortableURL } from "../portable.ts";
import { canonicalNode, canonicalValue } from "./equal.ts";
import { FORMATS } from "./formats.ts";
import { matches } from "./match.ts";

export type Dialect = "draft-04" | "2020-12" | "oas3.0";

export interface SchemaError {
  /** Path from the validated instance's root to the failing value. */
  readonly instancePointer: readonly PointerSegment[];
  /** Where the failing keyword is: `#/definitions/Info/required`, or an absolute URI for other resources. */
  readonly schemaPointer: string;
  readonly keyword: string;
  /** Plain-language message, e.g. `missing required property "title"`. */
  readonly message: string;
  /** The failing instance node (use its range for source positions). */
  readonly instance: Node;
  /** Nothing is wrong, but the steps ran out before all of it was checked. It is the last one, after what was found. */
  readonly unchecked?: true;
}

/** A simple example takes about a hundred steps. */
const LEAST = 5000;

/**
 * How many steps validations may take, together. A few small schemas that refer to each other can need more than any
 * computer can do. One step is about one keyword, property, item, or 32 characters.
 */
export class Effort {
  private left: number;

  constructor(steps: number) {
    this.left = steps;
  }

  /**
   * For one of several: at most so much of what is left, so that one can't use up all of it. Each gets at least `LEAST`,
   * also when nothing is left: what is simple is still checked after others that weren't.
   */
  part<T>(most: number, run: (part: Effort) => T): T {
    const given = Math.min(most, Math.max(this.left, LEAST));
    const part = new Effort(given);
    try {
      return run(part);
    } finally {
      this.left = Math.max(0, this.left - given + Math.max(part.left, 0));
    }
  }

  spend(steps: number): void {
    this.left -= steps;
  }

  /** Something was left out. */
  get out(): boolean {
    return this.left < 0;
  }
}

export interface CompileOptions {
  readonly dialect: Dialect;
  /** Retrieval URI of the schema; relative `$ref`s and `$id`s resolve against it. */
  readonly baseUri: string;
  /** Load another schema document by URI (no fragment). Return undefined if unknown. Results are cached per compile. */
  readonly retrieve?: (uri: string) => unknown | undefined;
  /** Where a reference leads that isn't relative to its document, as `uri#/pointer`. Undefined for all others. */
  readonly refer?: (uri: string, pointer: string, ref: string) => string | undefined; // both the place in the file, whatever its `$id` says
  /** Where an `$anchor` is that no schema of the document leads to, such as one under `components` of an OpenAPI document. */
  readonly anchor?: (uri: string, name: string) => readonly PointerSegment[] | undefined;
  /** Treat `format` as an assertion instead of an annotation. */
  readonly assertFormats?: boolean;
  /** Any text matches a `pattern` that isn't a regular expression. Without this, it can't be compiled. For schemas that others wrote: a rule says what is wrong with them. */
  readonly skipBadPatterns?: boolean;
}

export interface ValidateOptions {
  /** `input` rejects readOnly properties (requests); `output` rejects writeOnly ones (responses). */
  readonly direction?: "input" | "output";
  /** Without it there is no limit, which is only right for schemas of our own. */
  readonly effort?: Effort;
}

export interface CompiledSchema {
  /** If the effort runs out, the last error is `unchecked`. */
  validate(instance: Node, options?: ValidateOptions): SchemaError[];
  /** If the effort runs out, true can mean that it isn't known. */
  isValid(instance: Node, options?: ValidateOptions): boolean;
}

// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

interface Resource {
  readonly uri: string;
  readonly dialect: Dialect;
  /** Enabled keywords from `$vocabulary`; null means every keyword of the dialect. */
  readonly vocab: ReadonlySet<string> | null;
  readonly root: unknown;
  readonly anchors: Map<string, unknown>;
  /** Where it is: the document and the place in it. */
  readonly place: { readonly uri: string; readonly pointer: string };
  readonly dynamicAnchors: Map<string, unknown>;
}

interface Info {
  readonly resource: Resource;
  /** JSON pointer of the schema within its resource. */
  readonly pointer: string;
}

interface Ann {
  props: Set<string> | null;
  allProps: boolean;
  items: number;
  allItems: boolean;
  contained: Set<number> | null;
}

/** What couldn't be told. Its count is put back where that doesn't matter. */
class Guesses {
  private now = 0;
  private first: { readonly pattern: string; readonly count: number } | undefined;
  private deepest: number | undefined;

  get count(): number {
    return this.now;
  }
  set count(n: number) {
    this.now = n;
    if (this.first !== undefined && n < this.first.count) this.first = undefined;
    if (this.deepest !== undefined && n < this.deepest) this.deepest = undefined;
  }
  /** The first pattern that takes too long. */
  get slow(): string | undefined {
    return this.first?.pattern;
  }
  /** Something was nested too deeply to check it. */
  get isDeep(): boolean {
    return this.deepest !== undefined;
  }
  tooDeep(): void {
    this.deepest ??= this.now;
  }
  tooSlow(pattern: string): void {
    this.first ??= { pattern, count: this.now };
  }
}

interface State {
  errs: SchemaError[] | null;
  readonly path: PointerSegment[];
  readonly dyn: Resource[];
  readonly direction: "input" | "output" | undefined;
  depth: number;
  /** Schemas that are being evaluated, one inside the other. */
  level: number;
  /**
   * How many times a pattern that can't be read, or what there were no steps left for, was taken as met. If this grows, "valid" means "can't tell"; what is
   * invalid is so without them. What turns valid into invalid, such as `not`, has to look at it.
   */
  readonly guesses: Guesses;
  readonly effort: Effort;
  /** The `allOf` that is being looked at, and those around it. */
  whole?: Whole | undefined;
}

interface Whole {
  readonly inst: Node;
  readonly schema: Obj;
  readonly info: Info;
  readonly up: Whole | undefined;
}

type Validator = (inst: Node, st: State, ann: Ann | null) => boolean;

const DRAFT4_URI = "http://json-schema.org/draft-04/schema";
const DRAFT2020_URI = "https://json-schema.org/draft/2020-12/schema";

const VOCABULARIES: Readonly<Record<string, readonly string[]>> = {
  "https://json-schema.org/draft/2020-12/vocab/core": ["$id", "$schema", "$ref", "$anchor", "$dynamicRef", "$dynamicAnchor", "$vocabulary", "$comment", "$defs"],
  "https://json-schema.org/draft/2020-12/vocab/applicator": [
    "prefixItems", "items", "contains", "additionalProperties", "properties", "patternProperties",
    "dependentSchemas", "propertyNames", "if", "then", "else", "allOf", "anyOf", "oneOf", "not",
  ],
  "https://json-schema.org/draft/2020-12/vocab/unevaluated": ["unevaluatedItems", "unevaluatedProperties"],
  "https://json-schema.org/draft/2020-12/vocab/validation": [
    "type", "const", "enum", "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum",
    "maxLength", "minLength", "pattern", "maxItems", "minItems", "uniqueItems", "maxContains", "minContains",
    "maxProperties", "minProperties", "required", "dependentRequired",
  ],
  "https://json-schema.org/draft/2020-12/vocab/format-annotation": ["format"],
  "https://json-schema.org/draft/2020-12/vocab/format-assertion": ["format"],
  "https://json-schema.org/draft/2020-12/vocab/content": [],
  "https://json-schema.org/draft/2020-12/vocab/meta-data": [],
};

/** Keywords holding subschemas, per dialect, used to find `$id`s and anchors. */
const SINGLE: Readonly<Record<Dialect, readonly string[]>> = {
  "2020-12": ["additionalProperties", "items", "contains", "propertyNames", "not", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties", "contentSchema"],
  "draft-04": ["additionalItems", "additionalProperties", "items", "not"],
  "oas3.0": ["additionalProperties", "items", "not"],
};
const LIST: Readonly<Record<Dialect, readonly string[]>> = {
  "2020-12": ["allOf", "anyOf", "oneOf", "prefixItems", "items"],
  "draft-04": ["allOf", "anyOf", "oneOf", "items"],
  "oas3.0": ["allOf", "anyOf", "oneOf"],
};
const MAP: Readonly<Record<Dialect, readonly string[]>> = {
  "2020-12": ["properties", "patternProperties", "$defs", "dependentSchemas"],
  "draft-04": ["properties", "patternProperties", "definitions", "dependencies"],
  "oas3.0": ["properties"],
};

const MAX_DEPTH = 512;
/** Schemas inside each other, however they are nested. What is deeper isn't checked, as the stack would overflow from about 1,200 on. */
const MAX_LEVEL = 600;

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function escapePtr(s: string): string {
  return s.replaceAll("~", "~0").replaceAll("/", "~1");
}

function stripFragment(uri: string): string {
  const i = uri.indexOf("#");
  return i < 0 ? uri : uri.slice(0, i);
}

function normalize(uri: string): string {
  try {
    return stripFragment(new PortableURL(uri).href);
  } catch {
    return stripFragment(uri);
  }
}

/** Resolve `ref` against `base`; returns [uri-without-fragment, fragment]. */
function resolveRef(base: string, ref: string): [string, string] | undefined {
  const hash = ref.indexOf("#");
  const fragment = hash < 0 ? "" : ref.slice(hash + 1);
  const target = hash < 0 ? ref : ref.slice(0, hash);
  if (target === "") return [stripFragment(base), fragment];
  try {
    return [normalize(new PortableURL(target, base).href), fragment];
  } catch {
    return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) ? [stripFragment(target), fragment] : undefined;
  }
}

function dialectOfUri(uri: string): Dialect | undefined {
  const u = stripFragment(uri).replace(/^https?:/, "");
  if (u === DRAFT4_URI.replace(/^https?:/, "")) return "draft-04";
  if (u === DRAFT2020_URI.replace(/^https?:/, "")) return "2020-12";
  return undefined;
}

function typeName(inst: Node): string {
  if (inst.kind !== "scalar") return inst.kind;
  const v = inst.value;
  if (v === null) return "null";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function quote(s: string): string {
  return JSON.stringify(s);
}

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? s.slice(0, 57) + "…" : s;
}

function codePoints(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff && i > 0) {
      const p = s.charCodeAt(i - 1);
      if (p >= 0xd800 && p <= 0xdbff) n--;
    }
  }
  return n;
}

/** Why a pattern isn't a regular expression, such as "Unterminated group". */
export function patternProblem(pattern: string): string | undefined {
  try {
    regex(pattern);
    return undefined;
  } catch (err) {
    // "Invalid regular expression: /(/: Unterminated group", where the pattern can have anything
    const { message } = err as Error;
    return message.slice(message.lastIndexOf(": ") + 2);
  }
}

const ANY = /(?:)/;

/** Undefined if it isn't known. */
function meets(re: RegExp, text: string, st: State): boolean | undefined {
  const is = re === ANY ? undefined : matches(re, text, st.effort);
  if (is !== undefined) return is;
  st.guesses.count++;
  if (re !== ANY && !st.effort.out) st.guesses.tooSlow(re.source);
  return undefined;
}

const regexCache = new Map<string, RegExp>();
function regex(pattern: string): RegExp {
  let r = regexCache.get(pattern);
  if (r === undefined) {
    try {
      r = new RegExp(pattern, "u");
    } catch {
      r = new RegExp(pattern);
    }
    regexCache.set(pattern, r);
  }
  return r;
}

function newAnn(): Ann {
  return { props: null, allProps: false, items: 0, allItems: false, contained: null };
}

function mergeAnn(into: Ann, from: Ann, effort: Effort): void {
  effort.spend((from.props?.size ?? 0) + (from.contained?.size ?? 0));
  if (from.allProps) into.allProps = true;
  else if (from.props !== null) {
    if (into.props === null) into.props = new Set(from.props);
    else for (const p of from.props) into.props.add(p);
  }
  if (from.allItems) into.allItems = true;
  if (from.items > into.items) into.items = from.items;
  if (from.contained !== null) {
    if (into.contained === null) into.contained = new Set(from.contained);
    else for (const i of from.contained) into.contained.add(i);
  }
}

/** An object with fewer entries is gone through itself: a schema can have many more properties than most objects have. */
const FEW = 16;

/** What an object has of the properties of a schema, in the schema's order. Of a key that is there twice, the first counts. */
function presentIn(inst: ObjectNode, names: readonly string[], order: ReadonlyMap<string, number>): Entry[] {
  const found: Entry[] = [];
  if (inst.entries.length >= FEW || names.length < inst.entries.length) {
    for (const name of names) {
      const entry = getEntry(inst, name);
      if (entry !== undefined) found.push(entry);
    }
    return found;
  }
  for (const e of inst.entries) {
    const place = order.get(e.key);
    if (place === undefined) continue;
    let i = found.length;
    while (i > 0 && (order.get((found[i - 1] as Entry).key) as number) > place) i--;
    if (i > 0 && (found[i - 1] as Entry).key === e.key) continue;
    if (i === found.length) found.push(e);
    else found.splice(i, 0, e);
  }
  return found;
}

function addProp(ann: Ann | null, key: string): void {
  if (ann === null) return;
  (ann.props ??= new Set()).add(key);
}

// ---------------------------------------------------------------------------

export function compileSchema(schema: unknown, options: CompileOptions): CompiledSchema {
  return compiledBy(new Compiler(options), schema);
}

/** For many schemas that refer to the same ones, such as those of all examples of a description: what they share is compiled once. */
export function schemaCompiler(options: CompileOptions): (schema: unknown) => CompiledSchema {
  const shared = new Compiler(options);
  return (schema) => {
    const together = compiledBy(shared, schema);
    let alone: CompiledSchema | undefined;
    const run = <T>(use: (compiled: CompiledSchema) => T): T => {
      if (!shared.isMixed) {
        const result = use(together);
        // It can come to light only now, as schemas are compiled when they are needed
        if (!shared.isMixed) return result;
      }
      return use((alone ??= compileSchema(schema, options)));
    };
    return { validate: (instance, opts) => run((c) => c.validate(instance, opts)), isValid: (instance, opts) => run((c) => c.isValid(instance, opts)) };
  };
}

function compiledBy(compiler: Compiler, schema: unknown): CompiledSchema {
  const root = compiler.addRoot(schema);
  return {
    validate(instance, opts) {
      const errs: SchemaError[] = [];
      const st = compiler.state(errs, opts);
      root(instance, st, null);
      const out = dedupe(errs);
      const { slow, isDeep } = st.guesses;
      if (st.effort.out || slow !== undefined || isDeep) out.push({ instancePointer: [], schemaPointer: "#", keyword: "", message: `can't be checked completely, because ${st.effort.out ? "the schema takes too many steps" : slow !== undefined ? `the pattern ${show(slow)} takes too long` : "it is nested too deeply"}`, instance, unchecked: true });
      return out;
    },
    isValid(instance, opts) {
      return root(instance, compiler.state(null, opts), null);
    },
  };
}

function dedupe(errs: SchemaError[]): SchemaError[] {
  if (errs.length < 2) return errs;
  const seen = new Set<string>();
  const out: SchemaError[] = [];
  for (const e of errs) {
    const key = e.instancePointer.join("\u0000") + "\u0001" + e.message;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

class Compiler {
  private readonly options: CompileOptions;
  private readonly resources = new Map<string, Resource>();
  /** By where they were retrieved from: two can have the same `$id`. */
  private readonly documents = new Map<string, Resource>();
  private readonly infos = new Map<Obj, Info>();
  private readonly compiled = new Map<unknown, Validator>();
  private readonly retrieved = new Map<string, unknown>();
  private rootUri = "";
  /**
   * A schema has an `$id`, or a dialect of its own. What a reference to another file means can then depend on the way
   * that leads there, so schemas that start elsewhere need a compiler of their own.
   */
  isMixed = false;

  constructor(options: CompileOptions) {
    this.options = options;
  }

  state(errs: SchemaError[] | null, opts: ValidateOptions | undefined): State {
    return { errs, path: [], dyn: [], direction: opts?.direction, depth: 0, level: 0, guesses: new Guesses(), effort: opts?.effort ?? new Effort(Infinity) };
  }

  addRoot(schema: unknown): Validator {
    const base = normalize(this.options.baseUri);
    this.rootUri = base;
    const res = this.addResource(schema, base, this.options.dialect, null);
    if (res.uri !== base) this.resources.set(base, res);
    return this.compile(schema, { resource: res, pointer: "" });
  }

  /** Register a schema document (or embedded resource) and scan it for ids and anchors. */
  private addResource(schema: unknown, retrievalUri: string, inherited: Dialect, inheritedVocab: ReadonlySet<string> | null, inside?: Resource["place"]): Resource {
    const embedded = inside !== undefined;
    let dialect = inherited;
    let vocab = inheritedVocab;
    let uri = retrievalUri;
    if (isObj(schema) && inherited !== "oas3.0") {
      if (typeof schema["$schema"] === "string") {
        const [d, v] = this.dialectFromMeta(schema["$schema"]);
        if (d !== undefined) {
          dialect = d;
          vocab = v;
        }
      }
      const idKey = dialect === "draft-04" ? "id" : "$id";
      const id = schema[idKey];
      const ignoreId = dialect === "draft-04" && "$ref" in schema;
      if (!embedded && typeof id === "string" && !id.startsWith("#") && !ignoreId) {
        const r = resolveRef(retrievalUri, id);
        if (r !== undefined) uri = r[0];
      }
    }
    if (embedded || uri !== retrievalUri || dialect !== this.options.dialect || vocab !== null) this.isMixed = true;
    const res: Resource = { uri, dialect, vocab, root: schema, anchors: new Map(), dynamicAnchors: new Map(), place: inside ?? { uri: retrievalUri, pointer: "" } };
    this.resources.set(uri, res);
    if (!embedded) this.documents.set(retrievalUri, res);
    this.scan(schema, res, "", true);
    return res;
  }

  private dialectFromMeta(metaUri: string): [Dialect | undefined, ReadonlySet<string> | null] {
    const known = dialectOfUri(metaUri);
    if (known !== undefined) return [known, null];
    const meta = this.load(normalize(metaUri));
    if (!isObj(meta)) return [undefined, null];
    const parent = typeof meta["$schema"] === "string" ? dialectOfUri(meta["$schema"]) : undefined;
    const voc = meta["$vocabulary"];
    if (!isObj(voc)) return [parent, null];
    const enabled = new Set<string>();
    for (const v of Object.keys(voc)) for (const k of VOCABULARIES[v] ?? []) enabled.add(k);
    return [parent, enabled];
  }

  private scan(s: unknown, res: Resource, pointer: string, isRoot: boolean): void {
    if (!isObj(s)) return;
    const d = res.dialect;
    if (!isRoot && d !== "oas3.0") {
      const idKey = d === "draft-04" ? "id" : "$id";
      const id = s[idKey];
      const ignoreId = d === "draft-04" && "$ref" in s;
      if (typeof id === "string" && !ignoreId) {
        if (id.startsWith("#")) {
          if (d === "draft-04") res.anchors.set(id.slice(1), s);
        } else {
          const embedded = this.addResource(s, resolveRef(res.uri, id)?.[0] ?? res.uri, d, res.vocab, { uri: res.place.uri, pointer: res.place.pointer + pointer });
          if (d === "draft-04") {
            const frag = id.indexOf("#");
            if (frag >= 0 && frag < id.length - 1) embedded.anchors.set(id.slice(frag + 1), s);
          }
          return;
        }
      }
    }
    this.infos.set(s, { resource: res, pointer });
    if (d === "2020-12") {
      if (typeof s["$anchor"] === "string") res.anchors.set(s["$anchor"], s);
      if (typeof s["$dynamicAnchor"] === "string") {
        res.anchors.set(s["$dynamicAnchor"], s);
        res.dynamicAnchors.set(s["$dynamicAnchor"], s);
      }
    }
    if (d === "draft-04" && "$ref" in s) return;
    for (const k of SINGLE[d]) if (k in s && !Array.isArray(s[k])) this.scan(s[k], res, `${pointer}/${escapePtr(k)}`, false);
    for (const k of LIST[d]) {
      const v = s[k];
      if (Array.isArray(v)) v.forEach((x, i) => this.scan(x, res, `${pointer}/${escapePtr(k)}/${i}`, false));
    }
    for (const k of MAP[d]) {
      const v = s[k];
      if (isObj(v)) for (const [key, x] of Object.entries(v)) this.scan(x, res, `${pointer}/${escapePtr(k)}/${escapePtr(key)}`, false);
    }
  }

  private load(uri: string): unknown {
    if (this.retrieved.has(uri)) return this.retrieved.get(uri);
    const value = this.options.retrieve?.(uri);
    this.retrieved.set(uri, value);
    return value;
  }

  /** Resolve a reference to a schema and the info to compile it with. */
  private lookup(ref: string, { resource: from, pointer: place }: Info): { schema: unknown; info: Info } | undefined {
    const known = this.options.refer?.(from.place.uri, from.place.pointer + place, ref);
    const r = resolveRef(from.uri, known ?? ref);
    if (r === undefined) return undefined;
    const [uri, rawFragment] = r;
    let res = known === undefined ? this.resources.get(uri) : this.documents.get(uri);
    if (res === undefined) {
      const doc = this.load(uri);
      if (doc === undefined) return undefined;
      res = this.addResource(doc, uri, from.dialect === "oas3.0" ? "oas3.0" : from.dialect, null);
      if (!this.resources.has(uri)) this.resources.set(uri, res); // it can have an `$id`
    }
    let fragment = rawFragment;
    try {
      fragment = decodeURIComponent(rawFragment);
    } catch {
      /* keep raw */
    }
    let target: unknown;
    let pointer = "";
    if (fragment !== "" && !fragment.startsWith("/")) {
      target = res.anchors.get(fragment);
      if (target === undefined) {
        const place = this.options.anchor?.(res.uri, fragment);
        if (place === undefined) return undefined;
        fragment = place.map((s) => `/${escapePtr(String(s))}`).join("");
      }
    }
    if (fragment === "") target = res.root;
    else if (fragment.startsWith("/")) {
      target = res.root;
      for (const raw of fragment.slice(1).split("/")) {
        const seg = raw.replaceAll("~1", "/").replaceAll("~0", "~");
        if (Array.isArray(target)) target = /^(0|[1-9]\d*)$/.test(seg) ? target[Number(seg)] : undefined;
        else if (isObj(target)) target = Object.hasOwn(target, seg) ? target[seg] : undefined;
        else target = undefined;
        if (target === undefined) return undefined;
      }
      pointer = fragment;
    }
    const info = (isObj(target) && this.infos.get(target)) || { resource: res, pointer };
    return { schema: target, info };
  }

  private location(info: Info): string {
    const prefix = info.resource.uri === this.rootUri ? "" : info.resource.uri;
    return `${prefix}#${info.pointer}`;
  }

  compile(schema: unknown, info: Info): Validator {
    const cached = this.compiled.get(schema);
    if (cached !== undefined) return cached;
    if (typeof schema === "boolean") {
      const loc = this.location(info);
      const v: Validator = schema
        ? () => true
        : (inst, st) => fail(st, inst, loc, "false", "is not allowed");
      return v;
    }
    if (!isObj(schema)) return () => true;
    let real: Validator = () => true;
    const lazy: Validator = (i, st, a) => real(i, st, a);
    this.compiled.set(schema, lazy);
    try {
      real = this.build(schema, info);
    } catch (err) {
      this.compiled.delete(schema); // or it would allow everything the next time
      throw err;
    }
    this.compiled.set(schema, real);
    return real;
  }

  private regex(pattern: string): RegExp {
    return this.options.skipBadPatterns === true && patternProblem(pattern) !== undefined ? ANY : regex(pattern);
  }

  private sub(parent: Info, value: unknown, ...path: (string | number)[]): Validator {
    return this.compile(value, this.below(parent, value, ...path));
  }

  /** Where a schema inside another one is. */
  private below(parent: Info, value: unknown, ...path: (string | number)[]): Info {
    return (isObj(value) && this.infos.get(value)) || { resource: parent.resource, pointer: parent.pointer + path.map((p) => "/" + escapePtr(String(p))).join("") };
  }

  private build(s: Obj, info: Info): Validator {
    const res = info.resource;
    const d = res.dialect;
    const loc = this.location(info);
    const has = (k: string): boolean => Object.hasOwn(s, k) && (res.vocab === null || res.vocab.has(k));
    const checks: Validator[] = [];
    const legacy = d !== "2020-12";

    // $ref: in draft-04 and OAS 3.0, a $ref replaces the whole schema.
    if (typeof s["$ref"] === "string" && (legacy || has("$ref"))) {
      const ref = this.refValidator(s["$ref"], info, loc);
      if (legacy) return this.wrapResource(res, ref);
      checks.push(ref);
    }
    if (d === "2020-12" && has("$dynamicRef") && typeof s["$dynamicRef"] === "string") {
      checks.push(this.dynamicRefValidator(s["$dynamicRef"], info, loc));
    }

    this.addTypeChecks(s, d, has, loc, checks);
    this.addNumberChecks(s, d, has, loc, checks);
    this.addStringChecks(s, has, loc, checks);
    this.addArrayChecks(s, info, d, has, loc, checks);
    this.addObjectChecks(s, info, d, has, loc, checks);
    this.addApplicators(s, info, d, has, loc, checks);

    if ((d === "oas3.0" || d === "2020-12") && (s["readOnly"] === true || s["writeOnly"] === true)) {
      const ro = s["readOnly"] === true;
      checks.push((inst, st) => {
        if (ro && st.direction === "input") return fail(st, inst, loc, "readOnly", "is read-only and must not be sent in requests");
        if (!ro && st.direction === "output") return fail(st, inst, loc, "writeOnly", "is write-only and must not be returned in responses");
        return true;
      });
    }

    const unevaluated = d === "2020-12" ? this.unevaluatedChecks(s, info, has, loc) : null;
    const cost = 1 + checks.length;
    return this.wrapResource(res, (inst, st, ann) => {
      const own = unevaluated !== null ? newAnn() : ann;
      let ok = true;
      st.effort.spend(cost);
      const isDeep = st.level >= MAX_LEVEL;
      st.level++;
      for (const c of checks) {
        if (isDeep || st.effort.out) break;
        if (!c(inst, st, own)) {
          ok = false;
          if (st.errs === null) break;
        }
      }
      st.level--;
      if (!ok && st.errs === null) return false;
      if (isDeep || st.effort.out) {
        // Can't tell, also not which properties and items the rest would have looked at
        st.guesses.count++;
        if (isDeep) st.guesses.tooDeep();
        if (own !== null) own.allProps = own.allItems = true;
      }
      if (unevaluated !== null && own !== null) {
        if (!unevaluated(inst, st, own)) ok = false;
        if (ok && ann !== null) mergeAnn(ann, own, st.effort);
      }
      return ok;
    });
  }

  /** Track the dynamic scope: push a resource while evaluating inside it. */
  private wrapResource(res: Resource, v: Validator): Validator {
    return (inst, st, ann) => {
      const top = st.dyn[st.dyn.length - 1];
      if (top === res) return v(inst, st, ann);
      st.dyn.push(res);
      try {
        return v(inst, st, ann);
      } finally {
        st.dyn.pop();
      }
    };
  }

  private refValidator(ref: string, info: Info, loc: string): Validator {
    let target: Validator | undefined;
    let resolved = false;
    return (inst, st, ann) => {
      if (!resolved) {
        const found = this.lookup(ref, info);
        if (found !== undefined) target = this.compile(found.schema, found.info);
        resolved = true; // not before: if it can't be compiled, the reference is fine
      }
      if (target === undefined) return fail(st, inst, loc, "$ref", `cannot resolve reference ${quote(ref)}`);
      if (++st.depth > MAX_DEPTH) {
        st.depth--;
        return fail(st, inst, loc, "$ref", "schema references are nested too deeply (possible infinite loop)");
      }
      try {
        return target(inst, st, ann);
      } finally {
        st.depth--;
      }
    };
  }

  private dynamicRefValidator(ref: string, from: Info, loc: string): Validator {
    const r = resolveRef(from.resource.uri, ref);
    const fragment = r?.[1] ?? "";
    const isAnchor = fragment !== "" && !fragment.startsWith("/");
    let initial: { schema: unknown; info: Info } | undefined;
    let looked = false;
    return (inst, st, ann) => {
      if (!looked) {
        looked = true;
        initial = this.lookup(ref, from);
      }
      if (initial === undefined) return fail(st, inst, loc, "$dynamicRef", `cannot resolve reference ${quote(ref)}`);
      st.effort.spend(st.dyn.length);
      let schema = initial.schema;
      let info = initial.info;
      // Bookending: only dynamic if the initial target is itself a $dynamicAnchor.
      if (isAnchor && initial.info.resource.dynamicAnchors.get(fragment) === schema) {
        for (const scope of st.dyn) {
          const found = scope.dynamicAnchors.get(fragment);
          if (found !== undefined) {
            schema = found;
            info = (isObj(found) && this.infos.get(found)) || { resource: scope, pointer: "" };
            break;
          }
        }
      }
      if (++st.depth > MAX_DEPTH) {
        st.depth--;
        return fail(st, inst, loc, "$dynamicRef", "schema references are nested too deeply (possible infinite loop)");
      }
      try {
        return this.compile(schema, info)(inst, st, ann);
      } finally {
        st.depth--;
      }
    };
  }

  // -------------------------------------------------------------------------

  private addTypeChecks(s: Obj, d: Dialect, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    if (has("type")) {
      const types = (Array.isArray(s["type"]) ? s["type"] : [s["type"]]).filter((t): t is string => typeof t === "string");
      const nullable = d === "oas3.0" && s["nullable"] === true;
      const allowed = nullable && !types.includes("null") ? [...types, "null"] : types;
      checks.push((inst, st) => {
        for (const t of allowed) if (matchesType(inst, t)) return true;
        return fail(st, inst, loc, "type", `must be ${allowed.join(" or ")} (got ${typeName(inst)})`);
      });
    }
    if (has("enum") && Array.isArray(s["enum"])) {
      const values = s["enum"] as unknown[];
      const set = new Set(values.map(canonicalValue));
      const listed = values.length <= 10 ? values.map(show).join(", ") : values.slice(0, 10).map(show).join(", ") + ", …";
      checks.push((inst, st) => (set.has(canonicalNode(inst, st.effort)) ? true : fail(st, inst, loc, "enum", `must be one of: ${listed}`)));
    }
    if (d === "2020-12" && has("const")) {
      const c = canonicalValue(s["const"]);
      const shown = show(s["const"]);
      checks.push((inst, st) => (canonicalNode(inst, st.effort) === c ? true : fail(st, inst, loc, "const", `must be ${shown}`)));
    }
  }

  private addNumberChecks(s: Obj, d: Dialect, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    const num = (k: string): number | undefined => (has(k) && typeof s[k] === "number" ? (s[k] as number) : undefined);
    const legacy = d !== "2020-12";
    const max = num("maximum");
    const min = num("minimum");
    const exMaxBool = legacy && s["exclusiveMaximum"] === true;
    const exMinBool = legacy && s["exclusiveMinimum"] === true;
    const exMax = legacy ? undefined : num("exclusiveMaximum");
    const exMin = legacy ? undefined : num("exclusiveMinimum");
    const multipleOf = num("multipleOf");
    if (max === undefined && min === undefined && exMax === undefined && exMin === undefined && multipleOf === undefined) return;
    checks.push((inst, st) => {
      if (inst.kind !== "scalar" || typeof inst.value !== "number") return true;
      const v = inst.value;
      let ok = true;
      const check = (cond: boolean, kw: string, msg: string): void => {
        if (!cond) ok = fail(st, inst, loc, kw, msg) && ok;
      };
      if (max !== undefined) check(exMaxBool ? v < max : v <= max, exMaxBool ? "exclusiveMaximum" : "maximum", `must be ${exMaxBool ? "<" : "<="} ${max} (got ${v})`);
      if (min !== undefined) check(exMinBool ? v > min : v >= min, exMinBool ? "exclusiveMinimum" : "minimum", `must be ${exMinBool ? ">" : ">="} ${min} (got ${v})`);
      if (exMax !== undefined) check(v < exMax, "exclusiveMaximum", `must be < ${exMax} (got ${v})`);
      if (exMin !== undefined) check(v > exMin, "exclusiveMinimum", `must be > ${exMin} (got ${v})`);
      if (multipleOf !== undefined) check(isMultiple(v, multipleOf), "multipleOf", `must be a multiple of ${multipleOf}`);
      return ok;
    });
  }

  private addStringChecks(s: Obj, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    const minLength = has("minLength") && typeof s["minLength"] === "number" ? s["minLength"] : undefined;
    const maxLength = has("maxLength") && typeof s["maxLength"] === "number" ? s["maxLength"] : undefined;
    const pattern = has("pattern") && typeof s["pattern"] === "string" ? s["pattern"] : undefined;
    const format = has("format") && typeof s["format"] === "string" && this.options.assertFormats ? s["format"] : undefined;
    const formatCheck = format !== undefined ? FORMATS[format] : undefined;
    if (minLength === undefined && maxLength === undefined && pattern === undefined && formatCheck === undefined) return;
    const re = pattern !== undefined ? this.regex(pattern) : undefined;
    checks.push((inst, st) => {
      if (inst.kind !== "scalar" || typeof inst.value !== "string") return true;
      const v = inst.value;
      st.effort.spend(v.length / 32);
      let ok = true;
      if (minLength !== undefined || maxLength !== undefined) {
        const n = codePoints(v);
        if (minLength !== undefined && n < minLength) ok = fail(st, inst, loc, "minLength", `must be at least ${minLength} characters long (got ${n})`) && ok;
        if (maxLength !== undefined && n > maxLength) ok = fail(st, inst, loc, "maxLength", `must be at most ${maxLength} characters long (got ${n})`) && ok;
      }
      if (re !== undefined && meets(re, v, st) === false) ok = fail(st, inst, loc, "pattern", `must match pattern ${quote(pattern as string)}`) && ok;
      if (formatCheck !== undefined && !formatCheck(v)) ok = fail(st, inst, loc, "format", `must be a valid ${format}`) && ok;
      return ok;
    });
  }

  private addArrayChecks(s: Obj, info: Info, d: Dialect, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    const minItems = has("minItems") && typeof s["minItems"] === "number" ? s["minItems"] : undefined;
    const maxItems = has("maxItems") && typeof s["maxItems"] === "number" ? s["maxItems"] : undefined;
    const unique = has("uniqueItems") && s["uniqueItems"] === true;
    if (minItems !== undefined || maxItems !== undefined || unique) {
      checks.push((inst, st) => {
        if (inst.kind !== "array") return true;
        const n = inst.items.length;
        let ok = true;
        if (minItems !== undefined && n < minItems) ok = fail(st, inst, loc, "minItems", `must have at least ${minItems} item${minItems === 1 ? "" : "s"} (got ${n})`) && ok;
        if (maxItems !== undefined && n > maxItems) ok = fail(st, inst, loc, "maxItems", `must have at most ${maxItems} item${maxItems === 1 ? "" : "s"} (got ${n})`) && ok;
        if (unique) {
          const seen = new Map<string, number>();
          for (let i = 0; i < n; i++) {
            if (st.effort.out) {
              st.guesses.count++;
              break;
            }
            const key = canonicalNode(inst.items[i] as Node, st.effort);
            const prev = seen.get(key);
            if (prev !== undefined) {
              ok = fail(st, inst, loc, "uniqueItems", `items at index ${prev} and ${i} must be unique`) && ok;
              break;
            }
            seen.set(key, i);
          }
        }
        return ok;
      });
    }

    // Positional items.
    let prefix: Validator[] = [];
    let rest: Validator | undefined;
    let restKeyword = "items";
    if (d === "2020-12") {
      if (has("prefixItems") && Array.isArray(s["prefixItems"])) prefix = (s["prefixItems"] as unknown[]).map((x, i) => this.sub(info, x, "prefixItems", i));
      if (has("items")) {
        if (Array.isArray(s["items"])) prefix = (s["items"] as unknown[]).map((x, i) => this.sub(info, x, "items", i));
        else rest = this.sub(info, s["items"], "items");
      }
    } else if (has("items")) {
      if (Array.isArray(s["items"])) {
        prefix = (s["items"] as unknown[]).map((x, i) => this.sub(info, x, "items", i));
        if (d === "draft-04" && has("additionalItems")) {
          rest = this.sub(info, s["additionalItems"], "additionalItems");
          restKeyword = "additionalItems";
        }
      } else rest = this.sub(info, s["items"], "items");
    }
    if (prefix.length > 0 || rest !== undefined) {
      const restFalse = (d === "2020-12" ? s["items"] : restKeyword === "additionalItems" ? s["additionalItems"] : s["items"]) === false;
      checks.push((inst, st, ann) => {
        if (inst.kind !== "array") return true;
        let ok = true;
        const n = inst.items.length;
        st.effort.spend(n);
        const p = Math.min(prefix.length, n);
        for (let i = 0; i < p; i++) {
          st.path.push(i);
          const good = (prefix[i] as Validator)(inst.items[i] as Node, st, null);
          st.path.pop();
          if (!good) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        if (ann !== null && p > ann.items) ann.items = p;
        if (rest !== undefined && n > prefix.length) {
          if (restFalse) {
            const allowed = prefix.length;
            ok = fail(st, inst, loc, restKeyword, allowed === 0 ? "must be empty" : `must have at most ${allowed} item${allowed === 1 ? "" : "s"} (got ${n})`) && ok;
          } else {
            for (let i = prefix.length; i < n; i++) {
              st.path.push(i);
              const good = rest(inst.items[i] as Node, st, null);
              st.path.pop();
              if (!good) {
                ok = false;
                if (st.errs === null) return false;
              }
            }
          }
          if (ann !== null && ok) ann.allItems = true;
        }
        return ok;
      });
    }

    if (d === "2020-12" && has("contains")) {
      const contains = this.sub(info, s["contains"], "contains");
      const minC = has("minContains") && typeof s["minContains"] === "number" ? s["minContains"] : 1;
      const maxC = has("maxContains") && typeof s["maxContains"] === "number" ? s["maxContains"] : undefined;
      checks.push((inst, st, ann) => {
        if (inst.kind !== "array") return true;
        st.effort.spend(inst.items.length);
        const quiet = quietState(st);
        const start = st.guesses.count;
        let count = 0;
        let unsure = 0;
        for (let i = 0; i < inst.items.length; i++) {
          const before = st.guesses.count;
          st.path.push(i);
          const good = contains(inst.items[i] as Node, quiet, null);
          st.path.pop();
          if (good) {
            count++;
            if (st.guesses.count > before) unsure++;
            if (ann !== null) (ann.contained ??= new Set()).add(i);
          } else st.guesses.count = before;
        }
        if (count < minC) {
          return fail(st, inst, loc, "contains", `must contain at least ${minC} item${minC === 1 ? "" : "s"} matching the "contains" schema (found ${count})`);
        }
        if (maxC !== undefined && count - unsure > maxC) {
          return fail(st, inst, loc, "maxContains", `must contain at most ${maxC} item${maxC === 1 ? "" : "s"} matching the "contains" schema (found ${count})`);
        }
        // Those that match for certain are enough, and there can't be too many
        if (ann === null && count - unsure >= minC && (maxC === undefined || count <= maxC)) st.guesses.count = start;
        return true;
      });
    }
  }

  private addObjectChecks(s: Obj, info: Info, d: Dialect, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    const props = has("properties") && isObj(s["properties"]) ? (s["properties"] as Obj) : undefined;
    const propNames = props ? Object.keys(props) : [];
    const propValidators = propNames.map((k) => this.sub(info, (props as Obj)[k], "properties", k));
    /** Their order: problems are told in the order of the schema. */
    const propAt = new Map(propNames.map((k, i) => [k, i]));
    const patterns =
      d !== "oas3.0" && has("patternProperties") && isObj(s["patternProperties"])
        ? Object.entries(s["patternProperties"] as Obj).map(([p, x]) => {
            const re = this.regex(p);
            return { re, v: this.sub(info, x, "patternProperties", p) };
          })
        : [];
    const additional = has("additionalProperties") ? s["additionalProperties"] : undefined;
    const additionalV = additional !== undefined && additional !== false ? this.sub(info, additional, "additionalProperties") : undefined;

    if (props !== undefined || patterns.length > 0 || additional !== undefined) {
      checks.push((inst, st, ann) => {
        if (inst.kind !== "object") return true;
        st.effort.spend(propNames.length);
        let ok = true;
        const present = presentIn(inst, propNames, propAt);
        for (let n = 0; n < present.length; n++) {
          const entry = present[n] as Entry;
          const { key } = entry;
          addProp(ann, key);
          st.path.push(key);
          const good = (propValidators[propAt.get(key) as number] as Validator)(entry.value, st, null);
          st.path.pop();
          if (!good) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        if (patterns.length > 0 || additional !== undefined) {
          for (const e of inst.entries) {
            st.effort.spend(1 + patterns.length * (1 + e.key.length / 32));
            let matched = propAt.has(e.key);
            for (const p of patterns) {
              if (st.effort.out) {
                st.guesses.count++;
                matched = true;
                break;
              }
              const is = meets(p.re, e.key, st);
              if (is === false) continue;
              matched = true;
              addProp(ann, e.key);
              if (is === undefined) continue; // it isn't known whether it is about this property, so that isn't wrong
              st.path.push(e.key);
              const good = p.v(e.value, st, null);
              st.path.pop();
              if (!good) {
                ok = false;
                if (st.errs === null) return false;
              }
            }
            if (matched || additional === undefined) continue;
            addProp(ann, e.key);
            if (additional === false) {
              st.path.push(e.key);
              ok = fail(st, e.value, loc, "additionalProperties", `property ${quote(e.key)} is not allowed`) && ok;
              st.path.pop();
              if (!ok && st.errs === null) return false;
            } else if (additionalV !== undefined) {
              st.path.push(e.key);
              const good = additionalV(e.value, st, null);
              st.path.pop();
              if (!good) {
                ok = false;
                if (st.errs === null) return false;
              }
            }
          }
        }
        return ok;
      });
    }

    const required = has("required") && Array.isArray(s["required"]) ? (s["required"] as unknown[]).filter((r): r is string => typeof r === "string") : [];
    const minP = has("minProperties") && typeof s["minProperties"] === "number" ? s["minProperties"] : undefined;
    const maxP = has("maxProperties") && typeof s["maxProperties"] === "number" ? s["maxProperties"] : undefined;
    if (required.length > 0 || minP !== undefined || maxP !== undefined) {
      // In OAS, required readOnly properties apply to responses only (and writeOnly to requests only).
      const readOnly = new Set<string>();
      const writeOnly = new Set<string>();
      if (d !== "draft-04" && props !== undefined) {
        for (const r of required) {
          const p = this.flagSource(props[r], this.below(info, props[r], "properties", r));
          if (p?.["readOnly"] === true) readOnly.add(r);
          if (p?.["writeOnly"] === true) writeOnly.add(r);
        }
      }
      checks.push((inst, st) => {
        if (inst.kind !== "object") return true;
        st.effort.spend(required.length + (minP !== undefined || maxP !== undefined ? inst.entries.length : 0));
        let ok = true;
        for (const r of required) {
          if (getEntry(inst, r) !== undefined) continue;
          if (st.direction === "input" && readOnly.has(r)) continue;
          if (st.direction === "output" && writeOnly.has(r)) continue;
          if (d !== "draft-04" && this.excused(r, inst, s, info, st)) continue;
          ok = fail(st, inst, loc, "required", `missing required property ${quote(r)}`) && ok;
          if (!ok && st.errs === null) return false;
        }
        if (minP !== undefined || maxP !== undefined) {
          const n = new Set(inst.entries.map((e) => e.key)).size;
          if (minP !== undefined && n < minP) ok = fail(st, inst, loc, "minProperties", `must have at least ${minP} propert${minP === 1 ? "y" : "ies"} (got ${n})`) && ok;
          if (maxP !== undefined && n > maxP) ok = fail(st, inst, loc, "maxProperties", `must have at most ${maxP} propert${maxP === 1 ? "y" : "ies"} (got ${n})`) && ok;
        }
        return ok;
      });
    }

    // dependentRequired / dependentSchemas (2020) and dependencies (draft-04).
    const depReq: [string, string[]][] = [];
    const depSchemas: [string, Validator][] = [];
    const addDeps = (src: unknown, kw: string, schemasAllowed: boolean, arraysAllowed: boolean): void => {
      if (!isObj(src)) return;
      for (const [k, v] of Object.entries(src)) {
        if (Array.isArray(v) && arraysAllowed) depReq.push([k, v.filter((x): x is string => typeof x === "string")]);
        else if (schemasAllowed && !Array.isArray(v)) depSchemas.push([k, this.sub(info, v, kw, k)]);
      }
    };
    if (d === "2020-12") {
      if (has("dependentRequired")) addDeps(s["dependentRequired"], "dependentRequired", false, true);
      if (has("dependentSchemas")) addDeps(s["dependentSchemas"], "dependentSchemas", true, false);
    } else if (d === "draft-04" && has("dependencies")) addDeps(s["dependencies"], "dependencies", true, true);
    if (depReq.length > 0 || depSchemas.length > 0) {
      checks.push((inst, st, ann) => {
        if (inst.kind !== "object") return true;
        let ok = true;
        st.effort.spend(depReq.length + depSchemas.length);
        for (const [k, reqs] of depReq) {
          if (getEntry(inst, k) === undefined) continue;
          st.effort.spend(reqs.length);
          for (const r of reqs) {
            if (getEntry(inst, r) === undefined) {
              ok = fail(st, inst, loc, d === "2020-12" ? "dependentRequired" : "dependencies", `property ${quote(r)} is required when ${quote(k)} is present`) && ok;
              if (st.errs === null) return false;
            }
          }
        }
        for (const [k, v] of depSchemas) {
          if (getEntry(inst, k) === undefined) continue;
          if (!v(inst, st, ann)) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        return ok;
      });
    }

    if (d === "2020-12" && has("propertyNames")) {
      const names = this.sub(info, s["propertyNames"], "propertyNames");
      checks.push((inst, st) => {
        if (inst.kind !== "object") return true;
        let ok = true;
        st.effort.spend(inst.entries.length);
        for (const e of inst.entries) {
          const keyNode: Node = { kind: "scalar", value: e.key, range: e.keyRange };
          st.path.push(e.key);
          const before = st.errs?.length ?? 0;
          const good = names(keyNode, st, null);
          if (!good && st.errs !== null) {
            for (let i = before; i < st.errs.length; i++) {
              const err = st.errs[i] as SchemaError;
              st.effort.spend((e.key.length + err.message.length) / 32);
              st.errs[i] = { ...err, message: `property name ${quote(e.key)} ${err.message}` };
            }
          }
          st.path.pop();
          if (!good) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        return ok;
      });
    }
  }

  /** Whether another member of an `allOf` says that a required property doesn't belong in this direction. */
  private excused(name: string, inst: Node, schema: Obj, info: Info, st: State): boolean {
    if (st.direction === undefined) return false;
    const flag = st.direction === "input" ? "readOnly" : "writeOnly";
    if (this.flagsOf(schema, info)[flag].has(name)) return true;
    for (let w = st.whole; w !== undefined && w.inst === inst; w = w.up) {
      st.effort.spend(1);
      if (this.flagsOf(w.schema, w.info)[flag].has(name)) return true;
    }
    return false;
  }

  private readonly flags = new WeakMap<object, { readonly readOnly: Set<string>; readonly writeOnly: Set<string> }>();

  /** The properties with these flags, in a schema and what it takes over with `allOf` and `$ref`. */
  private flagsOf(schema: Obj, info: Info): { readonly readOnly: Set<string>; readonly writeOnly: Set<string> } {
    const known = this.flags.get(schema);
    if (known !== undefined) return known;
    const out = { readOnly: new Set<string>(), writeOnly: new Set<string>() };
    const seen = new Set<unknown>();
    const left: { schema: unknown; info: Info }[] = [{ schema, info }];
    for (let next = left.pop(); next !== undefined && seen.size < 1000; next = left.pop()) {
      const { schema: s, info } = next;
      if (!isObj(s) || seen.has(s)) continue;
      seen.add(s);
      if (isObj(s["properties"])) {
        for (const [name, p] of Object.entries(s["properties"])) {
          const source = this.flagSource(p, this.below(info, p, "properties", name));
          if (source?.["readOnly"] === true) out.readOnly.add(name);
          if (source?.["writeOnly"] === true) out.writeOnly.add(name);
        }
      }
      if (Array.isArray(s["allOf"])) s["allOf"].forEach((x, i) => left.push({ schema: x, info: this.below(info, x, "allOf", i) }));
      if (typeof s["$ref"] === "string") {
        const found = this.lookup(s["$ref"], info);
        if (found !== undefined) left.push(found);
      }
    }
    this.flags.set(schema, out);
    return out;
  }

  /** Follow a $ref (one level) to read readOnly/writeOnly flags of a property schema. */
  private flagSource(prop: unknown, info: Info): Obj | undefined {
    if (!isObj(prop)) return undefined;
    if (typeof prop["$ref"] === "string" && !("readOnly" in prop) && !("writeOnly" in prop)) {
      const found = this.lookup(prop["$ref"], info);
      return isObj(found?.schema) ? found.schema : undefined;
    }
    return prop;
  }

  private addApplicators(s: Obj, info: Info, d: Dialect, has: (k: string) => boolean, loc: string, checks: Validator[]): void {
    if (has("allOf") && Array.isArray(s["allOf"])) {
      const subs = (s["allOf"] as unknown[]).map((x, i) => this.sub(info, x, "allOf", i));
      checks.push((inst, st, ann) => {
        let ok = true;
        const up = st.whole;
        st.whole = { inst, schema: s, info, up };
        for (const v of subs) {
          if (!v(inst, st, ann)) {
            ok = false;
            if (st.errs === null) break;
          }
        }
        st.whole = up;
        return ok;
      });
    }
    if (has("anyOf") && Array.isArray(s["anyOf"])) {
      const subs = (s["anyOf"] as unknown[]).map((x, i) => this.sub(info, x, "anyOf", i));
      checks.push((inst, st, ann) => {
        const quiet = quietState(st);
        const start = st.guesses.count;
        let any = false;
        let sure = false;
        for (const v of subs) {
          const a = ann !== null ? newAnn() : null;
          const before = st.guesses.count;
          if (v(inst, quiet, a)) {
            any = true;
            sure ||= st.guesses.count === before;
            if (ann !== null && a !== null) mergeAnn(ann, a, st.effort);
            else if (sure) break;
          } else st.guesses.count = before;
        }
        // With `ann`, a guess can still decide which properties are evaluated
        if (sure && ann === null) st.guesses.count = start;
        if (any) return true;
        return reportBest(st, inst, subs, loc, "anyOf");
      });
    }
    if (has("oneOf") && Array.isArray(s["oneOf"])) {
      const subs = (s["oneOf"] as unknown[]).map((x, i) => this.sub(info, x, "oneOf", i));
      checks.push((inst, st, ann) => {
        const quiet = quietState(st);
        const passed: number[] = [];
        const anns: Ann[] = [];
        let unsure = 0;
        for (let i = 0; i < subs.length; i++) {
          const a = ann !== null ? newAnn() : null;
          const before = st.guesses.count;
          if ((subs[i] as Validator)(inst, quiet, a)) {
            passed.push(i);
            if (a !== null) anns.push(a);
            if (st.guesses.count > before) unsure++;
          } else st.guesses.count = before;
        }
        if (passed.length > 0 && passed.length - unsure <= 1) {
          if (ann !== null) for (const a of anns) mergeAnn(ann, a, st.effort);
          return true;
        }
        if (passed.length > 1) {
          return fail(st, inst, loc, "oneOf", `must match exactly one schema in oneOf (matched ${passed.length}: ${passed.join(", ")})`);
        }
        return reportBest(st, inst, subs, loc, "oneOf");
      });
    }
    if (has("not")) {
      const not = this.sub(info, s["not"], "not");
      checks.push((inst, st) => {
        const before = st.guesses.count;
        if (!not(inst, quietState(st), null)) {
          st.guesses.count = before;
          return true;
        }
        return st.guesses.count > before || fail(st, inst, loc, "not", 'must not match the schema in "not"');
      });
    }
    if (d === "2020-12" && has("if")) {
      const cond = this.sub(info, s["if"], "if");
      const then = has("then") ? this.sub(info, s["then"], "then") : undefined;
      const els = has("else") ? this.sub(info, s["else"], "else") : undefined;
      checks.push((inst, st, ann) => {
        const a = ann !== null ? newAnn() : null;
        const before = st.guesses.count;
        const met = cond(inst, quietState(st), a);
        if (met && st.guesses.count > before) {
          // One of `then` and `else` counts, and it isn't known which
          const quiet = quietState(st);
          const [t, e] = [then, els].map((v) => {
            const own = ann !== null ? newAnn() : null;
            return { good: v === undefined || v(inst, quiet, own), own };
          }) as [{ good: boolean; own: Ann | null }, { good: boolean; own: Ann | null }];
          if (!t.good && !e.good) return st.errs !== null && (then as Validator)(inst, st, null); // again for its errors, but not at each level
          if (ann !== null) for (const x of [a, t.good ? t.own : null, e.good ? e.own : null]) if (x !== null) mergeAnn(ann, x, st.effort);
          return true;
        }
        st.guesses.count = before;
        if (met) {
          if (ann !== null && a !== null) mergeAnn(ann, a, st.effort);
          return then === undefined || then(inst, st, ann);
        }
        return els === undefined || els(inst, st, ann);
      });
    }
  }

  private unevaluatedChecks(s: Obj, info: Info, has: (k: string) => boolean, loc: string): Validator | null {
    const up = has("unevaluatedProperties") ? s["unevaluatedProperties"] : undefined;
    const ui = has("unevaluatedItems") ? s["unevaluatedItems"] : undefined;
    if (up === undefined && ui === undefined) return null;
    const upV = up !== undefined && up !== false ? this.sub(info, up, "unevaluatedProperties") : undefined;
    const uiV = ui !== undefined && ui !== false ? this.sub(info, ui, "unevaluatedItems") : undefined;
    return (inst, st, ann) => {
      if (ann === null) return true;
      st.effort.spend(inst.kind === "object" ? inst.entries.length : inst.kind === "array" ? inst.items.length : 0);
      let ok = true;
      if (up !== undefined && inst.kind === "object" && !ann.allProps) {
        for (const e of inst.entries) {
          if (ann.props?.has(e.key)) continue;
          st.path.push(e.key);
          const good = up === false ? fail(st, e.value, loc, "unevaluatedProperties", `property ${quote(e.key)} is not allowed`) : (upV as Validator)(e.value, st, null);
          st.path.pop();
          if (!good) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        if (ok) ann.allProps = true;
      }
      if (ui !== undefined && inst.kind === "array" && !ann.allItems) {
        for (let i = ann.items; i < inst.items.length; i++) {
          if (ann.contained?.has(i)) continue;
          st.path.push(i);
          const good = ui === false ? fail(st, inst.items[i] as Node, loc, "unevaluatedItems", `item at index ${i} is not allowed`) : (uiV as Validator)(inst.items[i] as Node, st, null);
          st.path.pop();
          if (!good) {
            ok = false;
            if (st.errs === null) return false;
          }
        }
        if (ok) ann.allItems = true;
      }
      return ok;
    };
  }
}

// ---------------------------------------------------------------------------

function matchesType(inst: Node, t: string): boolean {
  switch (t) {
    case "object":
      return inst.kind === "object";
    case "array":
      return inst.kind === "array";
    case "null":
      return inst.kind === "scalar" && inst.value === null;
    case "boolean":
      return inst.kind === "scalar" && typeof inst.value === "boolean";
    case "string":
      return inst.kind === "scalar" && typeof inst.value === "string";
    case "number":
      return inst.kind === "scalar" && typeof inst.value === "number";
    case "integer":
      return inst.kind === "scalar" && typeof inst.value === "number" && Number.isInteger(inst.value);
    default:
      return false;
  }
}

/**
 * Exact decimal check: numbers are compared as the decimals they are written as
 * (0.3 is a multiple of 0.1; 8.75000000000001 is not a multiple of 0.25).
 */
function isMultiple(v: number, m: number): boolean {
  if (m <= 0 || !Number.isFinite(v) || !Number.isFinite(m)) return false;
  if (Number.isSafeInteger(v) && Number.isSafeInteger(m)) return v % m === 0;
  const [mv, ev] = decimal(v);
  const [mm, em] = decimal(m);
  if (mv === 0n) return true;
  const shift = ev - em;
  if (shift > 1000 || shift < -1000) return false;
  return shift >= 0 ? (mv * 10n ** BigInt(shift)) % mm === 0n : mv % (mm * 10n ** BigInt(-shift)) === 0n;
}

/** x = mantissa * 10^exponent, from the shortest round-trip representation. */
function decimal(x: number): [bigint, number] {
  const m = /^-?(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x));
  if (m === null) return [0n, 0];
  const frac = m[2] ?? "";
  return [BigInt((m[1] ?? "0") + frac), Number(m[3] ?? "0") - frac.length];
}

function fail(st: State, inst: Node, loc: string, keyword: string, message: string): false {
  if (st.errs !== null) {
    // Names of properties can be long, and an error has all those that lead to it
    st.effort.spend(message.length / 32 + st.path.reduce<number>((n, p) => n + 1 + (typeof p === "string" ? p.length / 32 : 0), 0));
    if (st.effort.out && st.errs.length > 0) return false; // it is wrong, which the others already say
    st.errs.push({ instancePointer: st.path.slice(), schemaPointer: `${loc}/${keyword}`, keyword, message, instance: inst });
  }
  return false;
}

function quietState(st: State): State {
  return st.errs === null ? st : { errs: null, path: st.path, dyn: st.dyn, direction: st.direction, depth: st.depth, level: st.level, guesses: st.guesses, effort: st.effort, whole: st.whole };
}

/**
 * All branches of anyOf/oneOf failed: report the most relevant branch's errors
 * instead of all of them. A branch that fails only on `type` at this very
 * instance is the least relevant; otherwise prefer the deepest errors, then the fewest.
 */
function reportBest(st: State, inst: Node, subs: readonly Validator[], loc: string, keyword: string): false {
  if (st.errs === null) return false;
  const depth = st.path.length;
  const branches = subs.map((v) => {
    const errs: SchemaError[] = [];
    v(inst, { errs, path: st.path, dyn: st.dyn, direction: st.direction, depth: st.depth, level: st.level, guesses: st.guesses, effort: st.effort, whole: st.whole }, null);
    st.effort.spend(errs.length);
    const shallow = errs.length > 0 && errs.every((e) => e.instancePointer.length === depth);
    const shallowType = shallow && errs.every((e) => e.keyword === "type" || e.keyword === "false");
    // A Reference-object branch ({ required: ["$ref"] }) is irrelevant for an instance without $ref.
    const refOnly = shallow && errs.every((e) => e.keyword === "required" && e.message === 'missing required property "$ref"');
    const valuesOnly = shallow && errs.every((e) => e.keyword === "enum" || e.keyword === "const");
    const maxDepth = errs.reduce((m, e) => Math.max(m, e.instancePointer.length), 0);
    return { errs, shallowType, irrelevant: shallowType || refOnly, valuesOnly, maxDepth };
  });
  const generic = `must match ${keyword === "oneOf" ? "exactly one" : "at least one"} of the allowed schemas`;
  if (branches.every((b) => b.shallowType)) {
    const expected = new Set<string>();
    for (const b of branches) {
      for (const e of b.errs) {
        const m = /^must be (.+) \(got /.exec(e.message);
        if (m?.[1]) for (const t of m[1].split(" or ")) expected.add(t);
      }
    }
    const msg = expected.size > 0 ? `must be ${[...expected].join(" or ")} (got ${typeName(inst)})` : generic;
    return fail(st, inst, loc, keyword, msg);
  }
  // Every branch is an enum/const (e.g. oneOf: [{ enum: [A] }, { enum: [B] }]): list all allowed values.
  const relevant = branches.filter((b) => !b.irrelevant);
  if (relevant.length > 1 && relevant.every((b) => b.valuesOnly)) {
    const values = new Set<string>();
    for (const b of relevant) {
      for (const e of b.errs) {
        const m = e.keyword === "enum" ? /^must be one of: (.+)$/.exec(e.message) : /^must be (.+)$/.exec(e.message);
        if (m?.[1]) for (const v of m[1].split(", ")) values.add(v);
      }
    }
    if (values.size > 0) return fail(st, inst, loc, keyword, `must be one of: ${[...values].join(", ")}`);
  }
  let best: (typeof branches)[number] | undefined;
  for (const b of branches) {
    if (best === undefined) best = b;
    else if (b.irrelevant !== best.irrelevant) {
      if (!b.irrelevant) best = b;
    } else if (b.maxDepth !== best.maxDepth) {
      if (b.maxDepth > best.maxDepth) best = b;
    } else if (b.errs.length < best.errs.length) best = b;
  }
  if (best === undefined || best.errs.length === 0) return fail(st, inst, loc, keyword, generic);
  for (const e of best.errs) st.errs.push(e); // there can be more than a call can have arguments
  return false;
}
