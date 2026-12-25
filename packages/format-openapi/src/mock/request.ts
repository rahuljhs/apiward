/** Checks a request against its operation. */
import { parseJson, toValue, type MockIssue, type MockRequest, type SchemaError } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { flag, isObj, pointerText, step, text, type Place, type Places } from "./place.ts";
import { grouped, list, pairsOf, plain, record, scalar, type Pairs, type Read } from "./read.ts";
import { decoded } from "./route.ts";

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

/** What a request to one operation must have. */
export class RequestCheck {
  private readonly places: Places;
  private readonly family: Family;
  readonly parameters: readonly Parameter[];
  readonly body: { readonly required: boolean; readonly media: readonly Media[] } | undefined;

  constructor(places: Places, family: Family, item: Place, operation: Place) {
    this.places = places;
    this.family = family;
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

  all(request: MockRequest, path: ReadonlyMap<string, string>): Found {
    const [parameters, body] = [this.inParameters(request, path), this.inBody(request.body, mediaType(request.headers["content-type"]))];
    return { issues: [...parameters.issues, ...body.issues].slice(0, MOST_ISSUES), unchecked: [...parameters.unchecked, ...body.unchecked].slice(0, MOST_ISSUES) };
  }

  inParameters(request: MockRequest, path: ReadonlyMap<string, string>): Found {
    const out: MockIssue[] = [];
    const unchecked: string[] = [];
    const query = new Sent(pairsOf(request.query).filter(([name]) => !PREFERENCES.includes(name)));
    const cookies = new Sent(pairsOf(request.headers["cookie"] ?? "", ";"));
    const type = mediaType(request.headers["content-type"]);
    const form = this.family === "2.0" && type === "application/x-www-form-urlencoded" ? new Sent(pairsOf(request.body)) : undefined;
    for (const p of this.parameters) {
      if (p.in === "body" || (p.in === "formData" && form === undefined && request.body !== "")) continue; // files and such aren't looked into
      const sent = p.in === "path" ? path.get(p.name) : p.in === "header" ? headerOf(request.headers, p.name) : undefined;
      const pairs = p.in === "query" ? query : p.in === "cookie" ? cookies : p.in === "formData" ? (form ?? NOTHING) : undefined;
      const read = p.in === "querystring" ? this.wholeQuery(p, request.query) : pairs !== undefined ? this.pairs(p, pairs) : sent === undefined ? "missing" : this.single(p, sent);
      const where = { in: p.in, name: p.name };
      const label = p.in === "querystring" ? "The query" : p.in === "formData" ? `Form field "${p.name}"` : p.in === "header" ? `Header "${p.name}"` : p.in === "cookie" ? `Cookie "${p.name}"` : `${p.in === "path" ? "Path" : "Query"} parameter "${p.name}"`;
      if (read === "missing") {
        if (flag(p.place, "required")) out.push({ ruleId: "mock/parameter-required", severity: "error", message: `${label} is required`, ...where });
      } else if (read !== "unchecked") for (const e of read.errors) {
        if (e.unchecked === true) unchecked.push(about(label, e));
        else out.push({ ruleId: "mock/parameter-valid", severity: "error", message: about(label, e), ...where, ...at(e) });
      }
      if (out.length >= MOST_ISSUES) break;
    }
    return { issues: out.slice(0, MOST_ISSUES), unchecked };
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
    return isJson(media[0]) ? this.json(schema, plain(value)) : "unchecked";
  }

  private json(schema: Place, value: string): Read {
    const { doc, diagnostics } = parseJson(value, "request:body");
    const wrong = diagnostics.find((d) => (d.severity ?? "error") === "error");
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
    if (schema === undefined) return this.content(p, sent.replaceAll("+", "%2B"));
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
    const chosen = type === undefined ? (media.length === 1 ? media[0] : undefined) : media.find((m) => mediaType(m.type) === type) ?? media.find((m) => covers(m.type, type));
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
