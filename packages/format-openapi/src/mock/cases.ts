/**
 * Requests at the limits of a contract (#220). Each is a valid request with one thing changed. What a case expects is
 * never taken for granted: the check that the mock uses has to agree, or there is no case, and `skipped` says why.
 */
import { Effort, FORMATS, type ApiCases, type ApiGraph, type ContractCase, type MockBody, type MockField, type MockPart, type MockRequest, type OperationCases, type PointerSegment, type SchemaAt, type Schemas } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { FORM, FormOf } from "./form.ts";
import { pathsIn, pathsOfServers } from "./index.ts";
import { isObj, pointerText, serverUrl, step, text, type Place, Places } from "./place.ts";
import { mediaType, RequestCheck, strings, type Parameter } from "./request.ts";
import { match, template, type Template } from "./route.ts";
import { pairsOf } from "./read.ts";
import { missingCredentials, unknownSchemes } from "./security.ts";
import { originOf } from "./traffic.ts";

/** For one operation. Large bodies have thousands of values. */
const MOST_CASES = 200;
const MOST_MEMBERS = 20;
/** Of a text, and of a list. Longer ones say little more, and make large files. */
const LONGEST_TEXT = 10_000;
const LONGEST_LIST = 200;
const DEEPEST = 6;
/** Values of an operation that are looked at. Some have no case, so the number of cases isn't enough. */
const MOST_PLACES = 2000;
/** Characters in all requests of an API: thousands of operations can share a large body. None gets more than its part, and each gets a few. */
const MOST_TEXT = 20_000_000;
const TEXT_OF_OPERATION = 400_000;
const LEAST_TEXT = 5000;
/** A longer body is made shorter: only what is required, and the field that is changed. */
const LONG_BODY = 1000;
/** A case takes about as long as so many characters, and each parameter too. */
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
interface Outcome {
  readonly statuses?: readonly string[];
  readonly needs?: readonly string[];
}
/** The values of a parameter or a body, and how one of them gets into a request. */
interface Target {
  /** Before the pointer, in names of cases and in texts. */
  readonly name: string;
  readonly label: string;
  /** Everything is a text, as in a query. */
  readonly asText: boolean;
  readonly send: (value: unknown) => MockRequest;
  readonly good: Outcome;
  readonly bad: Outcome;
}
/** For all operations of an API. */
interface Shared {
  left: number;
  /** By schema: operations often have the same ones. */
  readonly samples: Map<unknown, unknown>;
}
interface Route extends Template<string> {
  /** Of each segment, if it is fixed. */
  readonly texts: readonly (string | undefined)[];
}
interface Inside {
  readonly schema: SchemaAt;
  readonly value: () => unknown;
  /** Not in the example, so it has to be tried first. */
  readonly added: boolean;
  readonly at: readonly PointerSegment[];
  readonly put: (value: unknown) => unknown;
}

export function casesOpenApi(graph: ApiGraph, family: Family, seed: number): ApiCases {
  const places = new Places(graph, family);
  const effort = new Effort(STEPS);
  const paths = pathsIn(places, family);
  const shared: Shared = { left: MOST_TEXT, samples: new Map() };
  const servers = family === "2.0" ? [text(places.root, "basePath") ?? ""] : serversOf(places, places.root);
  const unknown = new Set(unknownSchemes(places, places.root));
  /** With the same method and number of segments: only those can take a request of another. */
  const routes = new Map<string, Route[]>();
  const operations = paths.flatMap(({ path, item, operations }) =>
    operations.map(([method, place]) => {
      for (const name of unknownSchemes(places, place)) unknown.add(name);
      const own = family === "2.0" ? undefined : [place, item].map((p) => serversOf(places, p)).find((s) => s.length > 0);
      const base = pathsOfServers(own ?? servers)[0] ?? "";
      const route = routeOf(path);
      const key = `${method} ${route.texts.length} ${base}`;
      const same = routes.get(key) ?? [];
      routes.set(key, same);
      same.push(route);
      const origin = own?.[0] === undefined ? undefined : originOf(own[0]);
      const elsewhere = origin !== undefined && !servers.some((s) => originOf(s) === origin) ? [`it goes to ${origin}`] : [];
      const id = text(place, "operationId");
      return { ...(id !== undefined ? { id } : {}), method, path, base, make: () => effort.part(OPERATION_STEPS, (steps) => places.schemas.together(() => new Maker(places, family, route, same, elsewhere, item, place, seed, shared).make(), steps)) };
    }),
  );
  return {
    operations,
    problems: [
      ...places.lost().map(({ uri, message }) => ({ uri, message: message.replace("the mock doesn't have what it stands for", "the cases leave out what it stands for").replace("the mock doesn't check it", "the cases don't check it") })),
      ...[...unknown].map((name) => ({ uri: places.root.uri, message: `there is no security scheme ${JSON.stringify(name)}, so the cases have no credentials for it` })),
    ],
  };
}

class Maker {
  private readonly places: Places;
  private readonly schemas: Schemas;
  private readonly family: Family;
  private readonly path: string;
  private readonly route: Route;
  /** Operations whose paths can be the same as one of this. */
  private readonly rivals: readonly Route[];
  /** What every case needs. */
  private readonly always: readonly string[];
  private inPath: readonly string[] = [];
  /** Of paths such as `/{Bucket}?acl`: what is always sent, and the names that tell operations apart. */
  private readonly fixed: string;
  private readonly marks: ReadonlySet<string>;
  private looked = 0;
  private readonly owners = new Map<string, string | undefined>();
  private readonly operation: Place;
  private readonly check: RequestCheck;
  private readonly form: FormOf;
  private readonly other: FormOf;
  private readonly shared: Shared;
  private readonly room: { left: number };
  private readonly seed: number;
  private readonly documented: readonly string[];
  private readonly cases: ContractCase[] = [];
  private readonly skipped: Skip[] = [];
  private readonly names = new Set<string>();

  constructor(places: Places, family: Family, route: Route, same: readonly Route[], always: readonly string[], item: Place, operation: Place, seed: number, shared: Shared) {
    this.places = places;
    this.schemas = places.schemas;
    this.family = family;
    const path = route.target;
    this.path = path;
    this.fixed = /\?([^#]*)/.exec(path)?.[1] ?? "";
    this.marks = new Set(path.split(/[?#]/).slice(1).flatMap((part) => pairsOf(part).map(([name]) => name)));
    this.route = route;
    this.rivals = same.filter((r) => r !== route && canTake(r, route));
    this.always = always;
    this.operation = operation;
    this.check = new RequestCheck(places, family, item, operation);
    this.form = new FormOf(places, family, path, operation, this.check, seed);
    this.other = new FormOf(places, family, path, operation, this.check, seed + 1);
    this.shared = shared;
    this.room = { left: Math.max(LEAST_TEXT, Math.min(TEXT_OF_OPERATION, shared.left)) };
    this.seed = seed;
    this.documented = places.entries(operation, "responses").map(([status]) => status.toUpperCase());
  }

  make(): OperationCases {
    if (this.shared.left < -MOST_TEXT / 4) return { cases: [], skipped: [{ name: "all", reason: TOO_LARGE }] };
    const { left } = this.room;
    try {
      return this.all();
    } catch (err) {
      // Half of an emoji can't be written in an address, and descriptions can have one
      if (!(err instanceof URIError)) throw err;
      return { cases: this.cases, skipped: [...this.skipped, { name: this.cases.length === 0 ? "all" : "more", reason: "a text in the description isn't valid Unicode" }] };
    } finally {
      this.shared.left -= left - this.room.left;
    }
  }

  private all(): OperationCases {
    const { fields, bodies: indented } = this.form.form([]);
    const bodies = indented.map((b) => (isJson(mediaType(b.type) ?? "") ? { ...b, value: JSON.stringify(JSON.parse(b.value)) } : b));
    const body = bodies.find((b) => isJson(mediaType(b.type) ?? "")) ?? bodies[0];
    this.inPath = fields.filter((f) => f.in === "path").map((f) => f.name);
    const base = this.form.request(fields, body);
    const wrong = this.outcome(base);
    const reason = wrong !== "valid" ? `Apiward can't make a valid request for it: ${wrong.reason}` : this.taken(base.path);
    if (reason !== undefined) return { cases: [], skipped: [{ name: "all", reason }] };

    const good = { statuses: this.accepted(), needs: this.exists() };
    this.add("valid", "What is required, and an example of the body", "accepted", base, good);
    const full = fields.map((f) => (f.value === "" && f.example !== undefined ? { ...f, value: f.example } : f));
    if (full.some((f, i) => f !== fields[i])) this.add("all-parameters", "With all optional parameters", "accepted", this.form.request(full, body), good);

    this.credentials(fields, body);
    for (const p of this.check.parameters) if (p.in !== "body") this.parameter(p, fields, body);
    this.unknownParameter(fields, body);
    this.unknownResource(fields, body);
    if (body !== undefined && !this.full) {
      this.aroundBody(fields, body);
      const seen = new Set<unknown>();
      for (const b of [body, ...bodies.filter((b) => b !== body)]) {
        if (this.full) break;
        const name = b === body ? "body" : `body(${b.type})`;
        if (b !== body) this.add(`valid(${b.type})`, `An example of the body as ${b.type}`, "accepted", this.form.request(fields, b), good);
        const schema = this.bodySchema(b);
        // Often the same with another name
        if (schema !== undefined && seen.has(schema.value)) continue;
        seen.add(schema?.value);
        this.inBody(name, fields, b, schema);
      }
    }
    if (this.full) this.skipped.push({ name: "more", reason: this.room.left < 0 ? TOO_LARGE : this.cases.length >= MOST_CASES ? `an operation has at most ${MOST_CASES} cases` : `only ${MOST_PLACES} values of an operation are looked at` });
    return { cases: this.cases, skipped: this.skipped };
  }

  /** Nothing more fits. */
  private get full(): boolean {
    return this.cases.length >= MOST_CASES || this.looked > MOST_PLACES || this.room.left < 0;
  }

  // -------------------------------------------------------------------------
  // What the contract says

  private outcome(request: MockRequest): "valid" | { readonly reason: string; readonly unchecked?: true } {
    if (request.missing !== undefined) return { reason: `without "${request.missing}", it is another path` };
    const [found] = match([this.route], request.path);
    if (found === undefined) return { reason: "the path doesn't lead to the operation" };
    const { issues, unchecked } = this.check.all(request, found.values);
    if (issues[0] !== undefined) return { reason: issues[0].message };
    return unchecked[0] === undefined ? "valid" : { reason: `it can't be checked: ${unchecked[0]}`, unchecked: true };
  }

  /** Why a path leads to another operation, if it does: `/reports/daily` can have its own beside `/reports/{period}`. */
  private taken(path: string): string | undefined {
    if (!this.owners.has(path)) {
      this.room.left -= this.rivals.length;
      // The own one is first, so it wins if both are as specific
      const [first] = match([this.route, ...this.rivals], path);
      this.owners.set(path, first?.target);
    }
    const owner = this.owners.get(path);
    return owner === undefined || owner === this.path ? undefined : `its path is the one of another operation, ${owner}`;
  }

  /** `but`: the one that is changed. */
  private exists(but?: string): string[] {
    const names = this.inPath.filter((n) => n !== but);
    return names.length === 0 ? [] : [`${names.map((n) => `"${n}"`).join(" and ")} in the path must exist`];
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

  /** Every request goes through here, so that the check has to agree. `agreed`: it can't know, as for an ID that doesn't exist. */
  private add(name: string, about: string, expect: ContractCase["expect"], request: MockRequest, { statuses = [], needs = [] }: Outcome, agreed = false): void {
    if (this.full || this.names.has(name)) return;
    this.names.add(name);
    // Also for one that turns out not to be a case: it has to be checked
    this.room.left -= request.body.length + request.query.length + request.path.length + TEXT_OF_PARAMETER * (1 + this.check.parameters.length);
    if (this.room.left < 0) return;
    if (!agreed) {
      const is = this.outcome(request);
      if (is !== "valid" && is.unchecked) return void this.skipped.push({ name, reason: is.reason });
      if ((is === "valid") !== (expect !== "refused")) return void this.skipped.push({ name, reason: is === "valid" ? "the contract allows it" : `something else in the contract forbids it: ${is.reason}` });
    }
    const taken = this.taken(request.path);
    if (taken !== undefined) return void this.skipped.push({ name, reason: taken });
    const isForm = request.parts !== undefined && ((this.family === "2.0" && this.check.body === undefined) || /^multipart\//i.test(request.headers["content-type"] ?? ""));
    // One with a made-up file would have two mistakes. Credentials come before the body
    if (!isForm && request.parts !== undefined && name !== NO_CREDENTIALS) return void this.skipped.push({ name, reason: `Apiward can't make a body of ${request.headers["content-type"]}` });
    const { path, query, headers, body } = isForm ? multipart(request, request.parts) : request;
    const files = isForm ? request.parts.filter((p) => p.value === undefined).map((p) => `"${p.name}" must be a file that the API takes`) : [];
    const all = [...this.always, ...needs, ...files];
    this.cases.push({ name, about, expect, statuses, ...(all.length > 0 ? { needs: all } : {}), request: { path, query: this.withFixed(query), headers, body } });
  }

  private withFixed(query: string): string {
    if (this.fixed === "") return query;
    const sent = new Set(pairsOf(query).map(([name]) => name));
    const missing = this.fixed.split("&").filter((pair) => pair !== "" && !pair.includes("{") && !sent.has(pairsOf(pair)[0]?.[0] ?? ""));
    return [...missing, ...(query === "" ? [] : [query])].join("&");
  }

  // -------------------------------------------------------------------------
  // Around the values

  private credentials(fields: readonly MockField[], body: MockBody | undefined): void {
    if (!fields.some((f) => f.credential)) return;
    const request = this.form.request(fields.filter((f) => !f.credential), body);
    const name = NO_CREDENTIALS;
    if (missingCredentials(this.places, this.operation, request) === undefined) return void this.skipped.push({ name, reason: "the contract also allows requests without them" });
    this.add(name, "Without credentials", "refused", request, { statuses: this.refused("401", "403") }, true);
  }

  private unknownParameter(fields: readonly MockField[], body: MockBody | undefined): void {
    const request = this.form.request(fields, body);
    const sent = { ...request, query: `${request.query}${request.query === "" ? "" : "&"}${UNKNOWN}=1` };
    if (this.check.unknown(sent, this.path).length === 0) return void this.skipped.push({ name: "query/unknown", reason: "the contract allows any name in the query" });
    this.add("query/unknown", "A query parameter that the contract doesn't have, as after a typo", "undefined", sent, { needs: this.exists() });
  }

  private unknownResource(fields: readonly MockField[], body: MockBody | undefined): void {
    if (this.inPath.length === 0) return;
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
    this.add("path/not-found", `"${name}" is valid, but there is nothing with it`, own.length > 0 ? "refused" : "undefined", this.form.request(all, body), { statuses: own, needs: [...this.exists(name), `"${name}" in the path must not exist`] }, true);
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
    return schema === undefined || this.schemas.validate(schema, found, "input").every((e) => e.keyword === "readOnly" && e.instancePointer.length === 0);
  }

  private schemaOf(p: Parameter): Place | undefined {
    return this.family === "2.0" ? p.place : step(p.place, "schema");
  }

  // -------------------------------------------------------------------------
  // Values

  private parameter(p: Parameter, fields: readonly MockField[], body: MockBody | undefined): void {
    if (this.full) return;
    const field = fields.find((f) => f.in === p.in && f.name === p.name);
    if (field === undefined || field.credential) return;
    const name = `${p.in}/${p.name}`;
    if (this.marks.has(p.name)) return void this.skipped.push({ name, reason: "with another value, it is another operation" });
    const others = fields.filter((f) => f !== field);
    const own = p.in === "path" ? p.name : undefined;
    const bad = { statuses: this.refused(), needs: this.exists(own) };
    if (field.required && p.in !== "path") this.add(`${name}/missing`, `Without the required ${KINDS[p.in] ?? p.in} "${p.name}"`, "refused", this.form.request(others, body), bad);
    const schema = this.schemaOf(p);
    const sample = field.value || field.example || "";
    if (schema === undefined || sample === "") return void this.skipped.push({ name, reason: schema === undefined ? "it is described by a media type, so its values aren't changed" : "there is no example of a value" });
    const send = (value: unknown) => this.form.request([...others, { ...field, value: typeof value === "object" ? JSON.stringify(value) : String(value) }], body);
    const value = this.fromText(schema, sample);
    const example = send(value);
    if (this.check.isUnread(p, example, match([this.route], example.path)[0]?.values ?? new Map())) return void this.skipped.push({ name, reason: UNREAD });
    this.walk({ name, label: label(p), asText: true, send, good: { statuses: this.accepted(), needs: this.exists() }, bad }, schema, value);
  }

  /** The value that a text in a form of the documentation stands for. */
  private fromText(schema: SchemaAt, sample: string): unknown {
    const { types, items } = this.schemas.shape(schema);
    if (types.has("array") || types.has("object")) {
      try {
        const value = JSON.parse(sample) as unknown;
        if (typeof value === "object" && value !== null) return value;
      } catch {
        // a list with commas
      }
      if (types.has("array")) return sample.split(",").map((t) => (items === undefined ? t : this.fromText(items, t)));
    }
    if ((types.has("integer") || types.has("number")) && sample.trim() !== "" && Number.isFinite(Number(sample))) return Number(sample);
    return types.has("boolean") && /^(?:true|false)$/.test(sample) ? sample === "true" : sample;
  }

  private bodySchema(body: MockBody): Place | undefined {
    const media = this.check.mediaFor(mediaType(body.type));
    return media && step(media.place, "schema");
  }

  /** The same for all media types. */
  private aroundBody(fields: readonly MockField[], body: MockBody): void {
    const bad = { statuses: this.refused(), needs: this.exists() };
    if (this.check.body?.required === true) this.add("body/missing", "Without the required body", "refused", this.form.request(fields, undefined), bad);
    else this.add("body/none", "Without the body, which isn't required", "accepted", this.form.request(fields, undefined), { ...bad, statuses: this.accepted() });
    if (this.family === "2.0" && [this.operation, this.places.root].every((p) => strings(p, "consumes") === undefined)) this.skipped.push({ name: "body/media-type", reason: "the contract doesn't say which media types it takes" });
    else this.add("body/media-type", "A media type that the operation doesn't take", "refused", this.form.request(fields, { type: "application/x-apiward-unknown", value: "wrong" }), { ...bad, statuses: this.refused("415") });
    if (isJson(mediaType(body.type) ?? "")) this.add("body/not-json", "A body that isn't valid JSON", "refused", this.form.request(fields, { ...body, value: "{" }), bad);
  }

  private inBody(name: string, fields: readonly MockField[], body: MockBody, schema: Place | undefined): void {
    const type = mediaType(body.type) ?? "";
    const isForm = type === FORM;
    if (!isJson(type) && !isForm) return void this.skipped.push({ name, reason: `the values of ${type} aren't changed, only those of JSON and ${FORM}` });
    if (schema === undefined) return void this.skipped.push({ name, reason: "it has no schema" });
    const value = isForm ? this.form.sampleOf(body.type) : (JSON.parse(body.value) as unknown);
    const send = (v: unknown) => this.form.request(fields, { type: body.type, value: isForm ? this.form.formText(body.type, v) : JSON.stringify(v) });
    const target: Target = { name, label: name === "body" ? "The body" : `The body as ${body.type}`, asText: isForm, send, good: { statuses: this.accepted(), needs: this.exists() }, bad: { statuses: this.refused(), needs: this.exists() } };
    this.unknownField(target, value);
    const short = (longest: number) => this.short(schema, value, (v) => this.outcome(send(v)) === "valid", longest);
    if (!isForm) return this.walk(target, schema, short(LONG_BODY));
    const start = [short(LONG_BODY), short(0)].find((v) => !this.check.isUnreadForm(send(v)));
    if (start === undefined) return void this.skipped.push({ name, reason: UNREAD });
    this.walk(target, schema, start);
  }

  private unknownField({ name: where, send, bad }: Target, value: unknown): void {
    if (!isObj(value)) return;
    const request = send({ ...value, [UNKNOWN]: 1 });
    const name = `${where}/unknown`;
    const about = "A field that the contract doesn't have, as after a typo";
    if (this.outcome(request) !== "valid") return this.add(name, about, "refused", request, bad);
    if (this.check.unknown(request, this.path).length === 0) return void this.skipped.push({ name, reason: "the contract allows any name in the body" });
    this.add(name, about, "undefined", request, { ...bad, statuses: [] });
  }

  /** Changes every value, those outside first, so that one deep field doesn't take the place of all others. */
  private walk({ name, label, asText, send, good, bad }: Target, schema: SchemaAt, value: unknown): void {
    const left: Inside[] = [{ schema, value: () => value, added: false, at: [], put: (v) => v }];
    for (const { schema, value: make, added, at, put } of left) {
      this.looked++;
      if (this.full) return;
      const pointer = pointerText(at);
      if (added && this.isReadOnly(schema)) continue;
      const value = make();
      if (added) {
        const is = value === undefined ? { reason: "there is no example of a value" } : this.tried(send(put(value)));
        if (is !== "valid") {
          this.skipped.push({ name: `${name}${pointer}`, reason: is.reason });
          continue;
        }
      }
      for (const c of this.changes(schema, value, asText, `${name}${pointer}`)) {
        if (this.full) return;
        const changed = c.value();
        // Nothing is sent for an empty text, so that is another case
        if (asText && isEmpty(changed)) this.skipped.push({ name: `${name}${pointer}/${c.kind}`, reason: "an empty value can't be told from none" });
        else this.add(`${name}${pointer}/${c.kind}`, `${label}${at.length === 0 ? "" : ` at ${pointer}`}: ${c.about}`, c.valid ? "accepted" : "refused", send(put(changed)), c.valid ? good : bad);
      }
      if (typeof value !== "object" || value === null) continue;
      const { properties, items } = this.schemas.shape(schema);
      if (at.length >= DEEPEST) {
        if (properties.size > 0 || items !== undefined) this.skipped.push({ name: `${name}${pointer}`, reason: `values more than ${DEEPEST} levels deep aren't changed` });
        continue;
      }
      const sample = (inner: SchemaAt) => () => this.sample(inner);
      if (Array.isArray(value)) {
        if (items !== undefined) left.push({ schema: items, value: value.length > 0 ? () => value[0] as unknown : sample(items), added: value.length === 0, at: [...at, 0], put: (v) => put([v, ...value.slice(1)]) });
        continue;
      }
      const own = Object.entries(value);
      for (const [key, inner] of own) {
        const property = properties.get(key);
        if (property !== undefined) left.push({ schema: property, value: () => inner, added: false, at: [...at, key], put: (v) => put({ ...value, [key]: v }) });
      }
      for (const [key, property] of properties) {
        if (Object.hasOwn(value, key)) continue;
        left.push({ schema: property, value: sample(property), added: true, at: [...at, key], put: (v) => put({ ...value, [key]: v }) });
      }
    }
  }

  private tried(request: MockRequest): "valid" | { readonly reason: string } {
    this.room.left -= request.body.length + request.query.length + TEXT_OF_PARAMETER * (1 + this.check.parameters.length);
    const is = this.outcome(request);
    return is === "valid" && mediaType(request.headers["content-type"]) === FORM && this.check.isUnreadForm(request) ? { reason: UNREAD } : is;
  }

  /** Undefined if there is none, or it isn't sent. */
  private sample(schema: SchemaAt): unknown {
    const { samples } = this.shared;
    if (samples.has(schema.value)) return samples.get(schema.value);
    const { value, errors } = this.schemas.generate(schema, { seed: this.seed, direction: "input" });
    if (errors.length > 0) return undefined; // maybe only because this operation has taken too long
    const short = this.short(schema, value, (v) => this.schemas.validate(schema, v, "input").length === 0);
    samples.set(schema.value, short);
    return short;
  }

  /** Without what isn't required, if it is long and that is valid. */
  private short(schema: SchemaAt, value: unknown, isValid: (value: unknown) => boolean, longest = LONG_BODY): unknown {
    if (typeof value !== "object" || value === null || JSON.stringify(value).length <= longest) return value;
    const short = this.required(schema, value, 0);
    return isValid(short) ? short : value;
  }

  private required(schema: SchemaAt, value: unknown, depth: number): unknown {
    if (typeof value !== "object" || value === null || depth > DEEPEST) return value;
    const { properties, items } = this.schemas.shape(schema);
    if (Array.isArray(value)) return items === undefined ? value : value.map((v) => this.required(items, v, depth + 1));
    const names = requiredOf(this.partsOf(schema));
    return Object.fromEntries(Object.entries(value).filter(([n]) => names.has(n)).map(([n, v]) => {
      const property = properties.get(n);
      return [n, property === undefined ? v : this.required(property, v, depth + 1)];
    }));
  }

  /** What counts for a value: in several schemas, if there is `allOf`. */
  private partsOf(schema: SchemaAt): Readonly<Record<string, unknown>>[] {
    return this.schemas.view([schema], 0).parts.map((p) => p.value as Readonly<Record<string, unknown>>);
  }

  /** It isn't sent. */
  private isReadOnly(schema: SchemaAt): boolean {
    return this.partsOf(schema).some((p) => p["readOnly"] === true);
  }

  /** `value` is valid. For text, as in a query, everything is a text already, so only that of a number can have the wrong type. */
  private changes(schema: SchemaAt, value: unknown, asText: boolean, name: string): Change[] {
    const out: Change[] = [];
    const yes = (kind: string, about: string, value: () => unknown) => void out.push({ kind, about, valid: true, value });
    const no = (kind: string, about: string, value: () => unknown) => void out.push({ kind, about, valid: false, value });
    const { types } = this.schemas.shape(schema);
    // Limits can be in several schemas that all count. The closest one is the one that decides
    const all = this.partsOf(schema);
    const least = (key: string) => pick(all, key, Math.max);
    const most = (key: string) => pick(all, key, Math.min);
    const allowed = all.map((p) => (Object.hasOwn(p, "const") ? [p["const"]] : p["enum"])).find((list): list is unknown[] => Array.isArray(list));

    if (allowed !== undefined) {
      for (const [i, member] of allowed.slice(0, MOST_MEMBERS).entries()) if (member !== null) yes(`value-${i + 1}`, `the value ${brief(member)}`, () => member);
      if (allowed.length > MOST_MEMBERS) this.skipped.push({ name: `${name}/values`, reason: `only the first ${MOST_MEMBERS} of ${allowed.length} allowed values are used` });
      no("not-allowed", "a value that isn't in the list", () => typeof value === "number" ? allowed.reduce<number>((a, v) => (typeof v === "number" ? Math.max(a, v) : a), 0) + 1 : "apiward-not-allowed");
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
      const side = (limit: number | undefined, exclusive: number | undefined, isOld: boolean, way: 1 | -1, kind: string) => {
        const strict = exclusive !== undefined && (limit === undefined || (exclusive - limit) * way <= 0);
        const at = strict ? exclusive : limit;
        if (at === undefined) return;
        const open = strict || isOld;
        // Larger integers aren't exact, so the value would be another one than the text says
        if (Math.abs(at) > Number.MAX_SAFE_INTEGER || round(at + by) === at) return void this.skipped.push({ name: `${name}/${kind}`, reason: `${at} is too large to try the values next to it` });
        yes(`at-${kind}`, `the ${kind} of ${at}${open ? " isn't allowed itself, so the closest value" : ""}`, () => open ? round(at - by * way) : at);
        no(way === 1 ? "above-maximum" : "below-minimum", `just ${way === 1 ? "above" : "below"} what is allowed`, () => open ? at : round(at + by * way));
      };
      side(least("minimum"), least("exclusiveMinimum"), old("exclusiveMinimum"), -1, "minimum");
      side(most("maximum"), most("exclusiveMaximum"), old("exclusiveMaximum"), 1, "maximum");
      if (types.has("integer") && !types.has("number") && !Number.isInteger(value + 0.5)) no("not-whole", "a number that isn't whole", () => value + 0.5);
      const multiple = least("multipleOf");
      if (multiple !== undefined && multiple > 0) no("not-a-multiple", `a number that isn't a multiple of ${multiple}`, () => round(value + multiple / 2));
    }
    if (typeof value === "string") {
      // An emoji counts as one character
      const characters = value === "" ? ["a"] : [...value];
      const length = (n: number) => Array.from({ length: n }, (_, i) => characters[i % characters.length]).join("");
      const [from, to] = [least("minLength"), most("maxLength")];
      if (from !== undefined && from > 0) {
        if (from <= LONGEST_TEXT) yes("shortest", `the least length, ${from}`, () => length(from));
        if (from <= LONGEST_TEXT) no("too-short", `one character less than ${from}`, () => length(from - 1));
      }
      if (to !== undefined && to < LONGEST_TEXT) {
        yes("longest", `the greatest length, ${to}`, () => length(to));
        no("too-long", `one character more than ${to}`, () => length(to + 1));
      }
      if ((from ?? 0) > LONGEST_TEXT || (to ?? 0) >= LONGEST_TEXT) this.skipped.push({ name: `${name}/length`, reason: `texts of more than ${LONGEST_TEXT} characters aren't made` });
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
      if ((from ?? 0) > LONGEST_LIST || (to ?? 0) >= LONGEST_LIST) this.skipped.push({ name: `${name}/items`, reason: `lists of more than ${LONGEST_LIST} items aren't made` });
      if (unique && value.length > 0) no("repeated", "the same item twice", () => [first, ...value]);
    }
    if (isObj(value)) {
      const required = requiredOf(all);
      const names = Object.keys(value);
      const without = (name: string) => Object.fromEntries(Object.entries(value).filter(([n]) => n !== name));
      if (names.some((n) => !required.has(n))) yes("only-required", "without what isn't required", () => Object.fromEntries(Object.entries(value).filter(([n]) => required.has(n))));
      for (const name of names) if (required.has(name)) no(`missing-${name}`, `without the required "${name}"`, () => without(name));
    }
    return out;
  }
}

const serversOf = (places: Places, owner: Place): string[] => places.list(owner, "servers").map((s) => serverUrl(places, s));

function routeOf(path: string): Route {
  const route = template(path, path);
  return { ...route, texts: route.segments.map((pieces) => (pieces.every((p) => "text" in p) ? pieces.map((p) => p.text).join("") : undefined)) };
}

/** Whether a path can be both, and the other one comes first. */
function canTake(other: Route, own: Route): boolean {
  let first = 0;
  for (const [i, text] of own.texts.entries()) {
    const theirs = other.texts[i];
    if (text !== undefined && theirs !== undefined && text !== theirs) return false;
    if (first === 0) first = weight(other, i) - weight(own, i);
  }
  return first > 0;
}
const weight = ({ texts, segments }: Route, i: number) => (texts[i] !== undefined ? 2 : (segments[i]?.length ?? 0) > 1 ? 1 : 0);

const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (typeof value === "object" && Object.values(value).every((v) => v === ""));

const BOUNDARY = "apiward-boundary";

/** The parts as they are sent. The check only looks into the other form. */
function multipart(request: MockRequest, parts: readonly MockPart[]): MockRequest {
  const type = /^multipart\//i.test(request.headers["content-type"] ?? "") ? (request.headers["content-type"] as string) : "multipart/form-data";
  const quoted = (name: string) => name.replace(/["\r\n]/g, encodeURIComponent);
  const body = parts.map(({ name, value }) => `--${BOUNDARY}\r\ncontent-disposition: form-data; name="${quoted(name)}"${value === undefined ? `; filename="${quoted(name)}.txt"\r\ncontent-type: text/plain` : value.startsWith("{") ? "\r\ncontent-type: application/json" : ""}\r\n\r\n${value ?? "A file"}\r\n`).join("");
  return { ...request, headers: { ...request.headers, "content-type": `${type.split(";", 1)[0]}; boundary=${BOUNDARY}` }, body: `${body}--${BOUNDARY}--\r\n` };
}

const NO_CREDENTIALS = "no-credentials";
const UNREAD = "nobody can check its value, as OpenAPI doesn't define how it is written";
const TOO_LARGE = "the requests are too large together";
/** Hardly a name that an API has. */
const UNKNOWN = "apiwardUnknown";
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const KINDS: Readonly<Record<string, string>> = { query: "query parameter", header: "header", cookie: "cookie", formData: "form field" };
const label = (p: Parameter) => `${p.in === "path" ? "Path parameter" : `${(KINDS[p.in] ?? p.in).charAt(0).toUpperCase()}${(KINDS[p.in] ?? p.in).slice(1)}`} "${p.name}"`;

const requiredOf = (all: readonly Readonly<Record<string, unknown>>[]) => new Set(all.flatMap((p) => (Array.isArray(p["required"]) ? p["required"].filter((n) => typeof n === "string") : [])));

function pick(all: readonly Readonly<Record<string, unknown>>[], key: string, choose: (...values: number[]) => number): number | undefined {
  const values = all.map((p) => p[key]).filter((v) => typeof v === "number");
  return values.length === 0 ? undefined : values.reduce((a, b) => choose(a, b));
}

/** 0.1 + 0.2 is 0.3 here. */
const round = (n: number) => (Number.isInteger(n) ? n : Number(n.toPrecision(15)));

const brief = (value: unknown) => {
  const text = JSON.stringify(value) ?? "";
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

/** Another item for a list in which all are different. If it isn't valid, the check finds out. */
const other = (item: unknown, i: number): unknown => (typeof item === "number" ? item + i : typeof item === "string" ? `${item}${i}` : item);
