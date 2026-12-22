/** Checks a request against its operation. */
import { parseJson, type MockIssue, type MockRequest, type SchemaError } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { flag, isObj, pointerText, step, text, type Place, type Places } from "./place.ts";
import { grouped, list, pairsOf, plain, record, scalar, type Pairs, type Read } from "./read.ts";
import { decoded } from "./route.ts";

/** Ways to ask for an answer in the query, for clients that can't send `Prefer`. */
export const PREFERENCES = ["__code", "__example", "__dynamic"];
const MOST_ISSUES = 20;

interface Parameter {
  readonly place: Place;
  readonly name: string;
  readonly in: string;
}

export interface Media {
  readonly type: string;
  readonly place: Place;
}

/** What a request to one operation must have. */
export class RequestCheck {
  private readonly places: Places;
  private readonly family: Family;
  private readonly parameters: readonly Parameter[];
  private readonly body: { readonly required: boolean; readonly media: readonly Media[] } | undefined;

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

  issues(request: MockRequest, path: ReadonlyMap<string, string>): MockIssue[] {
    const out: MockIssue[] = [];
    const query = pairsOf(request.query).filter(([name]) => !PREFERENCES.includes(name));
    const cookies = pairsOf(request.headers["cookie"] ?? "", ";");
    const type = mediaType(request.headers["content-type"]);
    const form = this.family === "2.0" && type === "application/x-www-form-urlencoded" ? pairsOf(request.body) : undefined;
    for (const p of this.parameters) {
      if (p.in === "body" || (p.in === "formData" && form === undefined && request.body !== "")) continue; // files and such aren't looked into
      const sent = p.in === "path" ? path.get(p.name) : p.in === "header" ? request.headers[p.name.toLowerCase()] : undefined;
      const pairs = p.in === "query" ? query : p.in === "cookie" ? cookies : p.in === "formData" ? (form ?? []) : undefined;
      const read = p.in === "querystring" ? this.wholeQuery(p, request.query) : pairs !== undefined ? this.pairs(p, pairs) : sent === undefined ? "missing" : this.single(p, sent);
      const where = { in: p.in, name: p.name };
      const label = p.in === "querystring" ? "The query" : p.in === "formData" ? `Form field "${p.name}"` : p.in === "header" ? `Header "${p.name}"` : p.in === "cookie" ? `Cookie "${p.name}"` : `${p.in === "path" ? "Path" : "Query"} parameter "${p.name}"`;
      if (read === "missing") {
        if (flag(p.place, "required")) out.push({ ruleId: "mock/parameter-required", severity: "error", message: `${label} is required`, ...where });
      } else if (read !== "unchecked") for (const e of read.errors) out.push({ ruleId: "mock/parameter-valid", severity: "error", message: about(label, e), ...where, ...at(e) });
      if (out.length >= MOST_ISSUES) return out.slice(0, MOST_ISSUES);
    }
    out.push(...this.bodyIssues(request.body, type));
    return out.slice(0, MOST_ISSUES);
  }

  private schemaOf(p: Parameter): Place | undefined {
    return this.family === "2.0" ? p.place : step(p.place, "schema");
  }

  /** With `content` instead of `schema`. */
  private content(p: Parameter, value: string): Read | "unchecked" {
    const [media] = this.places.entries(p.place, "content");
    const schema = media && step(media[1], "schema");
    if (media === undefined || schema === undefined) return "unchecked";
    if (/^application\/x-www-form-urlencoded/i.test(media[0])) return record(this.places.schemas, schema, grouped(pairsOf(value)));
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
      const separator = this.family === "2.0" ? this.separator(p) : style === "label" && explode ? "." : style === "matrix" && explode ? `;${p.name}=` : ",";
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

  private separator(p: Parameter): string {
    return { ssv: " ", tsv: "\t", pipes: "|" }[text(p.place, "collectionFormat") ?? "csv"] ?? ",";
  }

  /** From the query, cookies or a form. */
  private pairs(p: Parameter, pairs: Pairs): Read | "missing" | "unchecked" {
    const { schemas } = this.places;
    const schema = this.schemaOf(p);
    const mine = pairs.filter(([name]) => name === p.name).map(([, value]) => value);
    if (schema === undefined) return mine[0] === undefined ? "missing" : this.content(p, mine[0]);
    const { types, properties } = schemas.shape(schema);
    const style = text(p.place, "style") ?? "form";
    const explode = isObj(p.place.value) && typeof p.place.value["explode"] === "boolean" ? p.place.value["explode"] : style === "form" || style === "cookie";
    if (types.has("object")) {
      if (style === "deepObject") {
        const inside = pairs.filter(([name]) => name.startsWith(`${p.name}[`) && name.endsWith("]")).map(([name, value]) => [name.slice(p.name.length + 1, -1), value] as const);
        if (inside.some(([name]) => /[[\]]/.test(name))) return "unchecked"; // OpenAPI doesn't say how deeper ones are written
        return inside.length === 0 ? "missing" : record(schemas, schema, grouped(inside));
      }
      if (style === "form" && explode) {
        const fields = pairs.filter(([name]) => properties.has(name));
        return fields.length === 0 ? (properties.size === 0 ? "unchecked" : "missing") : record(schemas, schema, grouped(fields));
      }
    }
    const [first] = mine;
    if (first === undefined) return "missing";
    if (first === "" && mine.length === 1 && flag(p.place, "allowEmptyValue")) return "unchecked";
    if (types.has("array")) {
      const multi = this.family === "2.0" ? text(p.place, "collectionFormat") === "multi" : explode;
      if (multi) return list(schemas, schema, mine.map(plain));
      const separator = this.family === "2.0" ? this.separator(p) : style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",";
      const parts = separator === "," ? first.split(",").map(plain) : plain(first).split(separator);
      return list(schemas, schema, parts);
    }
    if (types.has("object")) {
      const parts = style === "form" ? first.split(",").map(plain) : plain(first).split(style === "spaceDelimited" ? " " : "|");
      return record(schemas, schema, grouped(parts.flatMap((name, i) => (i % 2 === 0 ? [[name, parts[i + 1] ?? ""] as const] : [])), (t) => t));
    }
    return scalar(schemas, schema, plain(first));
  }

  private bodyIssues(sent: string, type: string | undefined): MockIssue[] {
    if (this.body === undefined) return [];
    const { required, media } = this.body;
    const issue = (ruleId: string, message: string, more: object = {}): MockIssue => ({ ruleId: `mock/${ruleId}`, severity: "error", message, in: "body", ...more });
    if (sent === "") return required ? [issue("body-required", "The request needs a body")] : [];
    if (media.length === 0) return [];
    const chosen = type === undefined ? (media.length === 1 ? media[0] : undefined) : media.find((m) => mediaType(m.type) === type) ?? media.find((m) => covers(m.type, type));
    if (chosen === undefined) {
      const takes = media.map((m) => m.type).slice(0, 10).join(", ");
      return [issue("body-type", type === undefined ? `The request needs a Content-Type: ${takes}` : `The body can't be ${type}; the operation takes ${takes}`)];
    }
    const schema = step(chosen.place, "schema");
    if (schema === undefined) return [];
    const actual = type ?? chosen.type;
    const { schemas } = this.places;
    const read = isJson(actual) ? this.json(schema, sent) : actual === "application/x-www-form-urlencoded" ? record(schemas, schema, grouped(pairsOf(sent))) : actual === "text/plain" ? scalar(schemas, schema, sent) : undefined;
    return (read?.errors ?? []).map((e) => issue("body-valid", about("The body", e), at(e)));
  }
}

const about = (label: string, e: SchemaError) => `${label}${e.instancePointer.length > 0 ? ` at ${pointerText(e.instancePointer)}` : ""}: ${e.message}`;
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
