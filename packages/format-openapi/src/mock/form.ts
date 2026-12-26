/** What a request to an operation can have, filled in with values that work, and the request that comes of it. */
import type { MockBody, MockField, MockForm, MockPart, MockRequest } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { flag, isObj, step, text, type Place, type Places } from "./place.ts";
import { mediaType, strings, type Parameter, type RequestCheck } from "./request.ts";
import { schemesFor } from "./security.ts";

export const FORM = "application/x-www-form-urlencoded";
/** Not looked into, but a required body can't be empty. */
export const SOME_FILE = "(the mock doesn't look into this)";

export class FormOf {
  private readonly places: Places;
  private readonly family: Family;
  /** The path up to a "#" or "?", which some descriptions have. */
  private readonly route: string;
  private readonly operation: Place;
  private readonly check: RequestCheck;
  private readonly parameters: ReadonlyMap<string, Parameter>;
  private readonly seed: number;

  constructor(places: Places, family: Family, path: string, operation: Place, check: RequestCheck, seed: number) {
    this.places = places;
    this.family = family;
    this.route = path.split(/[?#]/, 1)[0] as string;
    this.operation = operation;
    this.check = check;
    this.parameters = new Map(check.parameters.map((p) => [keyOf(p), p]));
    this.seed = seed;
  }

  form(responses: MockForm["responses"]): MockForm {
    const fields: MockField[] = [];
    const known = new Set<string>();
    for (const s of schemesFor(this.places, this.operation)) {
      if (known.has(keyOf(s))) continue;
      known.add(keyOf(s));
      // It can be declared as a parameter too, which says more about it
      const p = this.parameters.get(keyOf(s));
      const about = p && text(p.place, "description");
      fields.push({ ...s, value: (p && this.example(p)) || s.value, required: true, credential: true, ...(about !== undefined ? { about } : {}) });
    }
    for (const p of this.check.parameters) {
      if (p.in === "body" || known.has(keyOf(p))) continue;
      known.add(keyOf(p));
      const required = flag(p.place, "required") || p.in === "path";
      const example = this.example(p);
      const about = text(p.place, "description");
      fields.push({ in: p.in, name: p.name, required, value: required ? example : "", example, ...(about !== undefined ? { about } : {}) });
    }
    // The description should declare what is in its path, but the request needs it either way
    for (const [, name = ""] of this.route.matchAll(IN_PATH)) {
      const field = { in: "path", name };
      if (!known.has(keyOf(field))) fields.push({ ...field, required: true, value: "1" });
      known.add(keyOf(field));
    }
    return { fields, bodies: this.bodies(), responses };
  }

  /** What the body of this media type is made from. */
  sampleOf(type: string): unknown {
    const media = this.check.body?.media.find((m) => m.type === type)?.place;
    return media && this.value(media, step(media, "schema"));
  }

  /** A body of `application/x-www-form-urlencoded`. */
  formText(type: string, value: unknown): string {
    const media = this.check.body?.media.find((m) => m.type === type)?.place;
    return media === undefined ? "" : written(this.pairsOf(media, value));
  }

  private value(owner: Place, schema: Place | undefined): unknown {
    const given = step(owner, "example") ?? this.places.entries(owner, "examples").flatMap(([, e]) => step(e, "dataValue") ?? step(e, "value") ?? [])[0];
    if (given !== undefined && this.family !== "2.0") return given.value;
    return schema === undefined ? undefined : this.places.schemas.generate(schema, { seed: this.seed, direction: "input" }).value;
  }

  private schemaOf(p: Parameter): { readonly owner: Place; readonly schema: Place | undefined; readonly media?: string } {
    if (this.family === "2.0") return { owner: p.place, schema: p.place };
    const media = this.places.entries(p.place, "content")[0];
    return media === undefined ? { owner: p.place, schema: step(p.place, "schema") } : { owner: media[1], schema: step(media[1], "schema"), media: media[0] };
  }

  private example(p: Parameter): string {
    const { owner, schema, media } = this.schemaOf(p);
    const value = this.value(owner, schema);
    if (media !== undefined) return isJson(media) ? JSON.stringify(value) : mediaType(media) === FORM ? written(this.pairsOf(owner, value)) : plainText(value);
    if (!Array.isArray(value) || value.some((v) => typeof v === "object")) return plainText(value);
    // As JSON if commas would say something else
    const texts = value.map(plainText);
    const joined = texts.join(",");
    return texts.some((t) => t.includes(",")) || joined.startsWith("[") || (joined === "" && texts.length > 0) ? JSON.stringify(value) : joined;
  }

  private bodies(): MockBody[] {
    const { body } = this.check;
    const media = body?.media ?? [];
    const taken = new Set(media.map((m) => mediaType(m.type)));
    return media.flatMap(({ type, place }) => {
      const range = mediaType(type) ?? "";
      const sent = !range.includes("*") ? type : /^(?:\*|application)/.test(range) ? "application/json" : range.startsWith("text/") ? "text/plain" : range.startsWith("image/") ? "image/png" : `${range.split("/", 1)[0]}/octet-stream`;
      const t = mediaType(sent) ?? "";
      // A type of its own comes before a range
      if (range.includes("*") && taken.has(t)) return [];
      taken.add(t);
      const value = this.value(place, step(place, "schema"));
      if (isJson(t)) return [{ type: sent, value: JSON.stringify(value === undefined ? {} : value, null, 2) }];
      if (t === FORM && isObj(value)) return [{ type: sent, value: written(this.pairsOf(place, value)) }];
      return [{ type: sent, value: (typeof value === "string" || (t === "text/plain" && value !== undefined) ? plainText(value) : "") || SOME_FILE }];
    });
  }

  /** The fields of a form, as `encoding` says. */
  private pairsOf(media: Place, value: unknown): Written[] {
    const encoding = this.places.at(media, "encoding");
    return !isObj(value) ? [] : Object.entries(value).flatMap(([name, v]) => {
      const how = this.places.at(encoding, name);
      const style = text(how, "style");
      const explode = isObj(how?.value) ? how.value["explode"] : undefined;
      if (style === undefined && explode === undefined) return (Array.isArray(v) ? v : [v]).map((x): Written => [name, [plainText(x)]]);
      return styled(name, v, style ?? "form", typeof explode === "boolean" ? explode : (style ?? "form") === "form", ",");
    });
  }

  /** The request that has these values. Those that are empty aren't sent. */
  request(fields: readonly Pick<MockField, "in" | "name" | "value">[], body: MockBody | undefined, withPath = true): MockRequest {
    const inPath = new Map<string, string>();
    const query: string[] = [];
    const cookies: string[] = [];
    const form: string[] = [];
    const headers: Record<string, string> = {};
    for (const { in: where, name, value } of fields) {
      if (where === "path") inPath.set(name, value === "" ? "" : this.inPath(name, value));
      if (value === "") continue;
      const p = this.parameters.get(keyOf({ in: where, name }));
      if (where === "header") headers[name.toLowerCase()] = p === undefined ? value : this.simple(p, value, (t) => t);
      else if (where === "querystring") query.push(value);
      else if (where === "query" || where === "cookie" || where === "formData") {
        const list = where === "query" ? query : where === "cookie" ? cookies : form;
        for (const pair of p === undefined ? [[name, [value]] satisfies Written] : this.pairs(p, value)) list.push(written([pair]));
      }
    }
    if (cookies.length > 0) headers["cookie"] = cookies.join("; ");
    const sent = form.length > 0 ? { type: FORM, value: form.join("&") } : body;
    if (sent !== undefined && sent.value !== "") headers["content-type"] = sent.type;
    const missing = fields.find((f) => {
      const p = f.in === "path" ? this.parameters.get(keyOf(f)) : undefined;
      return f.in === "path" && isNothing(p === undefined ? f.value : this.typed(p, f.value));
    })?.name;
    const path = !withPath ? "" : this.route.replace(IN_PATH, (part, name: string) => inPath.get(name) ?? part);
    const parts = form.length > 0 ? this.oldParts(fields) : body && this.parts(body);
    return { path, query: query.join("&"), headers, body: sent?.value ?? "", ...(parts !== undefined ? { parts } : {}), ...(missing !== undefined ? { missing } : {}) };
  }

  /** In Swagger 2.0, the fields of the form are parameters. */
  private oldParts(fields: readonly Pick<MockField, "in" | "name" | "value">[]): MockPart[] | undefined {
    const types = (strings(this.operation, "consumes") ?? strings(this.places.root, "consumes") ?? []).map(mediaType);
    const isFile = (name: string) => isBinary(this.parameters.get(keyOf({ in: "formData", name }))?.place);
    const sent = fields.filter((f) => f.in === "formData" && f.value !== "");
    if (!sent.some((f) => isFile(f.name)) && (types.includes(FORM) || !types.includes("multipart/form-data"))) return undefined;
    return sent.map(({ name, value }) => (isFile(name) ? { name } : { name, value }));
  }

  private parts(body: MockBody): MockPart[] | undefined {
    const media = this.check.body?.media.find((m) => m.type === body.type)?.place;
    const schema = this.places.at(media, "schema");
    if (!/^multipart\//i.test(body.type)) return body.value === SOME_FILE || isBinary(schema) || /^(?:image|audio|video)\/|^application\/(?:octet-stream|pdf|zip)\b/i.test(body.type) ? [{ name: "" }] : undefined;
    const value = media && this.value(media, step(media, "schema"));
    if (!isObj(value)) return [];
    return Object.entries(value).flatMap(([name, v]): MockPart[] => {
      const property = this.places.at(schema, "properties", name);
      if (isBinary(property) || isBinary(this.places.at(property, "items"))) return [{ name }];
      return (Array.isArray(v) ? v : [v]).map((x) => ({ name, value: plainText(x) }));
    });
  }

  private inPath(name: string, value: string): string {
    const p = this.parameters.get(keyOf({ in: "path", name }));
    if (p === undefined) return encodeURIComponent(value);
    const style = text(p.place, "style");
    if (style !== "label" && style !== "matrix") return this.simple(p, value, encodeURIComponent);
    const v = this.typed(p, value);
    const explode = flag(p.place, "explode");
    const parts = (Array.isArray(v) ? v : [v]).map((x) => encodeURIComponent(plainText(x)));
    if (style === "label") return `.${explode ? parts.map((x) => x.replaceAll(".", "%2E")).join(".") : parts.join(",")}`;
    return explode ? parts.map((x) => `;${name}=${x}`).join("") : `;${name}=${parts.join(",")}`;
  }

  /** As it is in a path or header. */
  private simple(p: Parameter, value: string, encode: (text: string) => string): string {
    const v = this.typed(p, value);
    if (Array.isArray(v)) return v.map((x) => encode(plainText(x))).join(this.family === "2.0" && this.oldSeparator(p) !== "," ? encode(this.oldSeparator(p)) : ",");
    if (isObj(v)) return Object.entries(v).map(([k, x]) => `${encode(k)}${flag(p.place, "explode") ? "=" : ","}${encode(plainText(x))}`).join(",");
    return encode(value);
  }

  private pairs(p: Parameter, value: string): Written[] {
    const v = this.typed(p, value);
    if (typeof v !== "object") return [[p.name, [value]]];
    if (this.family === "2.0") return styled(p.name, v, "form", text(p.place, "collectionFormat") === "multi", this.oldSeparator(p));
    const style = text(p.place, "style") ?? "form";
    const explode = isObj(p.place.value) ? p.place.value["explode"] : undefined;
    return styled(p.name, v, style, typeof explode === "boolean" ? explode : style === "form" || style === "cookie", style === "spaceDelimited" ? " " : style === "pipeDelimited" ? "|" : ",");
  }

  private oldSeparator(p: Parameter): string {
    return { ssv: " ", tsv: "\t", pipes: "|" }[text(p.place, "collectionFormat") ?? "csv"] ?? ",";
  }

  /** A list, or an object from JSON, if that is what the parameter has. */
  private typed(p: Parameter, value: string): unknown {
    const { schema, media } = this.schemaOf(p);
    if (schema === undefined || media !== undefined) return value;
    const { types } = this.places.schemas.shape(schema);
    if ((types.has("object") && value.startsWith("{")) || (types.has("array") && value.startsWith("["))) {
      try {
        return JSON.parse(value) as unknown;
      } catch {
        return value;
      }
    }
    return types.has("array") ? value.split(",") : value;
  }
}

const isBinary = (schema: Place | undefined) => text(schema, "format") === "binary" || text(schema, "contentMediaType") !== undefined;

/** Blank, or a list or an object in which all is written as blank. */
const isNothing = (value: unknown): boolean => (Array.isArray(value) ? value : isObj(value) ? Object.values(value) : [value]).every((v) => plainText(v).trim() === "");

function plainText(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** A name, and one or more values with what is between them. */
type Written = readonly [name: string, values: readonly string[], separator?: string];

/** The names in a path, such as `{id}`. */
const IN_PATH = /\{([^{}]*)\}/g;

const keyOf = (f: { readonly in: string; readonly name: string }) => `${f.in} ${f.in === "header" ? f.name.toLowerCase() : f.name}`;

function styled(name: string, value: unknown, style: string, explode: boolean, separator: string): Written[] {
  if (style === "deepObject") return deep(name, value);
  if (Array.isArray(value)) return explode ? value.map((v) => [name, [plainText(v)]]) : [[name, value.map(plainText), separator]];
  if (!isObj(value)) return [[name, [plainText(value)]]];
  const entries = Object.entries(value).map(([k, v]) => [k, plainText(v)] as const);
  return explode ? entries.map(([k, v]) => [k, [v]]) : [[name, entries.flat(), separator]];
}

/** `a[b][0]=c`: how most APIs write deeper values, although OpenAPI doesn't say. */
function deep(name: string, value: unknown): Written[] {
  if (typeof value !== "object" || value === null) return [[name, [plainText(value)]]];
  return Object.entries(value).flatMap(([k, v]) => deep(`${name}[${k}]`, v));
}

/** A comma between values stays as it is, and one in a value doesn't. */
function written(pairs: readonly Written[]): string {
  return pairs.map(([name, values, separator = ","]) => `${encodeURIComponent(name)}=${values.map(encodeURIComponent).join(separator === "," ? "," : encodeURIComponent(separator))}`).join("&");
}
