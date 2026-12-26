/**
 * Requests at the limits of a contract (#220). Each is a valid request with one thing changed. What a case expects is
 * never taken for granted: the check that the mock uses has to agree, or there is no case, and `skipped` says why.
 */
import { Effort, FORMATS, type ApiCases, type ApiGraph, type ContractCase, type MockBody, type MockField, type MockRequest, type OperationCases, type PointerSegment, type SchemaAt, type Schemas } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { FormOf } from "./form.ts";
import { pathsIn, pathsOfServers } from "./index.ts";
import { isObj, pointerText, serverUrl, step, text, type Place, Places } from "./place.ts";
import { mediaType, RequestCheck, type Parameter } from "./request.ts";
import { match, template } from "./route.ts";
import { missingCredentials } from "./security.ts";

/** For one operation. Large bodies have thousands of values. */
const MOST_CASES = 200;
const MOST_MEMBERS = 20;
/** Of a text, and of a list. Longer ones say little more, and make large files. */
const LONGEST_TEXT = 10_000;
const LONGEST_LIST = 200;
const DEEPEST = 6;
/** Characters in all requests of an API, and some for each operation: thousands of operations can share a large body. */
const MOST_TEXT = 20_000_000;
const TEXT_OF_OPERATION = 3000;
/** A parameter takes about as long as so many characters. */
const TEXT_OF_PARAMETER = 100;
const STEPS = 500_000_000;
const OPERATION_STEPS = 10_000_000;

/** A value that is changed in one way. */
interface Change {
  readonly kind: string;
  readonly about: string;
  readonly valid: boolean;
  /** Made when it is needed: a large object has thousands of changes. */
  readonly value: () => unknown;
}
type Skip = OperationCases["skipped"][number];

export function casesOpenApi(graph: ApiGraph, family: Family, seed: number): ApiCases {
  const places = new Places(graph, family);
  const effort = new Effort(STEPS);
  const paths = pathsIn(places, family);
  const room = { left: MOST_TEXT + TEXT_OF_OPERATION * paths.reduce((n, p) => n + p.operations.length, 0) };
  const urls = family === "2.0" ? [text(places.root, "basePath") ?? ""] : places.list(places.root, "servers").map((server) => serverUrl(places, server));
  return {
    base: pathsOfServers(urls)[0] ?? "",
    operations: paths.flatMap(({ path, item, operations }) =>
      operations.map(([method, place]) => {
        const id = text(place, "operationId");
        return { ...(id !== undefined ? { id } : {}), method, path, make: () => effort.part(OPERATION_STEPS, (steps) => places.schemas.together(() => new Maker(places, family, path, item, place, seed, room).make(), steps)) };
      }),
    ),
  };
}

class Maker {
  private readonly places: Places;
  private readonly schemas: Schemas;
  private readonly family: Family;
  private readonly path: string;
  private readonly operation: Place;
  private readonly check: RequestCheck;
  private readonly form: FormOf;
  private readonly other: FormOf;
  private readonly room: { left: number };
  private readonly documented: readonly string[];
  private readonly cases: ContractCase[] = [];
  private readonly skipped: Skip[] = [];
  private readonly names = new Set<string>();

  constructor(places: Places, family: Family, path: string, item: Place, operation: Place, seed: number, room: { left: number }) {
    this.places = places;
    this.schemas = places.schemas;
    this.family = family;
    this.path = path;
    this.operation = operation;
    this.check = new RequestCheck(places, family, item, operation);
    this.form = new FormOf(places, family, path, operation, this.check, seed);
    this.other = new FormOf(places, family, path, operation, this.check, seed + 1);
    this.room = room;
    this.documented = places.entries(operation, "responses").map(([status]) => status.toUpperCase());
  }

  make(): OperationCases {
    if (this.room.left < 0) return { cases: [], skipped: [{ name: "all", reason: TOO_LARGE }] };
    const { fields, bodies } = this.form.form([]);
    const body = bodies.find((b) => isJson(mediaType(b.type) ?? "")) ?? bodies[0];
    const base = this.form.request(fields, body);
    const wrong = this.outcome(base);
    if (wrong !== "valid") return { cases: [], skipped: [{ name: "all", reason: `Apiward can't make a valid request for it: ${wrong.reason}` }] };

    const inPath = fields.filter((f) => f.in === "path").map((f) => f.name);
    const needs = inPath.length === 0 ? [] : [`${inPath.map((n) => `"${n}"`).join(" and ")} in the path must exist`];
    const good = { statuses: this.accepted(), needs };
    this.add("valid", "What is required, and an example of the body", "accepted", base, good);
    const full = fields.map((f) => (f.value === "" && f.example !== undefined ? { ...f, value: f.example } : f));
    if (full.some((f, i) => f !== fields[i])) this.add("all-parameters", "With all optional parameters", "accepted", this.form.request(full, body), good);

    this.credentials(fields, body);
    for (const p of this.check.parameters) if (p.in !== "body") this.parameter(p, fields, body, good);
    this.unknownParameter(fields, body);
    this.unknownResource(fields, body);
    if (body !== undefined && !this.full) this.body(fields, body, good);
    if (this.full) this.skipped.push({ name: "more", reason: this.room.left < 0 ? TOO_LARGE : `an operation has at most ${MOST_CASES} cases` });
    return { cases: this.cases, skipped: this.skipped };
  }

  /** Nothing more fits. */
  private get full(): boolean {
    return this.cases.length >= MOST_CASES || this.room.left < 0;
  }

  // -------------------------------------------------------------------------
  // What the contract says

  private outcome(request: MockRequest): "valid" | { readonly reason: string; readonly unchecked?: true } {
    if (request.missing !== undefined) return { reason: `without "${request.missing}", it is another path` };
    const [found] = match([template(this.path, true)], request.path);
    if (found === undefined) return { reason: "the path doesn't lead to the operation" };
    const { issues, unchecked } = this.check.all(request, found.values);
    if (issues[0] !== undefined) return { reason: issues[0].message };
    return unchecked[0] === undefined ? "valid" : { reason: `it can't be checked: ${unchecked[0]}`, unchecked: true };
  }

  private accepted(): string[] {
    return this.documented.filter((s) => /^[23]/.test(s));
  }

  /** The most fitting ones first: for a wrong value, 404 doesn't say what is wrong. */
  private refused(...best: string[]): string[] {
    const own = best.filter((s) => this.documented.includes(s));
    const general = ["400", "422", "4XX"].filter((s) => this.documented.includes(s));
    const all = own.length > 0 ? own : general;
    return all.length > 0 || !this.documented.includes("DEFAULT") ? all : ["default"];
  }

  /** Every request goes through here, so that the check has to agree. */
  private add(name: string, about: string, expect: ContractCase["expect"], request: MockRequest, { statuses = [], needs = [], agreed = false }: { readonly statuses?: readonly string[]; readonly needs?: readonly string[]; readonly agreed?: boolean }): void {
    if (this.full || this.names.has(name)) return;
    this.names.add(name);
    // Also for one that turns out not to be a case: it has to be checked
    this.room.left -= request.body.length + request.query.length + request.path.length + TEXT_OF_PARAMETER * this.check.parameters.length;
    if (this.room.left < 0) return;
    if (!agreed) {
      const is = this.outcome(request);
      if (is !== "valid" && is.unchecked) return void this.skipped.push({ name, reason: is.reason });
      if ((is === "valid") !== (expect !== "refused")) return void this.skipped.push({ name, reason: is === "valid" ? "the contract allows it" : `something else in the contract forbids it: ${is.reason}` });
    }
    const { path, query, headers, body } = request;
    this.cases.push({ name, about, expect, statuses, ...(needs.length > 0 ? { needs } : {}), request: { path, query, headers, body } });
  }

  // -------------------------------------------------------------------------
  // Around the values

  private credentials(fields: readonly MockField[], body: MockBody | undefined): void {
    if (!fields.some((f) => f.credential)) return;
    const request = this.form.request(fields.filter((f) => !f.credential), body);
    const name = "no-credentials";
    if (missingCredentials(this.places, this.operation, request) === undefined) return void this.skipped.push({ name, reason: "the contract also allows requests without them" });
    this.add(name, "Without credentials", "refused", request, { statuses: this.refused("401", "403"), agreed: true });
  }

  private unknownParameter(fields: readonly MockField[], body: MockBody | undefined): void {
    const request = this.form.request(fields, body);
    const sent = { ...request, query: `${request.query}${request.query === "" ? "" : "&"}${UNKNOWN}=1` };
    if (this.check.unknown(sent, this.path).length === 0) return void this.skipped.push({ name: "query/unknown", reason: "the contract allows any name in the query" });
    this.add("query/unknown", "A query parameter that the contract doesn't have, as after a typo", "undefined", sent, {});
  }

  private unknownResource(fields: readonly MockField[], body: MockBody | undefined): void {
    const changed = new Set<string>();
    const others = new Map(this.other.form([]).fields.map((f) => [`${f.in} ${f.name}`, f.value]));
    const last = fields.filter((f) => f.in === "path").at(-1);
    const all = fields.map((f) => {
      const value = f === last ? this.otherId(f, others.get(`${f.in} ${f.name}`)) : undefined;
      if (value === undefined) return f;
      changed.add(f.name);
      return { ...f, value };
    });
    const [name] = changed;
    if (last === undefined) return;
    if (name === undefined) return void this.skipped.push({ name: "path/not-found", reason: `there is no other value for "${last.name}"` });
    const own = this.documented.includes("404") ? ["404"] : this.documented.includes("4XX") ? ["4XX"] : [];
    this.add("path/not-found", `"${name}" is valid, but there is nothing with it`, own.length > 0 ? "refused" : "undefined", this.form.request(all, body), { statuses: own, needs: [`"${name}" in the path must not exist`], agreed: true });
  }

  /** One that is as valid as the one in the example, and that a new database hardly has. */
  private otherId(field: MockField, made: string | undefined): string | undefined {
    const p = this.check.parameters.find((q) => q.in === "path" && q.name === field.name);
    const schema = p && this.schemaOf(p);
    const candidates = [...(/^\d+$/.test(field.value) ? ["987654321", "98765"] : []), ...(UUID.test(field.value) ? ["0badc0de-0000-4000-8000-00000badc0de"] : []), ...(made === undefined ? [] : [made]), `${field.value}x`];
    // One of a fixed list always exists, or never
    if (schema !== undefined && this.schemas.view([schema], 0).parts.some((s) => Object.hasOwn(s.value as object, "enum") || Object.hasOwn(s.value as object, "const"))) return undefined;
    return candidates.find((value) => value !== field.value && this.fits(p, value));
  }

  private fits(p: Parameter | undefined, value: string): boolean {
    if (p === undefined) return true;
    const found = this.check.valueOf(p, encodeURIComponent(value));
    const schema = this.schemaOf(p);
    return schema === undefined || this.schemas.validate(schema, found, "input").length === 0;
  }

  private schemaOf(p: Parameter): Place | undefined {
    return this.family === "2.0" ? p.place : step(p.place, "schema");
  }

  // -------------------------------------------------------------------------
  // Values

  private parameter(p: Parameter, fields: readonly MockField[], body: MockBody | undefined, good: { readonly statuses: readonly string[]; readonly needs: readonly string[] }): void {
    if (this.full) return;
    const field = fields.find((f) => f.in === p.in && f.name === p.name);
    if (field === undefined || field.credential) return;
    const name = `${p.in}/${p.name}`;
    const others = fields.filter((f) => f !== field);
    if (field.required && p.in !== "path") this.add(`${name}/missing`, `Without the required ${KINDS[p.in] ?? p.in} "${p.name}"`, "refused", this.form.request(others, body), { statuses: this.refused() });
    const schema = this.schemaOf(p);
    const sample = field.value || field.example || "";
    if (schema === undefined || sample === "") return void this.skipped.push({ name, reason: schema === undefined ? "it is described by a media type, so its values aren't changed" : "there is no example of a value" });
    const { types } = this.schemas.shape(schema);
    const typed = types.has("array") || types.has("object") ? this.listOf(sample) : types.has("integer") || types.has("number") ? Number(sample) : types.has("boolean") ? sample === "true" : sample;
    for (const c of this.changes(schema, typed, true)) {
      if (this.full) return;
      const changed = c.value();
      const value = changed === null || changed === undefined ? "" : typeof changed === "object" ? JSON.stringify(changed) : String(changed);
      // Nothing is sent for an empty text, so that is another case
      if (value === "" || (Array.isArray(changed) && changed.length === 0)) this.skipped.push({ name: `${name}/${c.kind}`, reason: "an empty value can't be told from none" });
      else this.add(`${name}/${c.kind}`, `${label(p)}: ${c.about}`, c.valid ? "accepted" : "refused", this.form.request([...others, { ...field, value }], body), c.valid ? good : { statuses: this.refused() });
    }
  }

  private listOf(sample: string): unknown {
    try {
      return JSON.parse(sample) as unknown;
    } catch {
      return sample.split(",");
    }
  }

  private body(fields: readonly MockField[], body: MockBody, good: { readonly statuses: readonly string[]; readonly needs: readonly string[] }): void {
    const send = (value: string, type = body.type) => this.form.request(fields, { type, value });
    const no = { statuses: this.refused() };
    if (this.check.body?.required === true) this.add("body/missing", "Without the required body", "refused", this.form.request(fields, undefined), no);
    else this.add("body/none", "Without the body, which isn't required", "accepted", this.form.request(fields, undefined), good);
    this.add("body/media-type", "A media type that the operation doesn't take", "refused", send("wrong", "application/x-apiward-unknown"), { statuses: this.refused("415") });
    if (!isJson(mediaType(body.type) ?? "")) return void this.skipped.push({ name: "body", reason: `the values of ${mediaType(body.type)} aren't changed, only those of JSON` });
    this.add("body/not-json", "A body that isn't valid JSON", "refused", send("{"), no);
    const media = this.check.mediaFor(mediaType(body.type));
    const schema = media && step(media.place, "schema");
    if (schema === undefined) return void this.skipped.push({ name: "body", reason: "it has no schema" });
    const value = JSON.parse(body.value) as unknown;
    this.unknownField(schema, value, send);
    this.walk(schema, value, [], (v) => v, send, good, 0);
  }

  private unknownField(schema: Place, value: unknown, send: (value: string) => MockRequest): void {
    if (!isObj(value)) return;
    const request = send(JSON.stringify({ ...value, [UNKNOWN]: 1 }));
    const about = "A field that the contract doesn't have, as after a typo";
    if (this.outcome(request) !== "valid") return this.add("body/unknown", about, "refused", request, { statuses: this.refused() });
    if (this.check.unknown(request, this.path).length === 0) return void this.skipped.push({ name: "body/unknown", reason: "the contract allows any name in the body" });
    this.add("body/unknown", about, "undefined", request, {});
  }

  private walk(schema: SchemaAt, value: unknown, at: readonly PointerSegment[], put: (value: unknown) => unknown, send: (value: string) => MockRequest, good: { readonly statuses: readonly string[]; readonly needs: readonly string[] }, depth: number): void {
    const pointer = pointerText(at);
    const where = at.length === 0 ? "The body" : `The body at ${pointer}`;
    for (const c of this.changes(schema, value, false)) {
      if (this.full) return;
      this.add(`body${pointer}/${c.kind}`, `${where}: ${c.about}`, c.valid ? "accepted" : "refused", send(JSON.stringify(put(c.value()))), c.valid ? good : { statuses: this.refused() });
    }
    if (typeof value !== "object" || value === null) return;
    if (depth >= DEEPEST) return void this.skipped.push({ name: `body${pointer}`, reason: `values more than ${DEEPEST} levels deep aren't changed` });
    const { properties, items } = this.schemas.shape(schema);
    if (Array.isArray(value)) {
      if (items !== undefined && value.length > 0) this.walk(items, value[0], [...at, 0], (v) => put([v, ...value.slice(1)]), send, good, depth + 1);
    } else for (const [name, inner] of Object.entries(value)) {
      if (this.full) return;
      const property = properties.get(name);
      if (property !== undefined) this.walk(property, inner, [...at, name], (v) => put({ ...value, [name]: v }), send, good, depth + 1);
    }
  }

  /** `value` is valid. For text, as in a query, everything is a text already, so only that of a number can have the wrong type. */
  private changes(schema: SchemaAt, value: unknown, asText: boolean): Change[] {
    const out: Change[] = [];
    const yes = (kind: string, about: string, value: () => unknown) => void out.push({ kind, about, valid: true, value });
    const no = (kind: string, about: string, value: () => unknown) => void out.push({ kind, about, valid: false, value });
    const { types } = this.schemas.shape(schema);
    // Limits can be in several schemas that all count. The closest one is the one that decides
    const all = this.schemas.view([schema], 0).parts.map((p) => p.value as Readonly<Record<string, unknown>>);
    const least = (key: string) => pick(all, key, Math.max);
    const most = (key: string) => pick(all, key, Math.min);
    const allowed = all.map((p) => (Object.hasOwn(p, "const") ? [p["const"]] : p["enum"])).find((list): list is unknown[] => Array.isArray(list));

    if (allowed !== undefined) {
      for (const [i, member] of allowed.slice(0, MOST_MEMBERS).entries()) if (member !== null) yes(`value-${i + 1}`, `the value ${brief(member)}`, () => member);
      if (allowed.length > MOST_MEMBERS) this.skipped.push({ name: "values", reason: `only the first ${MOST_MEMBERS} of ${allowed.length} allowed values are used` });
      no("not-allowed", "a value that isn't in the list", () => typeof value === "number" ? Math.max(0, ...allowed.filter((v) => typeof v === "number")) + 1 : "apiward-not-allowed");
    }
    if (!asText) {
      const nullable = types.has("null") || all.some((p) => p["nullable"] === true);
      if (nullable) yes("null", "null, which is allowed", () => null);
      else if (types.size > 0) no("null", "null", () => null);
    }
    const wrong = [["text", "string"], [[], "array"], [12345, "integer"]].find(([v, type]) => types.size > 0 && !types.has(type as string) && !(type === "integer" && types.has("number")) && (!asText || typeof v === "string"));
    if (wrong !== undefined && !(asText && (types.has("array") || types.has("object")))) no("wrong-type", `${wrong[1] === "string" ? "a text" : wrong[1] === "array" ? "a list" : "a number"} instead of ${[...types].filter((t) => t !== "null").join(" or ")}`, () => wrong[0]);
    if (allowed !== undefined) return out;

    if (typeof value === "number") {
      const by = least("multipleOf") ?? (types.has("integer") ? 1 : 0.01);
      const old = (key: string) => all.some((p) => p[key] === true);
      const side = (limit: number | undefined, exclusive: number | undefined, isOld: boolean, way: 1 | -1, name: string) => {
        const strict = exclusive !== undefined && (limit === undefined || (exclusive - limit) * way <= 0);
        const at = strict ? exclusive : limit;
        if (at === undefined) return;
        const open = strict || isOld;
        yes(`at-${name}`, `the ${name} of ${at}${open ? " isn't allowed itself, so the closest value" : ""}`, () => open ? round(at - by * way) : at);
        no(way === 1 ? "above-maximum" : "below-minimum", `just ${way === 1 ? "above" : "below"} what is allowed`, () => open ? at : round(at + by * way));
      };
      side(least("minimum"), least("exclusiveMinimum"), old("exclusiveMinimum"), -1, "minimum");
      side(most("maximum"), most("exclusiveMaximum"), old("exclusiveMaximum"), 1, "maximum");
      if (types.has("integer") && !types.has("number")) no("not-whole", "a number that isn't whole", () => value + 0.5);
      const multiple = least("multipleOf");
      if (multiple !== undefined && multiple > 0) no("not-a-multiple", `a number that isn't a multiple of ${multiple}`, () => round(value + multiple / 2));
    }
    if (typeof value === "string") {
      const length = (n: number) => Array.from({ length: Math.ceil(n / Math.max(value.length, 1)) }, () => value || "a").join("").slice(0, n);
      const [from, to] = [least("minLength"), most("maxLength")];
      if (from !== undefined && from > 0) {
        if (from <= LONGEST_TEXT) yes("shortest", `the least length, ${from}`, () => length(from));
        if (from <= LONGEST_TEXT) no("too-short", `one character less than ${from}`, () => length(from - 1));
      }
      if (to !== undefined && to < LONGEST_TEXT) {
        yes("longest", `the greatest length, ${to}`, () => length(to));
        no("too-long", `one character more than ${to}`, () => length(to + 1));
      }
      if ((from ?? 0) > LONGEST_TEXT || (to ?? 0) >= LONGEST_TEXT) this.skipped.push({ name: "length", reason: `texts of more than ${LONGEST_TEXT} characters aren't made` });
      const format = all.map((p) => p["format"]).find((f) => typeof f === "string" && Object.hasOwn(FORMATS, f)) as string | undefined;
      if (format !== undefined && FORMATS[format]?.("not a valid value") === false) no("wrong-format", `a text that isn't a valid ${format}`, () => "not a valid value");
      if (all.some((p) => typeof p["pattern"] === "string")) {
        const other = ["~", " ", "", "a", "0", "~".repeat(Math.max(from ?? 0, 1))].find((t) => (from ?? 0) <= t.length && this.schemas.validate(schema, t, "input").some((e) => e.keyword === "pattern"));
        if (other !== undefined) no("wrong-pattern", "a text that doesn't match the pattern", () => other);
      }
    }
    if (Array.isArray(value)) {
      const [from, to] = [least("minItems"), most("maxItems")];
      const [first] = value;
      const unique = all.some((p) => p["uniqueItems"] === true);
      const items = (n: number) => Array.from({ length: n }, (_, i) => value[i] ?? (unique ? other(first, i) : first));
      if (from !== undefined && from > 0 && from <= LONGEST_LIST) {
        yes("fewest", `the least number of items, ${from}`, () => items(from));
        no("too-few", `one item less than ${from}`, () => items(from - 1));
      } else if (!asText && value.length > 0) yes("empty", "an empty list", () => []);
      if (to !== undefined && to < LONGEST_LIST && (value.length > 0 || to === 0)) {
        yes("most", `the greatest number of items, ${to}`, () => items(to));
        no("too-many", `one item more than ${to}`, () => items(to + 1));
      }
      if ((from ?? 0) > LONGEST_LIST || (to ?? 0) >= LONGEST_LIST) this.skipped.push({ name: "items", reason: `lists of more than ${LONGEST_LIST} items aren't made` });
      if (unique && value.length > 0) no("repeated", "the same item twice", () => [first, ...value]);
    }
    if (isObj(value) && !asText) {
      const required = new Set(all.flatMap((p) => (Array.isArray(p["required"]) ? p["required"].filter((n) => typeof n === "string") : [])));
      const names = Object.keys(value);
      const without = (name: string) => Object.fromEntries(Object.entries(value).filter(([n]) => n !== name));
      if (names.some((n) => !required.has(n))) yes("only-required", "without what isn't required", () => Object.fromEntries(Object.entries(value).filter(([n]) => required.has(n))));
      for (const name of names) if (required.has(name)) no(`missing-${name}`, `without the required "${name}"`, () => without(name));
    }
    return out;
  }
}

const TOO_LARGE = "the requests for this API are too large together";
/** Hardly a name that an API has. */
const UNKNOWN = "apiwardUnknown";
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const KINDS: Readonly<Record<string, string>> = { query: "query parameter", header: "header", cookie: "cookie", formData: "form field" };
const label = (p: Parameter) => `${p.in === "path" ? "Path parameter" : `${(KINDS[p.in] ?? p.in).charAt(0).toUpperCase()}${(KINDS[p.in] ?? p.in).slice(1)}`} "${p.name}"`;

function pick(all: readonly Readonly<Record<string, unknown>>[], key: string, choose: (...values: number[]) => number): number | undefined {
  const values = all.map((p) => p[key]).filter((v) => typeof v === "number");
  return values.length === 0 ? undefined : values.reduce((a, b) => choose(a, b));
}

/** 0.1 + 0.2 is 0.3 here. */
const round = (n: number) => Number(n.toPrecision(15));

const brief = (value: unknown) => {
  const text = JSON.stringify(value) ?? "";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

/** Another item for a list in which all are different. If it isn't valid, the check finds out. */
const other = (item: unknown, i: number): unknown => (typeof item === "number" ? item + i : typeof item === "string" ? `${item}${i}` : item);
