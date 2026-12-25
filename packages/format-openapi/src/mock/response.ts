/** Chooses what an operation answers: its examples, or data made from the schema. */
import { encodePointer, isUnchecked, type MockAnswer, type MockForm, type MockIssue, type MockRequest, type SchemaError } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { isObj, pointerText, step, text, type Place, type Places } from "./place.ts";
import { pairsOf, plain } from "./read.ts";
import { covers, mediaType, PREFERENCES, strings, type Media } from "./request.ts";

export interface Wanted {
  readonly code?: number;
  readonly example?: string;
  readonly dynamic: boolean;
  /** For other generated data than usual. */
  readonly seed?: number;
  readonly noAnswer?: boolean;
}

/** An answer that explains what is wrong. */
export function problem(status: number, title: string, detail: string, more: { readonly issues?: readonly MockIssue[]; readonly headers?: Readonly<Record<string, string>> } = {}): MockAnswer {
  const { issues, headers = {} } = more;
  return {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
    body: `${JSON.stringify({ title, status, detail, ...(issues !== undefined ? { issues } : {}) }, null, 2)}\n`,
    reason: detail,
    ...(issues !== undefined ? { issues } : {}),
  };
}

/** `Prefer: code=404, example=missing, dynamic=true` (RFC 7240), or `?__code=404` for clients that can't set headers. */
export function wantedBy(request: MockRequest): Wanted | MockAnswer {
  const given = new Map<string, string>();
  for (const part of (request.headers["prefer"] ?? "").split(/[,;]/)) {
    const at = part.indexOf("=");
    if (at === -1) given.set(part.trim().toLowerCase(), "true");
    else given.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim().replace(/^"|"$/g, ""));
  }
  for (const [name, value] of pairsOf(request.query)) if (PREFERENCES.includes(name)) given.set(name.slice(2), plain(value));
  const code = given.get("code");
  if (code !== undefined && !/^[2-5]\d\d$/.test(code)) return problem(400, "The mock can't do that", "the code to answer with must be a status from 200 to 599, such as code=404");
  const example = given.get("example");
  const seed = given.get("seed");
  if (seed !== undefined && !(/^\d{1,10}$/.test(seed) && Number(seed) <= 4294967295)) return problem(400, "The mock can't do that", "the seed must be a whole number up to 4294967295, such as seed=2");
  return { ...(seed !== undefined ? { seed: Number(seed) } : {}), ...(code !== undefined ? { code: Number(code) } : {}), ...(example !== undefined ? { example } : {}), dynamic: given.get("dynamic") === "true", ...(given.get("no-answer") === "true" ? { noAnswer: true } : {}) };
}

/** Node writes these itself, or they are about the connection. */
const OWN_HEADERS = /^(?:content-type|content-length|content-encoding|transfer-encoding|connection|keep-alive|upgrade|trailer|te|date|proxy-.*)$/i;

interface Example {
  readonly name?: string;
  readonly value?: unknown;
  /** The text as it is sent. */
  readonly written?: string;
  readonly place: Place;
}

/** `unwritable`: another media type may work. */
type Body = { readonly text: string; readonly source?: MockAnswer["source"]; readonly unchecked?: string } | { readonly failed: MockAnswer; readonly unwritable?: boolean };

export class Responses {
  private readonly places: Places;
  private readonly family: Family;
  private readonly seed: number;
  private readonly operation: Place;
  /** By status: "200", "4XX" or "default". */
  private readonly all: ReadonlyMap<string, Place>;

  constructor(places: Places, family: Family, operation: Place, seed: number) {
    this.places = places;
    this.family = family;
    this.operation = operation;
    this.seed = seed;
    this.all = new Map(places.entries(operation, "responses").map(([k, v]) => [k.toUpperCase() === "DEFAULT" ? "default" : k.toUpperCase(), v]));
  }

  has(status: number): boolean {
    return this.all.has(String(status));
  }

  /** What can be asked for. */
  choices(): MockForm["responses"] {
    const taken = new Set(this.all.keys());
    const free = (from: number) => {
      let code = from;
      while (taken.has(String(code)) && code < from + 99) code++;
      return code;
    };
    const good = [...taken].some((k) => k.startsWith("2"));
    // One that gets this response, and not that of a range
    const other = (good ? [500, 400, 300, 200] : [200, 500, 400, 300]).filter((c) => !taken.has(`${c / 100}XX`)).map(free)[0];
    return [...this.all].flatMap(([name, place]) => {
      const code = /^[2-5]\d\d$/.test(name) ? Number(name) : /^[2-5]XX$/.test(name) ? free(Number(`${name[0]}00`)) : name === "default" ? other : undefined;
      if (code === undefined) return [];
      const about = text(place, "description");
      const examples = this.family === "2.0" ? [] : [...new Set(this.media(place).flatMap((m) => this.examples(m.place).flatMap((e) => e.name ?? [])))];
      return [{ name, code, ...(about !== undefined ? { about } : {}), examples }];
    });
  }

  answer(request: MockRequest, wanted: Wanted): MockAnswer {
    const chosen = this.choose(wanted.code);
    if (chosen === undefined) {
      const has = [...this.all.keys()].slice(0, 20).join(", ");
      return wanted.code !== undefined ? problem(400, "The mock can't do that", `the operation has no response ${wanted.code}; it has ${has || "none"}`) : problem(500, "The mock can't answer", "the operation has no responses to answer with");
    }
    const { status, place } = chosen;
    const headers: Record<string, string> = {};
    const unchecked: string[] = [];
    const wrong = this.headers(place, wanted, headers, unchecked);
    if (wrong !== undefined) return wrong;
    const media = status === 204 || status === 304 ? [] : this.media(place);
    if (media.length === 0) return wanted.example === undefined ? { status, headers, body: "", ...(unchecked.length > 0 ? { unchecked } : {}) } : problem(400, "The mock can't do that", `response ${status} has no example "${clip(wanted.example)}"`);
    const accepted = acceptable(media, request.headers["accept"]);
    if (accepted.length === 0) return problem(406, "Not acceptable", `response ${status} can be ${media.map((m) => m.type).slice(0, 10).join(", ")}`);
    let failed: MockAnswer | undefined;
    for (const m of accepted) {
      const body = this.body(m, status, wanted);
      // What was asked for by name may be in another media type
      if ("text" in body) {
        if (body.unchecked !== undefined) unchecked.push(body.unchecked);
        return { status, headers: { ...headers, "content-type": concrete(m.type) }, body: body.text, ...(body.source !== undefined ? { source: body.source } : {}), ...(unchecked.length > 0 ? { unchecked } : {}) };
      }
      failed ??= body.failed;
      if (wanted.example === undefined && body.unwritable !== true) break;
    }
    return failed as MockAnswer;
  }

  private choose(code: number | undefined): { readonly status: number; readonly place: Place } | undefined {
    const get = (key: string, status: number) => {
      const place = this.all.get(key);
      return place === undefined ? undefined : { status, place };
    };
    if (code !== undefined) return get(String(code), code) ?? get(`${Math.floor(code / 100)}XX`, code) ?? get("default", code);
    const codes = [...this.all.keys()].filter((k) => /^[2-5]\d\d$/.test(k)).sort();
    const good = codes.find((k) => k.startsWith("2"));
    if (good !== undefined) return get(good, Number(good));
    const [next] = codes;
    return get("2XX", 200) ?? get("default", 200) ?? (next !== undefined ? get(next, Number(next)) : undefined) ?? ["3XX", "4XX", "5XX"].map((k) => get(k, Number(`${k[0]}00`))).find((r) => r !== undefined);
  }

  private media(response: Place): Media[] {
    if (this.family !== "2.0") return this.places.entries(response, "content").map(([type, place]) => ({ type, place }));
    const examples = this.places.entries(response, "examples").map(([type]) => type).filter((t) => t.includes("/"));
    if (step(response, "schema") === undefined && examples.length === 0) return [];
    const produces = strings(this.operation, "produces") ?? strings(this.places.root, "produces") ?? ["application/json"];
    return [...new Set([...examples, ...produces])].map((type) => ({ type, place: response }));
  }

  private headers(response: Place, wanted: Wanted, out: Record<string, string>, unchecked: string[]): MockAnswer | undefined {
    for (const [name, place] of this.places.entries(response, "headers")) {
      if (OWN_HEADERS.test(name) || !/^[\w!#$%&'*+.^`|~-]+$/.test(name)) continue;
      const media = this.places.entries(place, "content")[0]?.[1];
      const schema = this.family === "2.0" ? place : step(media ?? place, "schema");
      const given = wanted.dynamic ? undefined : this.examples(media ?? place)[0];
      const example = given?.value;
      if (example === undefined && schema === undefined) continue;
      const { value, errors } = example !== undefined ? { value: example, errors: schema === undefined ? [] : this.places.schemas.validateExample(schema, example, "output") } : this.generate(schema as Place, wanted);
      if (isUnchecked(errors)) unchecked.push(`Header "${name}" of the answer: ${errors[0]?.message ?? ""}`);
      else if (errors.length > 0) return this.mistake(`header "${name}"`, example !== undefined ? given?.place : undefined, errors, { in: "header", name });
      const written = media !== undefined ? JSON.stringify(value) : simple(value);
      if (written !== "") out[name.toLowerCase()] = written.replace(/[^\t\x20-\x7e]/g, "?");
    }
    return undefined;
  }

  private generate(schema: Place, wanted: Wanted) {
    return this.places.schemas.generate(schema, { seed: wanted.seed ?? this.seed, direction: "output", prefer: wanted.dynamic ? "generated" : "examples" });
  }

  private examples(owner: Place): Example[] {
    const single = step(owner, "example");
    return [
      ...(single !== undefined ? [{ value: single.value, place: single }] : []),
      ...this.places.entries(owner, "examples").flatMap(([name, place]): Example[] => {
        const written = step(place, "serializedValue")?.value;
        const value = step(place, "dataValue") ?? step(place, "value");
        return value !== undefined ? [{ name, value: value.value, place: value }] : typeof written === "string" ? [{ name, written, place }] : [];
      }),
    ];
  }

  private body({ type, place }: Media, status: number, wanted: Wanted): Body {
    const schema = step(place, "schema");
    const item = this.family === "3.2" ? step(place, "itemSchema") : undefined;
    const mine = this.family === "2.0" ? step(step(place, "examples") ?? place, type) : undefined;
    const examples: Example[] = this.family === "2.0" ? (mine !== undefined && mine.pointer.at(-2) === "examples" ? [{ value: mine.value, place: mine }] : []) : this.examples(place);
    let example = examples[0];
    if (wanted.example !== undefined) {
      example = examples.find((e) => e.name === wanted.example);
      const names = examples.flatMap((e) => (e.name !== undefined ? [e.name] : [])).slice(0, 20);
      if (example === undefined) return { failed: problem(400, "The mock can't do that", `response ${status} has no example "${clip(wanted.example)}"${names.length > 0 ? `; it has ${names.join(", ")}` : ""}`) };
    } else if (wanted.dynamic && (schema !== undefined || item !== undefined)) example = undefined;
    if (example?.written !== undefined) return { text: example.written, source: "example" };

    const { schemas } = this.places;
    let value: unknown;
    let errors: readonly SchemaError[] = [];
    let given = false;
    if (example !== undefined) {
      value = example.value;
      // Of what isn't JSON, an example can be the text as it is sent
      if (typeof value === "string" && !isJson(type)) return { text: value, source: "example" };
      if (schema !== undefined) errors = schemas.validateExample(schema, value, "output");
      else if (item !== undefined && Array.isArray(value)) errors = value.flatMap((v, i) => schemas.validateExample(item, v, "output").map((e) => ({ ...e, instancePointer: [i, ...e.instancePointer] })));
    } else if (schema !== undefined) ({ value, errors, given } = this.generate(schema, wanted));
    else if (item !== undefined) {
      const one = this.generate(item, wanted);
      [value, errors, given] = [[one.value], one.errors, one.given];
    } else return { text: "" };
    const unsure = errors.find((e) => e.unchecked === true);
    const wrong = errors.filter((e) => e.unchecked !== true);
    if (wrong.length > 0) return { failed: this.mistake(`response ${status}`, example?.place, wrong, { in: "response" }) };
    const written = write(type, value);
    return written !== undefined ? { text: written, source: example !== undefined ? "example" : given ? "schema-examples" : "generated", ...(unsure !== undefined ? { unchecked: `The answer: ${unsure.message}` } : {}) } : { unwritable: true, failed: problem(500, "The mock can't answer", `Apiward can't write ${type}; give the response an example that is the text itself`) };
  }

  private mistake(what: string, example: Place | undefined, errors: readonly SchemaError[], where: { readonly in: string; readonly name?: string }): MockAnswer {
    const given = example !== undefined;
    const issues = errors.slice(0, 20).map((e): MockIssue => {
      const ref = /^cannot resolve reference (.*)$/s.exec(e.message)?.[1];
      if (ref !== undefined) return { ruleId: "mock/response-valid", severity: "error", message: `"$ref": ${ref} leads nowhere`, ...where };
      const pointer = pointerText(e.instancePointer);
      return { ruleId: "mock/response-valid", severity: "error", message: `${given ? "The example" : "The generated value"}${pointer === "" ? "" : ` at ${pointer}`}: ${e.message}`, ...where, ...(pointer === "" ? {} : { pointer }) };
    });
    const lost = errors.find((e) => e.keyword === "$ref");
    const source = given ? "example" : "generated";
    if (lost !== undefined) return { ...problem(500, "The mock can't answer", `the schema of ${what} has a reference that leads nowhere`, { issues }), source, mistake: lost.schemaPointer };
    const place = example === undefined ? {} : { mistake: `${example.uri}#${encodePointer([...example.pointer, ...(errors[0]?.instancePointer ?? [])])}` };
    return { ...problem(500, "The mock can't answer", given ? `the example for ${what} doesn't match its schema; correct one of them, or ask for generated data with "Prefer: dynamic=true"` : `Apiward can't make data that matches the schema of ${what}; add an example`, { issues }), source, ...place };
  }
}

const clip = (s: string) => (s.length > 100 ? `${s.slice(0, 100)}…` : s);

/** Those that the client takes, what it likes best first, and then JSON first. */
function acceptable(media: readonly Media[], accept: string | undefined): Media[] {
  const ranges = (accept ?? "*/*").split(",").slice(0, 100).map((part) => {
    const [range = "", ...parameters] = part.split(";");
    const q = parameters.map((p) => p.trim()).find((p) => /^q=/i.test(p));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    return { range: range.trim(), weight: Number.isNaN(weight) ? 1 : weight };
  });
  return media
    .map((m, i) => {
      const type = mediaType(concrete(m.type)) ?? "";
      const exact = ranges.filter((r) => covers(r.range, type)).sort((a, b) => specific(b.range) - specific(a.range))[0];
      return { m, i, weight: exact?.weight ?? 0, json: isJson(type) ? 1 : 0 };
    })
    .filter((x) => x.weight > 0)
    .sort((a, b) => b.weight - a.weight || b.json - a.json || a.i - b.i)
    .map((x) => x.m);
}

const specific = (range: string) => (range.startsWith("*") ? 0 : range.endsWith("/*") ? 1 : 2);

/** A media type to send, also when the description has a range. */
function concrete(type: string): string {
  const clean = type.replace(/[^\x20-\x7e]/g, "").trim();
  return !clean.includes("*") ? clean : /^text\//i.test(clean) ? "text/plain" : /^(?:\*|application)/i.test(clean) ? "application/json" : "application/octet-stream";
}

function write(type: string, value: unknown): string | undefined {
  const t = mediaType(concrete(type)) ?? "";
  if (isJson(t)) return `${JSON.stringify(value, null, 2)}\n`;
  if (/(?:jsonl|ndjson|json-lines)$/.test(t) && Array.isArray(value)) return value.map((v) => `${JSON.stringify(v)}\n`).join("");
  if (/json-seq$/.test(t) && Array.isArray(value)) return value.map((v) => `\u001e${JSON.stringify(v)}\n`).join("");
  if (t === "text/event-stream" && Array.isArray(value)) return value.map(event).join("");
  if (typeof value === "string") return value;
  if (t === "application/x-www-form-urlencoded" && isObj(value)) return Object.entries(value).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(simple(v))}`).join("&");
  if (/(?:^|[/+-])yaml$/.test(t)) return `${JSON.stringify(value, null, 2)}\n`; // YAML has all of JSON
  if (t.startsWith("text/") && !/(?:xml|html)$/.test(t)) return simple(value);
  return undefined;
}

/** One event of a stream. */
function event(value: unknown): string {
  const fields = isObj(value) && "data" in value ? value : { data: value };
  const line = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  return `${["event", "id", "retry", "data"].flatMap((k) => (Object.hasOwn(fields, k) ? line(fields[k]).split(/\r\n|\r|\n/).map((l) => `${k}: ${l}\n`) : [])).join("")}\n`;
}

/** As in a header: `a,b` for a list and `k,v` for an object. */
function simple(value: unknown): string {
  if (Array.isArray(value)) return value.map(simple).join(",");
  if (isObj(value)) return Object.entries(value).map(([k, v]) => `${k},${simple(v)}`).join(",");
  return value === null || value === undefined ? "" : String(value);
}
