/** Checks a request against its operation. */
import { parseJson, toValue, type Diagnostic, type MockIssue, type MockRequest, type SchemaError } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { flag, isObj, pointerText, step, text, type Place, type Places } from "./place.ts";
import { grouped, list, pairsOf, plain, record, scalar, type Pairs, type Read } from "./read.ts";
import { decoded } from "./route.ts";
import { schemeOf } from "./security.ts";
import { descriptionsOf, unknownNames } from "./unknown.ts";

/** Ways to ask for an answer in the query, for clients that can't send `Prefer`. */
export const PREFERENCES = ["__code", "__example", "__dynamic", "__seed", "__no-answer"];
const MOST_ISSUES = 20;

export interface Parameter {
  readonly place: Place;
  readonly name: string;
  readonly in: string;
}

export interface Media {
  readonly type: string;
  readonly place: Place;
}

export interface Found {
  readonly issues: readonly MockIssue[];
  /** What takes too long to check. */
  readonly unchecked: readonly string[];
}

/** Of ranges such as `text/*` and the one for everything, the closest one counts. */
export const closest = <M extends { readonly type: string }>(media: readonly M[], type: string): M | undefined => {
  const all = media.filter((m) => covers(m.type, type));
  return all.find((m) => !m.type.startsWith("*")) ?? all[0];
};

/** Those with the same parameters, such as `v=2`, or else all of the same type, or else a range such as `text/*`. */
export function fittingMedia<M extends { readonly type: string }>(media: readonly M[], header: string, type: string): readonly M[] {
  const written = (t: string) => t.toLowerCase().split(";").map((p) => p.trim()).filter((p) => p !== "" && !p.startsWith("charset=")).join(";");
  const same = media.filter((m) => mediaType(m.type) === type);
  const exact = same.filter((m) => written(m.type) === written(header));
  return exact.length > 0 ? exact : same.length > 0 ? same : [closest(media, type)].filter((m) => m !== undefined);
}

/** Programs take the last of two equal names, so that is no mistake in the syntax. */
export const isWrongJson = (d: Diagnostic): boolean => (d.severity ?? "error") === "error" && d.ruleId !== "json/duplicate-key";

/** What a request to one operation must have. */
export class RequestCheck {
  private readonly places: Places;
  private readonly family: Family;
  private readonly operation: Place;
  readonly parameters: readonly Parameter[];
  readonly body: { readonly required: boolean; readonly media: readonly Media[] } | undefined;
  /** Names that can be in the query, and those that can have any names in brackets. Undefined if there can be any. */
  private names: { readonly known: ReadonlySet<string>; readonly nested: ReadonlySet<string> } | undefined | "not yet" = "not yet";

  constructor(places: Places, family: Family, item: Place, operation: Place) {
    this.places = places;
    this.family = family;
    this.operation = operation;
    const all = new Map<string, Parameter>();
    for (const owner of [item, operation]) {
      for (const place of places.list(owner, "parameters")) {
        const name = text(place, "name") ?? "";
        const where = text(place, "in") ?? "";
        all.set(`${where} ${where === "header" ? name.toLowerCase() : name}`, { place, name, in: where });
      }
    }
    this.parameters = [...all.values()].filter((p) => !(p.in === "header" && /^(?:accept|content-type|authorization)$/i.test(p.name)));
    if (family === "2.0") {
      const sent = this.parameters.find((p) => p.in === "body");
      const consumes = strings(operation, "consumes") ?? strings(places.root, "consumes") ?? ["application/json"];
      if (sent !== undefined) this.body = { required: flag(sent.place, "required"), media: consumes.map((type) => ({ type, place: sent.place })) };
    } else {
      const place = places.at(operation, "requestBody");
      if (place !== undefined) this.body = { required: flag(place, "required"), media: places.entries(place, "content").map(([type, place]) => ({ type, place })) };
    }
  }

  /** `keep`: what counts, before the list is shortened. */
  all(request: MockRequest, path: ReadonlyMap<string, string>, keep: (issue: MockIssue) => boolean = () => true): Found {
    const [parameters, body] = [this.inParameters(request, path), this.inBody(request.body, mediaType(request.headers["content-type"]))];
    return { issues: [...parameters.issues, ...body.issues].filter(keep).slice(0, MOST_ISSUES), unchecked: [...parameters.unchecked, ...body.unchecked].slice(0, MOST_ISSUES) };
  }

  /**
   * What the contract doesn't have: query parameters, and properties and form fields of the body. OpenAPI allows them, so
   * they aren't in `issues`, but they can be typos. `url` is the path of the operation in the description, which can have a query.
   */
  unknown(request: MockRequest, url = ""): MockIssue[] {
    return [...this.unknownInQuery(request.query, url), ...this.unknownInBody(request)].slice(0, MOST_ISSUES);
  }

  /** The JSON or the form of a request without mistakes; undefined for all others. */
  bodyOf(request: MockRequest): unknown {
    const type = mediaType(request.headers["content-type"]);
    if (request.body === "") return undefined;
    if (this.family === "2.0" && this.body === undefined) return type === "application/x-www-form-urlencoded" ? Object.fromEntries(this.read("formData", request.body)) : undefined;
    const chosen = this.mediaFor(type);
    if (chosen === undefined) return undefined;
    const actual = type ?? mediaType(chosen.type) ?? "";
    const schema = step(chosen.place, "schema");
    if (isJson(actual)) return parsed(request.body);
    return actual === "application/x-www-form-urlencoded" && schema !== undefined ? this.form(chosen.place, schema, pairsOf(request.body))?.value : undefined;
  }

  /** The value of a parameter, as its schema reads it. */
  valueOf(p: Parameter, sent: string): unknown {
    const read = this.single(p, sent);
    return read === "unchecked" ? undefined : read.value;
  }

  /** The values of the query parameters that are there, by name. */
  queryOf(query: string): Map<string, unknown> {
    return this.read("query", query);
  }

  private read(where: "query" | "formData", text: string): Map<string, unknown> {
    const sent = new Sent(pairsOf(text));
    const out = new Map<string, unknown>();
    for (const p of this.parameters) {
      const read = p.in === where && sent.of(p.name).length > 0 ? this.pairs(p, sent) : "missing";
      if (read !== "missing" && read !== "unchecked" && read.errors.length === 0) out.set(p.name, read.value);
    }
    return out;
  }

  private unknownInQuery(query: string, url: string): MockIssue[] {
    if (query === "") return [];
    if (this.names === "not yet") this.names = this.queryNames(url);
    if (this.names === undefined) return [];
    const { known, nested } = this.names;
    return unknownNames(sentNames(query), (name) => known.has(name) || PREFERENCES.includes(name) || (name.includes("[") && (nested.has(name.slice(0, name.indexOf("["))) || known.has(name.slice(0, name.indexOf("]") + 1)))), known, "query");
  }

  private queryNames(url: string): Exclude<RequestCheck["names"], "not yet"> {
    const known = new Set<string>();
    const nested = new Set<string>();
    for (const p of this.parameters) {
      if (p.in === "querystring") return undefined;
      if (p.in !== "query") continue;
      const schema = this.schemaOf(p);
      const style = text(p.place, "style") ?? "form";
      const { types } = schema === undefined || this.family === "2.0" ? { types: new Set<string>() } : this.places.schemas.shape(schema);
      if (style === "deepObject") {
        const inside = schema === undefined ? undefined : descriptionsOf(this.places).of(schema);
        if (inside === undefined || inside.open || !types.has("object")) nested.add(p.name);
        else for (const name of [...inside.names.keys(), ...inside.named]) known.add(`${p.name}[${name}]`);
      }
      if (schema !== undefined && types.has("object") && style !== "deepObject" && (choice(p.place, "explode") ?? style === "form")) {
        // Its properties are the parameters
        const { names, open } = descriptionsOf(this.places).of(schema);
        if (open) return undefined;
        for (const name of names.keys()) known.add(name);
        // It can also be something else, under its own name
        if (types.size > 1) known.add(p.name);
      } else if (style !== "deepObject") known.add(p.name);
    }
    // Credentials are asked for in another place, and can be sent to operations that don't need them
    const { root } = this.places;
    const schemes = [...this.places.entries(this.places.at(root, "components"), "securitySchemes"), ...this.places.entries(root, "securityDefinitions")].map(([, place]) => place);
    const list = [this.operation, root].flatMap((owner) => (isObj(owner.value) && Array.isArray(owner.value["security"]) ? owner.value["security"].filter(isObj) : []));
    for (const name of new Set(list.flatMap((r) => Object.keys(r)))) schemes.push(...(name.includes("/") ? [schemeOf(this.places, name)] : []).filter((s) => s !== undefined));
    for (const scheme of schemes) if (text(scheme, "in") === "query") known.add(text(scheme, "name") ?? "");
    // AWS: "/{Key}?acl" and "/#Action=CreateTags"
    for (const part of url.split(/[?#]/).slice(1)) for (const [name] of pairsOf(part)) known.add(name);
    return { known, nested };
  }

  private unknownInBody(request: MockRequest): MockIssue[] {
    const type = mediaType(request.headers["content-type"]);
    if (request.body === "") return [];
    if (this.family === "2.0" && this.body === undefined) {
      const known = new Set(this.parameters.filter((p) => p.in === "formData").map((p) => p.name));
      return type === "application/x-www-form-urlencoded" && known.size > 0 ? unknownNames(sentNames(request.body), (name) => known.has(name), known, "body") : [];
    }
    const chosen = this.mediaFor(type);
    const schema = chosen && step(chosen.place, "schema");
    if (chosen === undefined || schema === undefined) return [];
    const actual = type ?? mediaType(chosen.type) ?? "";
    const described = descriptionsOf(this.places);
    if (isJson(actual)) {
      const value = parsed(request.body);
      return value === undefined ? [] : described.inValue(schema, value);
    }
    if (actual !== "application/x-www-form-urlencoded") return [];
    const { names, named, open } = described.of(schema);
    if (open) return [];
    const known = new Set([...names.keys(), ...named]);
    // An object can be written as its properties
    const encoding = this.places.at(chosen.place, "encoding");
    if (isObj(encoding?.value)) for (const name of Object.keys(encoding.value)) for (const place of names.get(name) ?? []) {
      const inner = described.of(place);
      // Of an object that can have any
      if (inner.open && this.places.schemas.shape(place).types.has("object")) return [];
      for (const n of inner.names.keys()) known.add(n);
    }
    return unknownNames(sentNames(request.body), (name) => known.has(name) || known.has(name.split("[", 1)[0] as string), known, "body");
  }

  /** The media type that a body is, or undefined if it can't be told. */
  mediaFor(type: string | undefined): Media | undefined {
    const media = this.body?.media ?? [];
    return type === undefined ? (media.length === 1 ? media[0] : undefined) : (media.find((m) => mediaType(m.type) === type) ?? closest(media, type));
  }

  inParameters(request: MockRequest, path: ReadonlyMap<string, string>): Found {
    const out: MockIssue[] = [];
    const unchecked: string[] = [];
    const reader = this.reader(request, path);
    for (const p of this.parameters) {
      const read = reader(p);
      if (read === undefined) continue;
      const where = { in: p.in, name: p.name };
      const label = p.in === "querystring" ? "The query" : p.in === "formData" ? `Form field "${p.name}"` : p.in === "header" ? `Header "${p.name}"` : p.in === "cookie" ? `Cookie "${p.name}"` : `${p.in === "path" ? "Path" : "Query"} parameter "${p.name}"`;
      if (read === "missing") {
        if (flag(p.place, "required")) out.push({ ruleId: "mock/parameter-required", severity: "error", message: `${label} is required`, ...where });
      } else if (read !== "unchecked") for (const e of read.errors) {
        // `readOnly` is about properties. A parameter can share the schema of one
        if (e.keyword === "readOnly" && e.instancePointer.length === 0) continue;
        if (e.unchecked === true) unchecked.push(about(label, e));
        else out.push({ ruleId: "mock/parameter-valid", severity: "error", message: about(label, e), ...where, ...at(e) });
      }
      if (out.length >= MOST_ISSUES) break;
    }
    return { issues: out.slice(0, MOST_ISSUES), unchecked };
  }

  /** The parameters that a request has. `sure` is false if nobody can tell, and there is no `value` if it isn't read. */
  sent(request: MockRequest, path: ReadonlyMap<string, string>): { readonly parameter: Parameter; readonly sure: boolean; readonly value?: unknown }[] {
    const reader = this.reader(request, path);
    return this.parameters.flatMap((parameter): ReturnType<RequestCheck["sent"]> => {
      const read = reader(parameter);
      if (read === "missing" || (read === undefined && parameter.in === "body")) return [];
      if (read === undefined || read === "unchecked") return [{ parameter, sure: false }];
      return [{ parameter, sure: true, ...(read.value === undefined ? {} : { value: read.value }) }];
    });
  }

  /** Whether nobody can tell what the value of a parameter is: OpenAPI doesn't define each way to write one. */
  isUnread(p: Parameter, request: MockRequest, path: ReadonlyMap<string, string>): boolean {
    const read = this.reader(request, path)(p);
    return read === undefined || read === "unchecked";
  }

  /** The same for a form: one such field is enough. */
  isUnreadForm(request: MockRequest): boolean {
    const chosen = this.mediaFor(mediaType(request.headers["content-type"]));
    const schema = chosen && step(chosen.place, "schema");
    return chosen !== undefined && schema !== undefined && this.form(chosen.place, schema, pairsOf(request.body)) === undefined;
  }

  /** Reads the parameters of a request. Undefined for those that aren't looked into, such as files. */
  private reader(request: MockRequest, path: ReadonlyMap<string, string>): (p: Parameter) => Read | "missing" | "unchecked" | undefined {
    const query = new Sent(pairsOf(request.query).filter(([name]) => !PREFERENCES.includes(name)));
    const cookies = new Sent(pairsOf(request.headers["cookie"] ?? "", ";"));
    const type = mediaType(request.headers["content-type"]);
    const form = this.family === "2.0" && type === "application/x-www-form-urlencoded" ? new Sent(pairsOf(request.body)) : undefined;
    return (p) => {
      if (p.in === "body" || (p.in === "formData" && form === undefined && request.body !== "")) return undefined;
      const sent = p.in === "path" ? path.get(p.name) : p.in === "header" ? headerOf(request.headers, p.name) : undefined;
      const pairs = p.in === "query" ? query : p.in === "cookie" ? cookies : p.in === "formData" ? (form ?? NOTHING) : undefined;
      return p.in === "querystring" ? this.wholeQuery(p, request.query) : pairs !== undefined ? this.pairs(p, pairs) : sent === undefined ? "missing" : this.single(p, sent);
    };
  }

  private schemaOf(p: Parameter): Place | undefined {
    return this.family === "2.0" ? p.place : step(p.place, "schema");
  }

  /** With `content` instead of `schema`. */
  private content(p: Parameter, value: string): Read | "unchecked" {
    const [media] = this.places.entries(p.place, "content");
    const schema = media && step(media[1], "schema");
    if (media === undefined || schema === undefined) return "unchecked";
    if (/^application\/x-www-form-urlencoded/i.test(media[0])) return this.form(media[1], schema, pairsOf(value)) ?? "unchecked";
    // A header is sent as it is
    return isJson(media[0]) ? this.json(schema, p.in === "header" ? value : plain(value)) : "unchecked";
  }

  private json(schema: Place, value: string): Read {
    const { doc, diagnostics } = parseJson(value, "request:body");
    const wrong = diagnostics.find(isWrongJson);
    if (doc === undefined || wrong !== undefined) return { value: undefined, errors: [{ instancePointer: [], schemaPointer: "", keyword: "json", message: `is not valid JSON: ${wrong?.message ?? "it can't be read"}`, instance: { kind: "scalar", value: null, range: { file: "", start: 0, end: 0 } } }] };
    return { value: undefined, errors: this.places.schemas.validateNode(schema, doc.root, "input") };
  }

  private wholeQuery(p: Parameter, query: string): Read | "missing" | "unchecked" {
    const sent = query.split("&").filter((pair) => !PREFERENCES.includes(pair.split("=", 1)[0] as string)).join("&");
    return sent === "" ? "missing" : this.content(p, sent);
  }

  /** From the path, or a header. */
  private single(p: Parameter, sent: string): Read | "unchecked" {
    const { schemas } = this.places;
    const decode = p.in === "path" ? decoded : (t: string) => t.trim();
    const schema = this.schemaOf(p);
    if (schema === undefined) return this.content(p, p.in === "header" ? sent : sent.replaceAll("+", "%2B"));
    const { types } = schemas.shape(schema);
    const style = text(p.place, "style") ?? "simple";
    const explode = flag(p.place, "explode");
    let value = sent;
    if (style === "label") value = sent.replace(/^\./, "");
    if (style === "matrix") value = sent.startsWith(`;${p.name}=`) ? sent.slice(p.name.length + 2) : sent;
    if (types.has("array")) {
      const old = this.family === "2.0" ? this.separator(p) : ",";
      // Spaces and such can only be there encoded
      if (old !== ",") return list(schemas, schema, decode(value).split(old));
      const separator = this.family === "2.0" ? "," : style === "label" && explode ? "." : style === "matrix" && explode ? `;${p.name}=` : ",";
      return list(schemas, schema, value.split(separator).map(decode));
    }
    if (types.has("object")) {
      if (style !== "simple") return "unchecked";
      const parts = value.split(",");
      const pairs: Pairs = explode ? pairsOf(value, ",") : parts.flatMap((name, i) => (i % 2 === 0 ? [[decode(name), parts[i + 1] ?? ""] as const] : []));
      return record(schemas, schema, grouped(pairs, decode));
    }
    return scalar(schemas, schema, decode(value));
  }

  /** What is wrong with a header of an answer, which is written as one of a request. */
  wrongHeader(name: string, place: Place, sent: string): { readonly wrong: readonly SchemaError[]; readonly unchecked: boolean } {
    const read = this.single({ name, place, in: "header" }, sent);
    if (read === "unchecked") return { wrong: [], unchecked: true };
    return { wrong: read.errors.filter((e) => e.unchecked !== true), unchecked: read.errors.some((e) => e.unchecked === true) };
  }

  private separator(p: Parameter): string {
    return { ssv: " ", tsv: "\t", pipes: "|" }[text(p.place, "collectionFormat") ?? "csv"] ?? ",";
  }

  /** From the query, cookies or a form. */
  private pairs(p: Parameter, pairs: Sent): Read | "missing" | "unchecked" {
    const schema = this.schemaOf(p);
    if (schema === undefined) {
      const [first] = pairs.of(p.name);
      return first === undefined ? "missing" : this.content(p, first);
    }
    const old = this.family === "2.0";
    const style = text(p.place, "style") ?? "form";
    return this.styled(
      {
        name: p.name,
        schema,
        style,
        explode: old ? text(p.place, "collectionFormat") === "multi" : (choice(p.place, "explode") ?? (style === "form" || style === "cookie")),
        separator: old ? this.separator(p) : separatorOf(style),
        empty: flag(p.place, "allowEmptyValue"),
        // Only in queries and forms is + a space
        decode: p.in === "cookie" ? decoded : plain,
      },
      pairs,
    );
  }

  private styled({ name, schema, style, explode, separator, empty, decode }: Styled, pairs: Sent): Read | "missing" | "unchecked" {
    const { schemas } = this.places;
    const { types, properties } = schemas.shape(schema);
    if (style === "deepObject") {
      const inside = pairs.inside(name).filter(([n]) => n.endsWith("]")).map(([n, value]) => [n.slice(name.length + 1, -1), value] as const);
      // OpenAPI doesn't say how lists and deeper ones are written
      if (inside.length > 0 && (!types.has("object") || inside.some(([n]) => /[[\]]/.test(n)))) return "unchecked";
      if (types.has("object")) return inside.length === 0 ? "missing" : record(schemas, schema, grouped(inside));
    }
    if (types.has("object") && explode) {
      const fields = properties.size < pairs.all.length ? [...properties.keys()].flatMap((n) => pairs.of(n).map((v) => [n, v] as const)) : pairs.all.filter(([n]) => properties.has(n));
      return fields.length === 0 ? (properties.size === 0 ? "unchecked" : "missing") : record(schemas, schema, grouped(fields, decode));
    }
    const mine = pairs.of(name);
    const [first] = mine;
    if (first === undefined) return "missing";
    if (first === "" && mine.length === 1 && empty) return "unchecked";
    const parts = () => (separator === "," ? first.split(",").map(decode) : decode(first).split(separator));
    if (types.has("array")) return list(schemas, schema, explode ? mine.map(decode) : parts());
    if (types.has("object")) {
      const all = parts();
      return record(schemas, schema, grouped(all.flatMap((n, i) => (i % 2 === 0 ? [[n, all[i + 1] ?? ""] as const] : [])), (t) => t));
    }
    return scalar(schemas, schema, decode(first));
  }

  /** A form, with each field as `encoding` says. Undefined when a field can't be read. */
  private form(media: Place, schema: Place, all: Pairs): Read | undefined {
    const pairs = new Sent(all);
    const { schemas } = this.places;
    const { properties } = schemas.shape(schema);
    const encoding = this.places.at(media, "encoding");
    const value = new Map<string, unknown>();
    const used = new Set<string>();
    for (const [name, property] of properties) {
      const { types, items, properties: inner } = schemas.shape(property);
      const how = this.places.at(encoding, name);
      const style = text(how, "style");
      const explode = choice(how, "explode");
      const styled = style !== undefined || explode !== undefined;
      const type = text(how, "contentType");
      const complex = types.has("object") || (types.has("array") && items !== undefined && schemas.shape(items).types.has("object"));
      let read: Read | "missing" | "unchecked";
      if (!styled && (complex || (type !== undefined && isJson(type)))) {
        const mine = pairs.of(name).map((v) => jsonValue(plain(v)));
        if (mine.some((v) => v === undefined)) return undefined;
        // A list is several fields, or one with all of it
        const values = mine.map((v) => (v as { value: unknown }).value);
        read = values.length === 0 ? "missing" : { value: types.has("array") && !(values.length === 1 && Array.isArray(values[0])) ? values : values[0], errors: [] };
      } else {
        const s = style ?? "form";
        read = this.styled({ name, schema: property, style: s, explode: explode ?? s === "form", separator: separatorOf(s), empty: false, decode: plain }, pairs);
        if (read !== "missing" && types.has("object")) for (const n of s === "deepObject" ? pairs.inside(name).map(([n]) => n) : inner.keys()) used.add(n);
      }
      if (read === "unchecked") return undefined;
      if (read === "missing") continue;
      used.add(name);
      value.set(name, read.value);
    }
    for (const [name, texts] of grouped(all)) if (!used.has(name) && !value.has(name)) value.set(name, texts.length === 1 ? texts[0] : texts);
    const whole = Object.fromEntries(value);
    return { value: whole, errors: schemas.validate(schema, whole, "input") };
  }

  private inBody(sent: string, type: string | undefined): Found {
    if (this.body === undefined) return RIGHT;
    const { required, media } = this.body;
    const issue = (ruleId: string, message: string, more: object = {}): MockIssue => ({ ruleId: `mock/${ruleId}`, severity: "error", message, in: "body", ...more });
    const wrong = (...issues: MockIssue[]): Found => ({ issues, unchecked: [] });
    if (sent === "") return required ? wrong(issue("body-required", "The request needs a body")) : RIGHT;
    if (media.length === 0) return RIGHT;
    const chosen = this.mediaFor(type);
    if (chosen === undefined) {
      const takes = media.map((m) => m.type).slice(0, 10).join(", ");
      return wrong(issue("body-type", type === undefined ? `The request needs a Content-Type: ${takes}` : `The body can't be ${type}; the operation takes ${takes}`));
    }
    const schema = step(chosen.place, "schema");
    if (schema === undefined) return RIGHT;
    const actual = type ?? chosen.type;
    const { schemas } = this.places;
    const read = isJson(actual) ? this.json(schema, sent) : actual === "application/x-www-form-urlencoded" ? this.form(chosen.place, schema, pairsOf(sent)) : actual === "text/plain" ? scalar(schemas, schema, sent) : undefined;
    const errors = read?.errors ?? [];
    return { issues: errors.filter((e) => e.unchecked !== true).map((e) => issue("body-valid", about("The body", e), at(e))), unchecked: errors.filter((e) => e.unchecked === true).map((e) => about("The body", e)) };
  }
}

/** What was sent, found by its name: there can be as many parameters as pairs. */
class Sent {
  readonly all: Pairs;
  private readonly named = new Map<string, string[]>();
  /** By the part before a `[`. */
  private readonly nested = new Map<string, (readonly [string, string])[]>();

  constructor(all: Pairs) {
    this.all = all;
    for (const pair of all) {
      const [name, value] = pair;
      const same = this.named.get(name);
      if (same === undefined) this.named.set(name, [value]);
      else same.push(value);
      const at = name.indexOf("[");
      if (at === -1) continue;
      const owner = name.slice(0, at);
      const others = this.nested.get(owner);
      if (others === undefined) this.nested.set(owner, [pair]);
      else others.push(pair);
    }
  }

  /** Values, not decoded. */
  of(name: string): readonly string[] {
    return this.named.get(name) ?? [];
  }

  /** `name[…]=…` */
  inside(name: string): Pairs {
    // A name can have a bracket itself
    return name.includes("[") ? this.all.filter(([n]) => n.startsWith(`${name}[`)) : (this.nested.get(name) ?? []);
  }
}

const NOTHING = new Sent([]);
const RIGHT: Found = { issues: [], unchecked: [] };

interface Styled {
  readonly name: string;
  readonly schema: Place;
  readonly style: string;
  readonly explode: boolean;
  readonly separator: string;
  /** Whether it can be there without a value. */
  readonly empty: boolean;
  readonly decode: (text: string) => string;
}

const separatorOf = (style: string) => (style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",");

function choice(place: Place | undefined, key: string): boolean | undefined {
  const v = isObj(place?.value) ? place.value[key] : undefined;
  return typeof v === "boolean" ? v : undefined;
}

/** Without the places of its values, which the checks have already looked at. */
function parsed(json: string): unknown {
  try {
    return JSON.parse(json.replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

function sentNames(query: string): { readonly name: string; readonly valued: boolean }[] {
  return query.split("&").flatMap((pair) => {
    const [found] = pairsOf(pair);
    return found === undefined ? [] : [{ name: found[0], valued: /=[^=]/.test(pair) }]; // "c2VjcmV0=" is a value itself
  });
}

function jsonValue(text: string): { readonly value: unknown } | undefined {
  const { doc, diagnostics } = parseJson(text, "request:body");
  return doc === undefined || diagnostics.some((d) => (d.severity ?? "error") === "error") ? undefined : { value: toValue(doc.root) };
}

/** Not what every object has, such as `constructor`. */
export const headerOf = (headers: Readonly<Record<string, string | undefined>>, name: string): string | undefined => (Object.hasOwn(headers, name.toLowerCase()) ? headers[name.toLowerCase()] : undefined);

/** Without what was sent: the log has these messages too. */
const about = (label: string, e: SchemaError) => `${label}${e.instancePointer.length > 0 ? ` at ${pointerText(e.instancePointer)}` : ""}: ${e.message.replace(/ \(got -?[\d.][^)]*\)$/, "")}`;
const at = (e: SchemaError) => (e.instancePointer.length > 0 ? { pointer: pointerText(e.instancePointer) } : {});

export function strings(place: Place, key: string): string[] | undefined {
  const v = isObj(place.value) ? place.value[key] : undefined;
  const all = Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  return all.length > 0 ? all : undefined;
}

/** Without parameters, in small letters. */
export function mediaType(header: string | undefined): string | undefined {
  const type = header?.split(";", 1)[0]?.trim().toLowerCase();
  return type === "" ? undefined : type;
}

/** Whether a range such as `text/*` has the media type. */
export function covers(range: string, type: string): boolean {
  const r = mediaType(range) ?? "";
  return r === "*/*" || r === "*" || r === type || (r.endsWith("/*") && type.startsWith(r.slice(0, -1)));
}
