/** What a recorded request and its answer break. It reads them as the mock does, so that both mean the same by "valid". */
import { parseJson, placeAt, type ApiGraph, type ApiTraffic, type Compared, type Deviation, type Exchange, type MockIssue, type MockRequest, type SchemaError, type TrafficOperation } from "@apiward/engine";
import { isJson } from "../rules/util.ts";
import type { Family } from "../types.ts";
import { basesOf, bestOf, pathsIn } from "./index.ts";
import { flag, Places, serverUrl, step, text, type Place } from "./place.ts";
import { scalar } from "./read.ts";
import { covers, mediaType, RequestCheck, strings } from "./request.ts";
import { match, template } from "./route.ts";

/** Headers that HTTP, browsers and gateways use for every API. Those that say something about the API's own data aren't here, such as Link or Retry-After. */
const USUAL =
  /^(?:accept-ranges|age|allow|alt-svc|cache-control|connection|content-.*|cross-origin-.*|access-control-.*|date|etag|expect-ct|expires|keep-alive|last-modified|nel|origin-agent-cluster|permissions-policy|pragma|proxy-.*|referrer-policy|report-to|reporting-endpoints|sec-.*|server|server-timing|set-cookie|strict-transport-security|te|timing-allow-origin|trailer|transfer-encoding|upgrade|vary|via|www-authenticate|x-cache(?:-.*)?|x-content-type-options|x-dns-prefetch-control|x-download-options|x-envoy-.*|x-frame-options|x-permitted-cross-domain-policies|x-powered-by|x-xss-protection|x-amz-.*|x-amzn-.*|cf-.*)$/;

export function trafficOpenApi(graph: ApiGraph, family: Family): ApiTraffic {
  const places = new Places(graph, family);
  const paths = pathsIn(places, family).flatMap(({ path, item, operations }) => (operations.length === 0 ? [] : [template(path, new Map(operations.map(([method, place]) => [method, new Operation(method, path, places, family, item, place)])))]));
  const servers = family === "2.0" ? [text(places.root, "host") ?? ""].flatMap((h) => (h === "" ? [] : (strings(places.root, "schemes") ?? ["https"]).map((s) => `${s}://${h}`))) : places.list(places.root, "servers").map((s) => serverUrl(places, s));
  return {
    operations: paths.flatMap((p) => [...p.target.values()]),
    bases: basesOf(places, family),
    origins: [...new Set(servers.flatMap((s) => originOf(s) ?? []))],
    paths: { uri: places.root.uri, pointer: ["paths"] },
    compare(exchange, path) {
      const found = match(paths, path);
      for (const method of exchange.method === "HEAD" ? ["HEAD", "GET"] : [exchange.method]) {
        const hit = found.find((f) => f.target.has(method));
        const operation = hit?.target.get(method);
        if (hit === undefined || operation === undefined) continue;
        const request: MockRequest = { path, query: exchange.query, headers: exchange.headers, body: exchange.body ?? "" };
        const clean = (p: string) => p.split(/[?#]/, 1)[0];
        const same = found.flatMap((f) => { const o = f.target.get(method); return o !== undefined && clean(o.path) === clean(operation.path) ? [o] : []; });
        return (same.length === 1 ? operation : bestOf(same, request, hit.values, places.schemas)).compare(exchange, request, hit.values);
      }
      const [first] = found.flatMap((f) => [...f.target.values()]);
      return first === undefined ? {} : { path: first.path };
    },
  };
}

/** In small letters, without the usual port. */
export function originOf(url: string): string | undefined {
  const [, scheme = "", host = ""] = /^(https?):\/\/([^/?#@\s]+)/i.exec(url) ?? [];
  if (host === "") return undefined;
  const usual = scheme.toLowerCase() === "https" ? ":443" : ":80";
  const name = host.toLowerCase();
  return `${scheme.toLowerCase()}://${name.endsWith(usual) ? name.slice(0, -usual.length) : name}`;
}

class Operation implements TrafficOperation {
  readonly label: string;
  readonly path: string;
  readonly place: Place;
  readonly answers: TrafficOperation["answers"];
  private readonly places: Places;
  private readonly family: Family;
  private readonly item: Place;
  private readonly all: ReadonlyMap<string, Place>;
  private made: RequestCheck | undefined;

  constructor(method: string, path: string, places: Places, family: Family, item: Place, place: Place) {
    this.label = `${method} ${path}`;
    this.path = path;
    this.places = places;
    this.family = family;
    this.item = item;
    this.place = place;
    this.all = new Map(places.entries(place, "responses").map(([k, v]) => [/^default$/i.test(k) ? "default" : k.toUpperCase(), v]));
    // Where the operation names them, and not where shared ones are
    const own = step(place, "responses") ?? place;
    this.answers = [...this.all.keys()].filter((k) => /^(?:[1-5](?:\d\d|XX)|default)$/.test(k)).map((name) => ({ name, place: { uri: own.uri, pointer: [...own.pointer, name] } }));
  }

  get check(): RequestCheck {
    return (this.made ??= new RequestCheck(this.places, this.family, this.item, this.place));
  }

  compare(exchange: Exchange, request: MockRequest, path: ReadonlyMap<string, string>): Compared {
    const deviations: Deviation[] = [];
    const unchecked: string[] = [];
    const { status } = exchange;
    const wrong = this.places.schemas.together(() => this.wrongIn(exchange, request, path));
    if (status >= 200 && status < 300) for (const i of wrong) deviations.push({ rule: "wrong-request-refused", place: this.place, message: `${this.label} accepts a wrong request: ${steady(i.message)}`, detail: `; it answered ${status}` });
    const name = [String(status), `${Math.floor(status / 100)}XX`, "default"].find((k) => this.all.has(k));
    if (name === undefined) {
      const has = [...this.all.keys()].slice(0, 20).join(", ");
      // 304 is an answer to what the client asked of HTTP, and not of this API
      if (status !== 304) deviations.push({ rule: "status-documented", place: step(this.place, "responses") ?? this.place, message: `${this.label} answered ${status}, which the contract doesn't have`, detail: has === "" ? "" : `; it has ${has}` });
    } else this.places.schemas.together(() => this.answer(exchange, this.all.get(name) as Place, deviations, unchecked));
    return { operation: this, ...(name !== undefined ? { answer: name } : {}), refused: wrong.length > 0 && status >= 400 && status < 500, deviations, unchecked };
  }

  private wrongIn(exchange: Exchange, request: MockRequest, path: ReadonlyMap<string, string>): readonly MockIssue[] {
    const { issues } = exchange.body === undefined ? this.check.inParameters(request, path) : this.check.all(request, path);
    // Browsers leave cookies out when they export what they recorded
    return issues.filter((i) => !(i.in === "cookie" && request.headers["cookie"] === undefined) && !(i.in === "formData" && exchange.body === undefined));
  }

  private answer(exchange: Exchange, response: Place, out: Deviation[], unchecked: string[]): void {
    const { status, answerHeaders: headers, answerBody: body } = exchange;
    const what = `The ${status} of ${this.label}`;
    this.headers(headers, response, what, out);
    if (exchange.method === "HEAD" || status === 204 || status === 304) return;
    const media = this.media(response);
    if (body === undefined) return void unchecked.push("bodies that the recording leaves out");
    const type = mediaType(headers["content-type"]);
    if (media.length === 0) {
      if (body !== "" && status >= 200 && (status < 300 || status >= 400)) out.push({ rule: "media-type-documented", place: response, message: `${what} has a body${type === undefined ? "" : ` (${type})`}, and the contract has none` });
      return;
    }
    if (body === "") {
      if (media.some((m) => step(m.place, "schema") !== undefined && isJson(mediaType(m.type) ?? ""))) out.push({ rule: "body-valid", place: response, message: `${what} has no body, and the contract has one` });
      return;
    }
    const chosen = type === undefined ? (media.length === 1 ? media[0] : undefined) : (media.find((m) => mediaType(m.type) === type) ?? media.find((m) => covers(m.type, type)));
    if (chosen === undefined) {
      const has = media.map((m) => m.type).slice(0, 10).join(", ");
      return void out.push({ rule: "media-type-documented", place: response, message: type === undefined ? `${what} doesn't say its media type` : `${what} is ${type}, which the contract doesn't have`, detail: `; it has ${has}` });
    }
    const actual = type ?? mediaType(chosen.type) ?? "";
    const schema = step(chosen.place, "schema");
    const item = this.family === "3.2" ? step(chosen.place, "itemSchema") : undefined;
    const { schemas } = this.places;
    const read = (at: Place, sent: string): readonly SchemaError[] | string => {
      const { doc, diagnostics } = parseJson(sent, "answer:body");
      return doc === undefined || diagnostics.some((d) => (d.severity ?? "error") === "error") ? "is not valid JSON" : schemas.validateNode(at, doc.root, "output");
    };
    let results: (readonly SchemaError[] | string)[] = [];
    if (schema !== undefined && isJson(actual)) results = [read(schema, body)];
    else if (item !== undefined && /(?:jsonl|ndjson|json-lines)$/.test(actual)) results = body.split("\n").filter((l) => l.trim() !== "").map((l) => read(item, l));
    else if (schema !== undefined && actual === "text/plain") results = [scalar(schemas, schema, body).errors];
    else if (schema !== undefined || item !== undefined) unchecked.push(`bodies in ${actual}`);
    for (const errors of results) {
      if (typeof errors === "string") out.push({ rule: "body-valid", place: response, message: `${what} ${errors}` });
      else this.breaks(errors, what, response, out, unchecked);
    }
  }

  private breaks(errors: readonly SchemaError[], what: string, response: Place, out: Deviation[], unchecked: string[]): void {
    for (const e of errors) {
      if (e.unchecked === true) {
        unchecked.push("bodies whose schema takes too long to check");
        continue;
      }
      // Which item of a list it is differs each time
      const pointer = e.instancePointer.map((s) => (typeof s === "number" ? "*" : s)).join("/");
      out.push({ rule: "body-valid", place: placeAt(e.schemaPointer) ?? response, message: `${what} breaks its schema${pointer === "" ? "" : ` at /${pointer}`}: ${steady(e.message)}` });
    }
  }

  private headers(sent: Exchange["answerHeaders"], response: Place, what: string, out: Deviation[]): void {
    const described = new Map(this.places.entries(response, "headers").map(([name, place]) => [name.toLowerCase(), { name, place }]));
    for (const [key, { name, place }] of described) {
      if (key === "content-type") continue;
      const value = sent[key];
      if (value === undefined) {
        if (flag(place, "required")) out.push({ rule: "header-valid", place, message: `${what} has no header "${name}", and the contract requires it` });
      } else for (const message of this.check.wrongHeader(name, place, value)) out.push({ rule: "header-valid", place, message: `${what}: ${steady(message)}` });
    }
    for (const name of Object.keys(sent)) {
      if (described.has(name) || USUAL.test(name) || sent[name] === undefined) continue;
      out.push({ rule: "header-documented", place: { uri: this.places.root.uri, pointer: ["paths"] }, message: `Answers have the header "${name}", which the contract doesn't have there`, detail: `, such as the ${exchangeOf(what)}` });
    }
  }

  private media(response: Place): { readonly type: string; readonly place: Place }[] {
    if (this.family !== "2.0") return this.places.entries(response, "content").map(([type, place]) => ({ type, place }));
    if (step(response, "schema") === undefined) return [];
    return (strings(this.place, "produces") ?? strings(this.places.root, "produces") ?? ["application/json"]).map((type) => ({ type, place: response }));
  }
}

const exchangeOf = (what: string) => what.replace(/^The /, "");

/** Without what differs from one request to the next. */
const steady = (message: string) =>
  message
    .replace(/ \((?:got|found) -?[\d.][^)]{0,40}\)/, "")
    .replace(/items at index \d+ and \d+/, "items")
    .replace(/item at index \d+/, "an item")
    .replace(/\/\d+(?=[/:])/g, "/*");
