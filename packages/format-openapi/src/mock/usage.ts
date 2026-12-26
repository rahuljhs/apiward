/** Counts what recorded requests and answers use of a contract: operations, parameters, answers, media types, properties and values. */
import { Effort, fromValue, parseJson, unknownUse, type ApiUsage, type Compared, type Exchange, type Node, type Observed, type PointerSegment, type RawChange, type TrafficOperation, type UsageSummary } from "@apiward/engine";
import { normalizeTemplate } from "../diff/catalog.ts";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { isObj, step, type Obj, type Place, type Places } from "./place.ts";
import { scalar } from "./read.ts";
import { fittingMedia, headerOf, isWrongJson, mediaType, type Media, type RequestCheck } from "./request.ts";

/** An operation as the comparison with traffic knows it. */
export interface Called extends TrafficOperation {
  readonly place: Place;
  readonly item: Place;
  readonly all: ReadonlyMap<string, Place>;
  readonly check: RequestCheck;
  media(response: Place): readonly Media[];
}

/** `any`: requests, whether it was in what was sent or in the answer. */
type Flow = "input" | "output" | "any";
type Counts = Record<Flow, number>;

/** Steps to look into the bodies of one request, and into those of all together beyond what each has. */
const STEPS = 100_000;
const MORE_STEPS = 20_000_000;
const VALIDATION = 5_000_000;
/** Schemas to follow from operations with traffic, to find out which of them can use a shared one. */
const FOLLOWED = 5_000_000;
/** Values of an `enum` that are counted one by one. */
const MOST_VALUES = 10_000;

/** Below these, nobody looks: whether they count depends on more than the value that is there. */
const UNSEEN: ReadonlySet<PointerSegment> = new Set(["not", "if", "then", "else", "dependentSchemas", "patternProperties", "propertyNames", "contains", "unevaluatedProperties", "unevaluatedItems", "contentSchema", "callbacks", "servers", "links", "encoding", "itemSchema"]);
/** Changes that don't hit each use of what they are about: only values with null, or of a type that is gone, or outside of a limit. */
const SOME_USES = /-added$|^(?:additional-properties|nullable|constraint|pattern|format|number-format)-|^(?:type-narrowed|type-widened|enum-removed)$/;
/** These hit what doesn't have it. */
const BECAME_REQUIRED: ReadonlySet<string> = new Set(["request-parameter-became-required", "request-body-became-required", "property-became-required", "property-became-not-read-only"]);
/** What has a part of its own once its owner is seen. */
const OWN_PARTS: ReadonlySet<PointerSegment> = new Set(["properties", "additionalProperties", "items", "prefixItems", "allOf", "oneOf", "anyOf", "content", "headers", "schema"]);
const LISTS = ["allOf", "oneOf", "anyOf"] as const;

/** A part of the contract that is counted. */
class Part {
  /** What has it: how often it could have been there is how often these were. */
  readonly owners = new Set<Part>();
  readonly counts = new Map<Called, Counts>();
  /** The recording can leave it out, by the reason. */
  readonly unsure = new Map<Called, string>();
  /** The values of an `enum`, as JSON. */
  values: Map<string, Part> | undefined;
  /** What is below, made when a value for it is seen. */
  shape: Shape | undefined;
  /** It is a schema, so what isn't read of a body can have it. */
  readonly inValue: boolean;
  /** The last request that counted for it. */
  private readonly last: Counts = { input: 0, output: 0, any: 0 };

  constructor(inValue: boolean) {
    this.inValue = inValue;
  }

  touch(call: Call, flow: "input" | "output"): void {
    for (const f of [flow, "any"] as const) {
      if (this.last[f] === call.number) continue;
      this.last[f] = call.number;
      add(this.counts, call.operation, f);
    }
  }

  sum(scope: ReadonlySet<Called>, flow: Flow): number {
    return sumOf(this.counts, scope, flow);
  }
}

/** Whether a schema has more to say about a value than what is counted. With a discriminator and no variants, the schemas that extend it count, too. */
const isOpen = (schema: Obj) => Object.keys(schema).some((key) => UNSEEN.has(key) || key === "$dynamicRef") || (schema["discriminator"] !== undefined && schema["oneOf"] === undefined && schema["anyOf"] === undefined);

interface Shape {
  readonly ref: Place | undefined;
  readonly also: readonly Place[];
  readonly variants: readonly (readonly Place[])[];
  readonly properties: ReadonlyMap<string, Place>;
  readonly additional: Place | undefined;
  readonly prefix: readonly Place[];
  readonly items: Place | undefined;
  /** It has something that isn't looked into, so not all of a value is counted. */
  readonly open: boolean;
}

/** One request. */
interface Call {
  readonly number: number;
  readonly operation: Called;
}

interface Branch {
  part?: Part;
  readonly below: Map<string, Branch>;
}

function add(counts: Map<Called, Counts>, operation: Called, flow: Flow): void {
  let mine = counts.get(operation);
  if (mine === undefined) counts.set(operation, (mine = { input: 0, output: 0, any: 0 }));
  mine[flow]++;
}

function sumOf(counts: ReadonlyMap<Called, Counts>, scope: ReadonlySet<Called>, flow: Flow): number {
  let sum = 0;
  for (const [operation, own] of counts) if (scope.has(operation)) sum += own[flow];
  return sum;
}

export class Usage implements ApiUsage {
  private readonly places: Places;
  private readonly family: Family;
  private readonly operations: ReadonlyMap<TrafficOperation, Called>;
  private readonly byName = new Map<string, Called>();
  /** Where the parts are, by file and pointer. */
  private readonly files = new Map<string, Branch>();
  private readonly opened = new Set<Called>();
  /** Bodies that weren't looked into, or only in part, by the reason. */
  private readonly unread = { input: new Map<Called, string>(), output: new Map<Called, string>() };
  /** Schemas with conditions that values were for. They can lead to others that aren't counted. */
  private readonly conditional = { input: new Map<Called, Map<unknown, Place>>(), output: new Map<Called, Map<unknown, Place>>() };
  private readonly spare = new Effort(MORE_STEPS);
  private requests = 0;
  private readonly calls = new Map<Called, Counts>();
  private from: string | undefined;
  private to: string | undefined;

  constructor(places: Places, family: Family, operations: readonly Called[]) {
    this.places = places;
    this.family = family;
    this.operations = new Map(operations.map((o) => [o, o]));
    for (const o of operations) {
      this.byName.set(normalizeTemplate(o.label), o);
      this.part(o.place);
    }
  }

  summary(): UsageSummary {
    return { requests: this.requests, operations: { covered: this.calls.size, all: this.operations.size }, ...(this.from !== undefined && this.to !== undefined ? { from: this.from, to: this.to } : {}) };
  }

  // ---------------------------------------------------------------------------
  // Counting

  add(result: Compared, exchange: Exchange): void {
    const operation = result.operations[0] && this.operations.get(result.operations[0]);
    if (operation === undefined) return;
    const { time } = exchange;
    if (time !== undefined) {
      if (this.from === undefined || time < this.from) this.from = time;
      if (this.to === undefined || time > this.to) this.to = time;
    }
    const call: Call = { number: ++this.requests, operation };
    this.open(operation);
    // The answer to a HEAD has no body, whatever GET has
    const flows = exchange.method === "HEAD" ? (["input"] as const) : (["input", "output"] as const);
    for (const flow of flows) {
      add(this.calls, operation, flow);
      this.part(operation.place).touch(call, flow);
    }
    add(this.calls, operation, "any");
    this.places.schemas.together(() => {
      this.request(call, exchange, result.values ?? new Map());
      const answer = result.answer === undefined || exchange.method === "HEAD" ? undefined : operation.all.get(result.answer);
      if (answer !== undefined) this.answer(call, exchange, answer);
    }, new Effort(VALIDATION));
  }

  /** The part at a place, which is made if it isn't there. `owner` is what has it. */
  private part({ uri, pointer }: Pick<Place, "uri" | "pointer">, owner?: Part, inValue = false): Part {
    const at = this.branch(uri, pointer);
    const part = (at.part ??= new Part(inValue));
    if (owner !== undefined) part.owners.add(owner);
    return part;
  }

  /** The deepest part on the way to a place, and what is left of the way. */
  private closest(uri: string, pointer: readonly PointerSegment[]): { readonly part: Part; readonly rest: readonly PointerSegment[] } | undefined {
    let found: ReturnType<Usage["closest"]>;
    let at = this.files.get(uri);
    for (let i = 0; at !== undefined; at = at.below.get(String(pointer[i++]))) {
      if (at.part !== undefined) found = { part: at.part, rest: pointer.slice(i) };
      if (i === pointer.length) break;
    }
    return found;
  }

  private branch(uri: string, pointer: readonly PointerSegment[]): Branch {
    const inside = (all: Map<string, Branch>, key: string): Branch => {
      const known = all.get(key) ?? { below: new Map() };
      all.set(key, known);
      return known;
    };
    return pointer.reduce<Branch>((at, segment) => inside(at.below, String(segment)), inside(this.files, uri));
  }

  /** What a list or a map has, each also under the place of its `$ref`. */
  private listed(owner: Place | undefined, key: string, by: Part, inside: (place: Place, part: Part) => void = () => {}): void {
    const all = this.places.at(owner, key);
    if (all === undefined || typeof all.value !== "object" || all.value === null) return;
    for (const name of Object.keys(all.value)) {
      const use = step(all, name) as Place;
      const place = this.places.at(use);
      const part = this.part(place ?? use, by);
      this.branch(use.uri, use.pointer).part ??= part;
      if (place !== undefined) inside(place, part);
    }
  }

  /** Makes the parts of an operation when its first request is there, so that what isn't used is known too. */
  private open(operation: Called): void {
    if (this.opened.has(operation)) return;
    this.opened.add(operation);
    const { place, item } = operation;
    const own = this.part(place);
    const schema = (of: Place, part: Part) => {
      const at = step(of, "schema");
      if (at !== undefined) this.part(at, part, true);
    };
    const media = (of: Place, part: Part) => this.listed(of, "content", part, schema);
    for (const owner of [item, place]) this.listed(owner, "parameters", own, (at, part) => { schema(at, part); media(at, part); });
    const body = this.places.at(place, "requestBody");
    if (body !== undefined) {
      const part = this.part(body, own);
      const use = step(place, "requestBody") as Place;
      this.branch(use.uri, use.pointer).part ??= part;
      media(body, part);
    }
    this.listed(place, "responses", own, (at, part) => {
      schema(at, part);
      media(at, part);
      this.listed(at, "headers", part, schema);
    });
  }

  private request(call: Call, exchange: Exchange, path: ReadonlyMap<string, string>): void {
    const { operation } = call;
    const { check } = operation;
    const request = { path: exchange.path, query: exchange.query, headers: exchange.headers, body: exchange.body ?? "" };
    const old = this.family === "2.0";
    for (const { parameter, sure, value } of check.sent(request, path)) {
      const part = this.part(parameter.place);
      if (!sure) {
        part.unsure.set(operation, "it is written in a way that isn't read");
        this.unread.input.set(operation, "a parameter isn't read");
      }
      else {
        part.touch(call, "input");
        const schema = old ? parameter.place : step(parameter.place, "schema");
        if (schema === undefined) {
          if (step(parameter.place, "content") !== undefined) this.unread.input.set(operation, "a parameter isn't read");
          continue;
        }
        if (value === undefined) this.unread.input.set(operation, "a parameter isn't read");
        else this.walk(call, "input", schema, fromValue(value));
      }
    }
    for (const p of check.parameters) {
      if (p.in === "cookie" && exchange.headers["cookie"] === undefined) this.part(p.place).unsure.set(operation, "recordings can leave out cookies");
      if (p.in === "formData" && exchange.body === undefined) this.part(p.place).unsure.set(operation, "the recording leaves out request bodies");
    }
    if (check.body === undefined) return;
    if (exchange.body === "") return;
    const body = old ? undefined : this.places.at(operation.place, "requestBody");
    const type = mediaType(exchange.headers["content-type"]);
    if (exchange.body === undefined) {
      const reason = "the recording leaves out request bodies";
      this.unread.input.set(operation, reason);
      // Nor is it known whether there was one
      if (type === undefined) {
        for (const at of [...(body === undefined ? [] : [body]), ...check.body.media.map((m) => m.place)]) this.part(at).unsure.set(operation, reason);
        return;
      }
    }
    if (body !== undefined) this.part(body).touch(call, "input");
    const chosen = check.mediaFor(type);
    if (chosen === undefined) return void this.unread.input.set(operation, "request bodies have a media type that the contract doesn't have");
    this.part(chosen.place).touch(call, "input");
    const schema = this.schemaOf(call, "input", chosen.place);
    if (schema === undefined || exchange.body === undefined) return;
    const actual = type ?? mediaType(chosen.type) ?? "";
    const value = isJson(actual) ? this.json(exchange.body) : this.valueOf(check.bodyOf(request));
    if (value === undefined) this.miss(call, "input", schema, `request bodies in ${chosen.type} aren't read, or have mistakes`);
    else this.walk(call, "input", schema, value);
  }

  private answer(call: Call, { status, answerHeaders: headers, answerBody: body }: Exchange, response: Place): void {
    const { operation } = call;
    this.part(response).touch(call, "output");
    for (const [name, place] of this.places.entries(response, "headers")) {
      const value = headerOf(headers, name);
      const part = this.part(place);
      if (value === undefined) {
        if (name.toLowerCase() === "set-cookie") part.unsure.set(operation, "recordings can leave out cookies");
        continue;
      }
      part.touch(call, "output");
      const read = operation.check.valueOf({ place, name, in: "header" }, value);
      const schema = this.family === "2.0" ? place : step(place, "schema");
      if (read !== undefined && schema !== undefined) this.walk(call, "output", schema, fromValue(read));
    }
    if (status === 204 || status === 304 || body === "") return;
    const all = operation.media(response);
    if (all.length === 0) return;
    const type = mediaType(headerOf(headers, "content-type"));
    const likely = type === undefined ? all : fittingMedia(all, headers["content-type"] ?? "", type);
    const [media] = likely;
    if (media === undefined) return void this.unread.output.set(operation, "answers have a media type that the contract doesn't have");
    // All media types of Swagger 2.0 have one place
    if (likely.length > 1 && this.family !== "2.0") {
      const reason = "answers don't say which of the media types they have";
      for (const m of likely) this.part(m.place).unsure.set(operation, reason);
      return void this.unread.output.set(operation, reason);
    }
    this.part(media.place).touch(call, "output");
    const schema = this.schemaOf(call, "output", media.place);
    if (schema === undefined) return;
    if (body === undefined) return this.miss(call, "output", schema, "the recording leaves out bodies");
    const actual = type ?? mediaType(media.type) ?? "";
    const value = isJson(actual) ? this.json(body) : actual === "text/plain" ? this.valueOf(scalar(this.places.schemas, schema, body).value) : undefined;
    if (value === undefined) this.miss(call, "output", schema, `answers in ${media.type} aren't read, or have mistakes`);
    else this.walk(call, "output", schema, value);
  }

  /** The items of a stream aren't looked into. */
  private schemaOf({ operation }: Call, flow: "input" | "output", media: Place): Place | undefined {
    if (step(media, "itemSchema") !== undefined) this.unread[flow].set(operation, "streams aren't looked into");
    return step(media, "schema");
  }

  /** What is in a body isn't known. One that can only be a text, such as a file, has no parts that somebody could miss. */
  private miss({ operation }: Call, flow: "input" | "output", schema: Place, reason: string): void {
    const { types, properties } = this.places.schemas.shape(schema);
    if (types.size > 0 && properties.size === 0 && !types.has("object") && !types.has("array")) this.part(schema).unsure.set(operation, reason);
    else this.unread[flow].set(operation, reason);
  }

  private json(text: string): Node | undefined {
    const { doc, diagnostics } = parseJson(text, "recording:body");
    return doc === undefined || diagnostics.some(isWrongJson) ? undefined : doc.root;
  }

  private valueOf(value: unknown): Node | undefined {
    return value === undefined ? undefined : fromValue(value);
  }

  /** The parts of a schema that a value uses. */
  private walk(call: Call, flow: "input" | "output", schema: Place, value: Node): void {
    const skipped = (reason: string) => void this.unread[flow].set(call.operation, reason);
    const { schemas } = this.places;
    let steps = STEPS;
    /** False when there is nothing left. */
    const spend = (n: number): boolean => {
      steps -= n;
      if (steps >= 0) return true;
      this.spare.spend(-steps);
      steps = 0;
      return !this.spare.out;
    };
    const left: { readonly at: readonly Place[]; readonly value: Node }[] = [{ at: [schema], value }];
    for (let next = left.pop(); next !== undefined; next = left.pop()) {
      const { value } = next;
      const seen = new Set<Part>();
      const all: Shape[] = [];
      const open = [...next.at];
      for (let place = open.pop(); place !== undefined; place = open.pop()) {
        if (!spend(1)) return skipped("the bodies take too long to look into");
        const part = this.part(place, undefined, true);
        if (seen.has(part)) continue;
        seen.add(part);
        part.touch(call, flow);
        const shape = (part.shape ??= this.shapeOf(place, part));
        if (shape.open) {
          const mine = this.conditional[flow].get(call.operation) ?? new Map<unknown, Place>();
          this.conditional[flow].set(call.operation, mine.set(place.value, place));
        }
        if (part.values !== undefined && value.kind === "scalar") part.values.get(JSON.stringify(value.value))?.touch(call, flow);
        all.push(shape);
        if (shape.ref !== undefined) open.push(shape.ref);
        for (const p of shape.also) open.push(p);
        for (const list of shape.variants) {
          if (!spend(list.length)) return skipped("the bodies take too long to look into");
          const fitting = list.filter((v) => schemas.validateNode(v, value, flow).length === 0);
          if (fitting.length === 0) skipped("a value fits none of the variants of its schema");
          for (const v of fitting) open.push(v);
        }
      }
      if (value.kind === "object") {
        for (const { key, value: own } of value.entries) {
          if (!spend(1 + all.length)) return skipped("the bodies take too long to look into");
          const at = all.flatMap((s) => s.properties.get(key) ?? s.additional ?? []);
          if (at.length > 0) left.push({ at, value: own });
        }
      } else if (value.kind === "array") {
        const items = all.flatMap((s) => (s.prefix.length === 0 ? (s.items ?? []) : []));
        const mixed = all.filter((s) => s.prefix.length > 0);
        for (const [i, own] of value.items.entries()) {
          if (!spend(1 + mixed.length)) return skipped("the bodies take too long to look into");
          const at = mixed.length === 0 ? items : [...items, ...mixed.flatMap((s) => s.prefix[i] ?? s.items ?? [])];
          if (at.length > 0) left.push({ at, value: own });
        }
      }
    }
  }

  /** Also makes the parts right below, so that it is known which of them aren't used. */
  private shapeOf(place: Place, part: Part): Shape {
    const { value } = place;
    const nothing: Shape = { ref: undefined, also: [], variants: [], properties: new Map(), additional: undefined, prefix: [], items: undefined, open: false };
    if (!isObj(value)) return nothing;
    const ref = typeof value["$ref"] === "string" ? this.places.resolve(place.uri, value["$ref"], place.pointer) : undefined;
    // What is next to it doesn't count before 3.1
    if (typeof value["$ref"] === "string" && (this.family === "2.0" || this.family === "3.0")) return { ...nothing, ref };
    const below = (key: string): Place | undefined => {
      const at = step(place, key);
      if (at === undefined || !isObj(at.value)) return undefined;
      this.part(at, part, true);
      return at;
    };
    const list = (key: string): Place[] => {
      const at = step(place, key);
      return at === undefined || !Array.isArray(at.value) ? [] : at.value.map((_, i) => { const one = step(at, i) as Place; this.part(one, part, true); return one; });
    };
    const properties = new Map<string, Place>();
    const described = step(place, "properties");
    if (isObj(described?.value)) for (const name of Object.keys(described.value)) {
      const at = step(described, name) as Place;
      this.part(at, part, true);
      properties.set(name, at);
    }
    const known = [...["enum", "x-extensible-enum"].flatMap((key) => (Array.isArray(value[key]) ? (value[key] as unknown[]) : [])), ...(Object.hasOwn(value, "const") ? [value["const"]] : [])];
    if (known.length > 0 && known.length <= MOST_VALUES) {
      part.values = new Map(known.filter((v) => typeof v !== "object" || v === null).map((v) => {
        const one = new Part(true);
        one.owners.add(part);
        return [JSON.stringify(v), one];
      }));
    }
    const [also, ...variants] = LISTS.map(list) as [Place[], Place[], Place[]];
    return { ref, also, variants: variants.filter((v) => v.length > 0), properties, additional: below("additionalProperties"), prefix: list("prefixItems"), items: below("items"), open: isOpen(value) };
  }

  // ---------------------------------------------------------------------------
  // What it says about a change

  private readonly following = new Effort(FOLLOWED);
  /** Something can't be followed, so any operation can use any definition. */
  private isUnclear = false;
  /** Where the references of a definition lead. */
  private readonly leads = new Map<unknown, readonly unknown[]>();
  private readonly uris = new Map<unknown, string>();
  private leadsFrom(value: unknown, uri: string): readonly unknown[] {
    const known = this.leads.get(value);
    if (known !== undefined) return known;
    const out = new Set<unknown>();
    const left = [value];
    for (let v = left.pop(); v !== undefined; v = left.pop()) {
      this.following.spend(1);
      if (typeof v !== "object" || v === null) continue;
      const ref = isObj(v) ? v["$ref"] : undefined;
      if (isObj(v) && (v["$dynamicRef"] !== undefined || (v["discriminator"] !== undefined && v["oneOf"] === undefined && v["anyOf"] === undefined))) this.isUnclear = true;
      const to = typeof ref === "string" ? this.places.resolve(uri, ref) : undefined;
      if (to !== undefined) {
        out.add(to.value);
        this.uris.set(to.value, to.uri);
      }
      for (const child of Object.values(v)) if (typeof child === "object" && child !== null) left.push(child);
    }
    const found = [...out];
    this.leads.set(value, found);
    return found;
  }

  /** The definitions that operations lead to with what they are sent, or with their answers. Not those of callbacks: others send these. */
  private reach(operations: Iterable<Called>, flow: Flow): ReadonlySet<unknown> {
    return this.follow([...operations].flatMap(({ item, place }) => [...(flow === "output" ? [] : [step(item, "parameters"), step(place, "parameters"), step(place, "requestBody")]), ...(flow === "input" ? [] : [step(place, "responses")])]));
  }

  private follow(roots: Iterable<Place | undefined>): ReadonlySet<unknown> {
    const found = new Set<unknown>();
    const left: unknown[] = [];
    for (const p of roots) if (p !== undefined) for (const to of this.leadsFrom(p.value, p.uri)) left.push(to);
    for (let v = left.pop(); v !== undefined && !this.following.out; v = left.pop()) {
      this.following.spend(1);
      if (found.has(v)) continue;
      found.add(v);
      for (const to of this.leadsFrom(v, this.uris.get(v) as string)) left.push(to);
    }
    return found;
  }

  /** By direction: the operations with traffic that lead to a definition, and what any operation leads to. */
  private readonly users = new Map<Flow, { readonly calls: number; readonly of: ReadonlyMap<unknown, ReadonlySet<Called>>; readonly any: ReadonlySet<unknown> }>();

  private usersIn(flow: Flow) {
    const known = this.users.get(flow);
    if (known?.calls === this.requests) return known;
    const of = new Map<unknown, Set<Called>>();
    for (const o of this.calls.keys()) {
      for (const v of [o.place.value, ...this.reach([o], flow)]) {
        const mine = of.get(v) ?? new Set();
        of.set(v, mine.add(o));
      }
    }
    const made = { calls: this.requests, of, any: known?.any ?? this.reach(this.operations.values(), flow) };
    this.users.set(flow, made);
    return made;
  }

  /** The operations with traffic that can use a shared definition: all of them if that can't be found out. Undefined if only others can, such as webhooks. */
  private usersOf(uri: string, pointer: readonly PointerSegment[], flow: Flow): ReadonlySet<Called> | undefined {
    const { of, any } = this.usersIn(flow);
    // Below an `$id`, references mean something else
    if (this.following.out || this.isUnclear || this.places.withIds) return new Set(this.calls.keys());
    const found = new Set<Called>();
    let isUsed = false;
    let at = this.places.resolve(uri, "#");
    for (const segment of pointer) {
      at = at && step(at, segment);
      isUsed ||= any.has(at?.value);
      for (const o of of.get(at?.value) ?? []) found.add(o);
    }
    return found.size > 0 || isUsed ? found : undefined;
  }

  /** What the schemas with conditions of an operation lead to, for as many of them as there were. */
  private readonly behind = { input: new Map<Called, { readonly size: number; readonly found: ReadonlySet<unknown> }>(), output: new Map<Called, { readonly size: number; readonly found: ReadonlySet<unknown> }>() };

  /** Whether a value of the operation can have had a place through a condition, which isn't looked into. */
  private canHide(operation: Called, flow: "input" | "output", uri: string, pointer: readonly PointerSegment[]): boolean {
    const open = this.conditional[flow].get(operation);
    if (open === undefined) return false;
    let behind = this.behind[flow].get(operation);
    if (behind?.size !== open.size) this.behind[flow].set(operation, (behind = { size: open.size, found: this.follow(open.values()) }));
    if (this.following.out || this.isUnclear || this.places.withIds) return true;
    let at = this.places.resolve(uri, "#");
    return pointer.some((segment) => {
      at = at && step(at, segment);
      return behind.found.has(at?.value);
    });
  }

  observed({ kind, direction, before, details }: RawChange, names: readonly string[]): Observed | undefined {
    if (before === undefined) return undefined;
    const flow: Flow = direction === "input" || direction === "output" ? direction : "any";
    const where = flow === "output" ? "answers" : "requests";
    // "schema Order" and "other schemas" can be used anywhere
    const all = names.length === 0 || names.some((n) => n === "" || n === "other schemas" || n.startsWith("schema "));
    const own = names.flatMap((n) => this.byName.get(normalizeTemplate(n)) ?? []);
    const cannotTell = unknownUse("a recording doesn't show it", where);
    // Webhooks, callbacks and security schemes
    if ((!all && own.length === 0) || (names.length === 0 && direction === "none") || kind.startsWith("reference-") || (this.family === "2.0" && kind.startsWith("media-type-"))) return cannotTell;
    const scope = all ? this.usersOf(before.doc.uri, before.pointer, flow) : new Set(own);
    if (scope === undefined) return cannotTell;
    const covered = own.length > 1 && !all ? { operations: { covered: own.filter((o) => this.calls.has(o)).length, all: own.length } } : {};
    const calls = sumOf(this.calls, scope, flow);
    // Security can be written for the whole API
    if (kind.startsWith("security-")) return { status: calls > 0 ? "seen" : "unobserved", in: where, count: calls, around: true, ...covered };
    const found = this.closest(before.doc.uri, before.pointer);
    if (found?.rest.some((s, i, rest) => UNSEEN.has(s) && rest[i - 1] !== "properties") === true) return unknownUse("it depends on a part of the contract that isn't looked into", where);
    let part = found?.part;
    if (kind === "enum-value-removed" && part !== undefined && part.sum(scope, flow) > 0) {
      const value = details?.before === undefined ? undefined : part.values?.get(JSON.stringify(details.before));
      if (value === undefined) return unknownUse("it isn't known which values were used", where);
      part = value;
    }
    const count = part?.sum(scope, flow) ?? 0;
    let of = 0;
    // Without a part of its own, all that is known is that what it is in wasn't there
    const isInside = found?.rest.some((s, i, rest) => OWN_PARTS.has(s) && rest[i - 1] !== "properties") === true;
    if (!isInside) for (const owner of part?.owners ?? []) of += owner.sum(scope, flow);
    const isMissing = BECAME_REQUIRED.has(kind) && found?.rest.length === 0;
    // What isn't there in what was read can be in what wasn't
    if (calls > 0 && (count === 0 || (isMissing && of > count))) {
      const flows = flow === "any" ? (["input", "output"] as const) : [flow];
      const unread = part?.inValue === false ? [] : flows.flatMap((f) => [...this.unread[f]]);
      const reason = [...(part?.unsure ?? []), ...unread].find(([operation]) => scope.has(operation));
      if (reason !== undefined) return { ...unknownUse(reason[1], where), ...covered };
      const inSchema = part?.inValue !== false;
      if (inSchema && flows.some((f) => [...this.conditional[f].keys()].some((o) => scope.has(o) && (of === 0 || this.canHide(o, f, before.doc.uri, before.pointer))))) return { ...unknownUse("it can be in a part of a schema that isn't looked into", where), ...covered };
    }
    if (isMissing && of > 0) return { status: of > count ? "seen" : "not-seen", in: where, count: Math.max(0, of - count), of, missing: true, ...covered };
    // An operation that is called is still nothing about an answer, a body or an object that never was there
    const status = count > 0 ? "seen" : of > 0 ? "not-seen" : "unobserved";
    const isAround = count > 0 && (SOME_USES.test(kind) || (kind !== "enum-value-removed" && (found?.rest.length ?? 0) > 0));
    return { status, in: where, count, ...(of >= count && of > 0 ? { of } : {}), ...(isAround ? { around: true as const } : {}), ...covered };
  }
}
