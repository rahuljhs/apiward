import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, createServer as createTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-verify-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const env = { ...process.env, NO_COLOR: "1" };
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, "verify", ...args], { cwd: dir, encoding: "utf8", env });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const put = (name: string, content: unknown) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), name);

const json = (schema: object) => ({ "application/json": { schema } });
const API = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "1" },
  servers: [{ url: "https://api.example.com/v1" }],
  paths: {
    "/orders": {
      get: {
        parameters: [{ name: "limit", in: "query", required: true, schema: { type: "integer", maximum: 50 } }],
        responses: { 200: { description: "", headers: { "X-Total": { required: true, schema: { type: "integer" } } }, content: json({ type: "array", items: { $ref: "#/components/schemas/Order" } }) }, 404: { description: "" }, default: { description: "" } },
      },
      post: { requestBody: { required: true, content: json({ $ref: "#/components/schemas/New" }) }, responses: { 201: { description: "", content: json({ $ref: "#/components/schemas/Order" }) }, "4XX": { description: "" } } },
    },
    "/orders/{id}": { delete: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { 204: { description: "" } } } },
  },
  components: {
    schemas: {
      New: { type: "object", required: ["count"], additionalProperties: false, properties: { count: { type: "integer", minimum: 1 } } },
      Order: { type: "object", required: ["id"], properties: { id: { type: "integer" }, status: { enum: ["OPEN", "DONE"] } } },
    },
  },
};
put("api.json", API);
type Line = { url: string; method?: string; headers?: object; body?: unknown; status?: number; answer?: unknown; answerHeaders?: object };
const lines = (...all: Line[]) => all.map((l) => JSON.stringify({ request: { method: l.method ?? "GET", url: l.url, headers: l.headers ?? {}, ...(l.body !== undefined ? { body: l.body } : {}) }, response: { status: l.status ?? 200, headers: l.answerHeaders ?? {}, ...(l.answer !== undefined ? { body: l.answer } : {}) } })).join("\n");
interface Found { ruleId: string; severity: string; message: string; suppressed?: { kind: string }; location: { pointer: string } }
/** Without what no request covered. */
const found = (recording: string, ...more: string[]) => {
  const r = run(put("t.jsonl", recording), "--format", "json", ...(more.length > 0 ? more : ["--spec", "api.json"]));
  assert.notEqual(r.status, 3, r.err);
  const all = JSON.parse(r.out) as { issues: Found[]; traffic: { summary: { requests: number; refused: number; operations: object; answers: object; unchecked: object } }[] };
  return { status: r.status, issues: all.issues.filter((i) => i.ruleId !== "traffic/not-covered"), open: all.issues.filter((i) => i.ruleId === "traffic/not-covered"), summary: all.traffic[0]!.summary, err: r.err };
};
const rules = (issues: Found[]) => issues.map((i) => i.ruleId.replace("traffic/", "")).sort();
const LIST: Line = { url: "/v1/orders?limit=5", answerHeaders: { "X-Total": "1" }, answer: [{ id: 1, status: "OPEN" }] };

describe("apiward verify: recorded traffic", () => {
  it("finds nothing where the API does what the contract says, and tells what wasn't covered", () => {
    const { status, issues, open, summary } = found(lines(LIST, { method: "DELETE", url: "/v1/orders/7", status: 204 }, { method: "POST", url: "/v1/orders", body: { count: 0 }, status: 422 }));
    assert.deepEqual([status, issues], [0, []]);
    assert.deepEqual(open.map((i) => [i.severity, i.message, i.location.pointer]), [["info", "No answer 404 from GET /orders", "/paths/~1orders/get/responses/404"], ["info", "No answer 201 from POST /orders", "/paths/~1orders/post/responses/201"]]);
    assert.deepEqual([summary.requests, summary.refused, summary.operations, summary.answers], [3, 1, { covered: 3, all: 3 }, { covered: 3, all: 5 }]);
  });
  it("finds a body that breaks its schema, at the schema, once, and without its values", () => {
    const wrong = { ...LIST, answer: [{ id: "x-secret" }, { id: "y-secret", status: "SECRET" }] };
    const { status, issues } = found(lines(wrong, LIST, wrong));
    assert.equal(status, 1);
    assert.deepEqual(issues.map((i) => [i.message, i.location.pointer]), [
      ["The 200 of GET /orders breaks its schema at /*/id: must be integer (got string) (4 times, first in line 1 of t.jsonl)", "/components/schemas/Order/properties/id/type"],
      ['The 200 of GET /orders breaks its schema at /*/status: must be one of: "OPEN", "DONE" (2 times, first in line 1 of t.jsonl)', "/components/schemas/Order/properties/status/enum"],
    ]);
    assert.doesNotMatch(JSON.stringify(issues), /secret/i);
    assert.deepEqual(rules(found(lines({ ...LIST, answer: "[{" , answerHeaders: { "X-Total": "1", "content-type": "application/json" } })).issues), ["body-valid"]);
    assert.match(found(lines({ ...LIST, answer: undefined })).issues[0]!.message, /has no body, and the contract has one/);
  });
  it("finds statuses, media types and headers that the contract doesn't have", () => {
    assert.deepEqual(rules(found(lines({ method: "DELETE", url: "/v1/orders/7", status: 500 })).issues), ["status-documented"]);
    assert.deepEqual(rules(found(lines({ ...LIST, answer: "<h1>", answerHeaders: { "x-total": "1", "content-type": "text/html" } })).issues), ["media-type-documented"]);
    assert.deepEqual(rules(found(lines({ method: "POST", url: "/v1/orders", body: { count: 0 }, status: 400, answer: { a: 1 } })).issues), ["media-type-documented"]);
    const { status, issues } = found(lines({ ...LIST, answerHeaders: { "X-Total": "1", "X-Cost": "3", Date: "now", Server: "x" } }));
    assert.deepEqual([status, issues.map((i) => [i.ruleId, i.severity])], [0, [["traffic/header-documented", "info"]]]);
    assert.deepEqual(rules(found(lines({ ...LIST, answerHeaders: {} })).issues), ["header-valid"]);
    assert.match(found(lines({ ...LIST, answerHeaders: { "x-total": "many" } })).issues[0]!.message, /^The 200 of GET \/orders: header "X-Total": must be integer/);
  });
  it("finds wrong requests that were accepted", () => {
    const made = { status: 201, answer: { id: 1 } };
    const { issues } = found(lines({ ...LIST, url: "/v1/orders" }, { method: "POST", url: "/v1/orders", body: { count: 1, cuont: 2 }, ...made }, { method: "POST", url: "/v1/orders", ...made }));
    assert.deepEqual(rules(issues), ["wrong-request-refused", "wrong-request-refused", "wrong-request-refused"]);
    assert.match(issues.map((i) => i.message).join("\n"), /GET \/orders accepts a wrong request: Query parameter "limit" is required; it answered 200[^]*property "cuont" is not allowed/);
  });
  it("finds operations that the contract doesn't have, unless the API says that it has none", () => {
    const { status, issues } = found(lines(LIST, { method: "PUT", url: "/v1/orders/7" }, { url: "/v1/users/4711/keys" }, { url: "/v1/nothing", status: 404 }, { method: "PATCH", url: "/v1/orders", status: 405 }));
    assert.equal(status, 0);
    assert.deepEqual(issues.map((i) => [i.severity, i.message]), [["warn", "The API has GET /users/{…}/{…}, and the contract doesn't; it answered 200 (line 3 of t.jsonl)"], ["warn", "The API has PUT /orders/{id}, and the contract doesn't; it answered 200 (line 2 of t.jsonl)"]]);
  });
  it("reads HAR files, and leaves out what isn't for the API", () => {
    const entry = (method: string, url: string, answer: object, more: object = {}) => ({ request: { method, url, headers: [{ name: ":path", value: "/" }], bodySize: 0, ...more }, response: { headers: [], content: { size: 0 }, ...answer } });
    const text = (body: unknown, mimeType = "application/json") => ({ headers: [{ name: "Content-Type", value: mimeType }, { name: "X-Total", value: "1" }], content: { size: 9, mimeType, text: Buffer.from(JSON.stringify(body)).toString("base64"), encoding: "base64" } });
    const har = (...entries: object[]) => put("t.har", `\ufeff${JSON.stringify({ log: { version: "1.2", entries } })}`);
    const site = "https://api.example.com";
    const file = har(
      entry("GET", `${site}/v1/orders?limit=1`, { status: 200, ...text([{ id: "1" }]) }),
      entry("GET", `${site}/v1/orders?limit=1`, { status: 200, headers: [{ name: "x-total", value: "1" }, { name: "content-type", value: "application/json" }], content: { size: 40, mimeType: "application/json" } }),
      entry("OPTIONS", `${site}/v1/orders`, { status: 204 }, { headers: [{ name: "Access-Control-Request-Method", value: "POST" }] }),
      entry("GET", `${site}/v1/app.js`, { status: 200, ...text("x", "text/javascript") }),
      entry("GET", "https://other.example/v1/orders", { status: 200, ...text([]) }),
      entry("GET", `${site}/v1/orders?limit=1`, { status: 0 }),
      entry("POST", `${site}/v1/orders`, { status: 201, ...text({ id: 1 }) }, { postData: { mimeType: "application/json", text: '{"count":0}' } }),
    );
    const { status, out, err } = run(file, "--spec", "api.json");
    assert.equal(status, 1);
    assert.match(out, /GET \/orders breaks its schema at \/\*\/id: must be integer \(got string\) \(entry 1 of t\.har\)/);
    assert.match(out, /POST \/orders accepts a wrong request: The body at \/count: must be >= 1/);
    assert.match(out, /\napi\.json: 3 requests for 2 of 3 operations, with 2 of 5 documented answers\n {2}⚠ not looked into: 1 body that the recording leaves out\n$/);
    assert.equal(err, "apiward: 3 requests aren't for this API, so nothing is said about them\napiward: 1 request has no answer in the recording\n");
  });
  it("finds the API at another address", () => {
    const local = lines({ ...LIST, url: "http://localhost:3000/orders?limit=5" });
    const none = run(put("t.jsonl", local), "--spec", "api.json");
    assert.deepEqual([none.status, /none of the 1 requests fits an operation; the contract has paths below \/v1\/\. If the API was called at another path, name it: --server http:\/\/localhost:3000/.test(none.err)], [3, true]);
    assert.deepEqual(found(local, "--spec", "api.json", "--server", "http://localhost:3000/").issues, []);
    assert.equal(run("t.jsonl", "--spec", "api.json", "--server", "http://localhost:3001").status, 3);
    assert.deepEqual(found(lines({ ...LIST, url: "http://localhost:3000/v1/orders?limit=5" })).issues, []);
  });
  it("accepts what is wrong now with a baseline, and takes severities, waivers and gates from the config", () => {
    const config = (more = "") => put(".apiward.yaml", `extends: []\napis: { shop: { entry: api.json }, old: { entry: api.json, status: retired }, g: { files: [g.graphql] } }\n${more}`);
    put("g.graphql", "type Query { a: Int }\n");
    config();
    const wrong = lines({ ...LIST, answer: [{ id: "1" }] });
    const project = ["--api", "shop"];
    assert.equal(found(wrong, ...project).status, 1);
    const wrote = run("t.jsonl", ...project, "--write-baseline");
    assert.deepEqual([wrote.status, wrote.out], [0, "✔ shop: 1 issue recorded in .apiward/baselines/shop.traffic.json\n"]);
    assert.doesNotMatch(readFileSync(join(dir, ".apiward/baselines/shop.traffic.json"), "utf8"), /not-covered/);
    const again = found(lines(LIST, { ...LIST, answer: [{ id: 1 }, { id: "9" }] }), ...project);
    assert.deepEqual([again.status, again.issues.map((i) => i.suppressed?.kind)], [0, ["baseline"]]);
    assert.equal(found(lines({ ...LIST, answer: [{ id: "1", status: "x" }] }), ...project).status, 1);
    rmSync(join(dir, ".apiward"), { recursive: true });
    config("rules: { traffic/body-valid: warn, traffic/not-covered: off }\n");
    const softer = found(wrong, ...project);
    assert.deepEqual([softer.status, softer.issues[0]?.severity, softer.open], [0, "warn", []]);
    config("gate: { mandatory: [traffic/status-documented] }\n");
    assert.equal(found(wrong, ...project).status, 0);
    config("gate: { mandatory: [traffic/*] }\n");
    assert.equal(found(wrong, ...project).status, 1);
    config();
    const all = run("t.jsonl");
    assert.deepEqual([all.status, /\ng: no request was for it\n/.test(all.out)], [1, true]);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("takes the API that names the host, and the servers of a path", () => {
    const small = (server: string, type: string, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, servers: [{ url: server }], paths: { "/health": { get: { responses: { 200: { description: "", content: json({ type }) } } } }, ...more } });
    put("billing.json", small("https://billing.example.com/v1", "array"));
    put("shop.json", small("https://shop.example.com/v1", "object", { "/upload": { servers: [{ url: "https://files.example.com/up" }], post: { responses: { 200: { description: "", content: json({ type: "object" }) } } } } }));
    put("t.jsonl", lines({ url: "https://shop.example.com/v1/health", answer: {} }, { method: "POST", url: "https://files.example.com/up/upload", answer: [] }));
    const r = run("t.jsonl", "--spec", "billing.json", "--spec", "shop.json", "--format", "json");
    const { issues, traffic } = JSON.parse(r.out);
    assert.deepEqual(issues.filter((i: Found) => i.severity === "error").map((i: Found) => i.message), ["The 200 of POST /upload breaks its schema: must be object (got array) (line 2 of t.jsonl)"]);
    assert.deepEqual(traffic.map((t: { summary: { requests: number } }) => t.summary.requests), [0, 2]);
  });
  it("knows a problem again when names in the answer are IDs", () => {
    const map = { type: "object", additionalProperties: { $ref: "#/components/schemas/T" } };
    put("map.json", { ...API, servers: [], paths: { "/m": { get: { responses: { 200: { description: "", content: json(map) } } }, put: { requestBody: { content: json(map) }, responses: { 204: { description: "" } } } } }, components: { schemas: { T: { type: "object", additionalProperties: false, properties: { total: { type: "integer" }, id: { readOnly: true } } } } } });
    const { issues } = found(lines({ url: "/m", answer: { 1001: { total: "5" }, x1: { total: "5", extra: 1 } } }, { method: "PUT", url: "/m", status: 204, body: { 7: { total: "x", id: 3 } } }), "--spec", "map.json");
    assert.deepEqual(issues.map((i) => i.message.replace(/ \([^()]*of t.jsonl\)$/, "")).sort(), ["PUT /m accepts a wrong request: The body at /*/total: must be integer (got string); it answered 204", 'The 200 of GET /m breaks its schema at /*/total: must be integer (got string)', 'The 200 of GET /m breaks its schema at /*: property "extra" is not allowed'].sort());
  });
  it("takes the media type with the same parameters", () => {
    const versions = { "application/json;v=1": { schema: { type: "array" } }, "application/json; v=2": { schema: { type: "object" } } };
    put("media.json", { ...API, servers: [], paths: { "/m": { get: { responses: { 200: { description: "", content: versions } } } } } });
    const of = (type: string, answer: unknown) => found(lines({ url: "/m", answerHeaders: { "content-type": type }, answer }), "--spec", "media.json").issues.length;
    assert.deepEqual([of("application/json;v=2", {}), of("application/json;v=2; charset=utf-8", []), of("application/json", {}), of("application/json", "1")], [0, 1, 0, 1]);
  });
  it("says what wasn't looked into", () => {
    const upload = { requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object" } } } }, responses: { 200: { description: "", content: json({ properties: { a: { pattern: "(?i)^a" }, b: { $ref: "#/none" } } }) } } };
    put("open.json", { ...API, servers: [], paths: { "/u": { post: upload, get: { responses: upload.responses } } } });
    const post = (more: object) => JSON.stringify({ request: { method: "POST", url: "/u", headers: { "content-type": "multipart/form-data" }, ...more }, response: { status: 200, body: { b: 1 } } });
    const { summary, issues, open, err } = found([post({ body: "--x" }), post({ body: null }), JSON.stringify({ request: { method: "HEAD", url: "/u" }, response: { status: 200, headers: {} } })].join("\n"), "--spec", "open.json");
    assert.deepEqual([issues, summary.unchecked], [[], { "bodies whose schema has a reference that leads nowhere": 2, "request bodies in multipart/form-data": 1, "request bodies that the recording leaves out": 1 }]);
    assert.match(err, /open\.json: pattern "\(\?i\)\^a" isn't a valid regular expression .*, so it isn't checked/);
    // A HEAD says nothing about the body of the GET
    assert.deepEqual(open.map((i) => i.message), ["No answer 200 from GET /u"]);
    const har = (bodySize?: number) => found(JSON.stringify({ log: { entries: [{ request: { method: "POST", url: "/u", headers: [], ...(bodySize !== undefined ? { bodySize } : {}) }, response: { status: 200, headers: [], content: { size: -1 } } }] } }), "--spec", "open.json").issues.length;
    assert.deepEqual([har(-1), har(), har(0)], [0, 0, 1]);
  });
  it("doesn't take a gate with a typo, and never needs all answers", () => {
    const config = (text: string) => put("gate.yaml", `extends: []\napis: { shop: { entry: api.json } }\n${text}`);
    put("t.jsonl", lines(LIST));
    config("gate: { mandatory: [traffic/*] }\n");
    assert.equal(run("t.jsonl", "--config", "gate.yaml").status, 0);
    config("gate: { mandatory: [traffic/*, traffic/not-covered] }\n");
    assert.equal(run("t.jsonl", "--config", "gate.yaml").status, 1);
    config("gate: { mandatory: [trafic/*] }\n");
    const typo = run("t.jsonl", "--config", "gate.yaml");
    assert.deepEqual([typo.status, /there is no rule "trafic\/\*"/.test(typo.err)], [3, true]);
    config("rules: { traffic/body-vald: off }\n");
    assert.match(run("t.jsonl", "--config", "gate.yaml").err, /there is no rule "traffic\/body-vald", so this does nothing; did you mean traffic\/body-valid/);
    config("");
    mkdirSync(join(dir, ".apiward/baselines"), { recursive: true });
    put(".apiward/baselines/shop.traffic.json", "<<<<<<<");
    assert.equal(run("t.jsonl", "--config", "gate.yaml").status, 3);
    writeFileSync(join(dir, ".apiward/baselines/shop.traffic.json"), Buffer.from([0xff, 0xfe]));
    const unread = run("t.jsonl", "--config", "gate.yaml");
    assert.equal(unread.status, 3);
    assert.match(unread.err, /\.apiward\/baselines\/shop\.traffic\.json could not be read \(file is not valid UTF-8\)/);
    assert.equal(run("t.jsonl", "--config", "gate.yaml", "--write-baseline").status, 0);
    assert.equal(run("t.jsonl", "--config", "gate.yaml").status, 0);
    rmSync(join(dir, ".apiward"), { recursive: true });
  });
  it("hides parts of an unknown path that can be about a person", () => {
    const { issues } = found(lines(LIST, { url: "/v1/users/alice@example.com/keys" }));
    assert.match(issues[0]!.message, /^The API has GET \/users\/\{…\}\/\{…\},/);
  });
  it("reads an API at the host of another one, and paths with servers of their own at that of the rest", () => {
    const api = (server: string, path: string, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, servers: [{ url: server }], paths: { [path]: { ...more, get: { responses: { 200: { description: "", content: json({ type: "object" }) } } } } } });
    put("one.json", api("http://localhost:3000/one", "/a"));
    put("two.json", api("https://prod.example.com/two", "/b"));
    const other = api("http://localhost:3000/three", "/c") as { paths: object };
    put("three.json", { ...other, paths: { ...other.paths, ...api("", "/d", { servers: [{ url: "https://files.example.com/three" }] }).paths } });
    put("t.jsonl", lines(...["one/a", "two/b", "three/c", "three/d"].map((p) => ({ url: `http://localhost:3000/${p}`, answer: p === "one/a" ? {} : [] }))));
    const { issues } = JSON.parse(run("t.jsonl", ...["one", "two", "three"].flatMap((n) => ["--spec", `${n}.json`]), "--format", "json").out);
    assert.deepEqual(issues.map((i: Found) => [i.ruleId, i.message.slice(0, 17)]).sort(), [["traffic/body-valid", "The 200 of GET /b"], ["traffic/body-valid", "The 200 of GET /c"], ["traffic/body-valid", "The 200 of GET /d"]]);
  });
  it("fails an API without any request where everything has to be covered", () => {
    put("two.yaml", "extends: []\napis: { a: { entry: api.json }, b: { entry: map.json } }\ngate: { mandatory: [traffic/not-covered] }\n");
    put("t.jsonl", lines({ url: "/m", answer: {} }));
    const { issues } = JSON.parse(run("t.jsonl", "--config", "two.yaml", "--format", "json").out);
    assert.equal(issues.some((i: Found & { api: string }) => i.api === "a"), true);
    assert.match(spawnSync(process.execPath, [MAIN, "check", "--config", "two.yaml"], { cwd: dir, encoding: "utf8", env }).stderr, /traffic\/not-covered in the gate is for apiward verify, so nothing is said about it here/);
  });
  it("takes no proof from what a gateway, HTTP itself or a browser's export does", () => {
    for (const status of [401, 403, 404, 429, 500, 503]) assert.deepEqual(found(lines(LIST, { url: "/v1/nothing", status })).issues, [], String(status));
    const header = (required: boolean) => ({ required, schema: { type: "string" } });
    const operation = { parameters: [{ name: "constructor", in: "header", schema: { type: "string" } }, { name: "f", in: "query", style: "deepObject", schema: { type: "object", additionalProperties: { type: "integer" } } }], responses: { 200: { description: "", headers: { constructor: header(false), "Set-Cookie": header(true) } }, 201: { $ref: "#/none" }, default: { description: "", headers: { "X-A": header(true) } } } };
    const count = { responses: { 200: { description: "", content: { ...json({ type: "integer" }), "text/csv": {} } } } };
    put("odd.json", { ...API, servers: [], paths: { "/o": { get: operation }, "/count": { get: count } } });
    const { issues, summary } = found(lines({ url: "/o" }, { url: "/o", status: 201 }, { url: "/o", status: 304 }, { url: "/count", answer: 5 }), "--spec", "odd.json");
    assert.deepEqual([issues, summary.unchecked], [[], { "required Set-Cookie headers, which recordings can leave out": 1, "answers whose description is a reference that leads nowhere": 1 }]);
    assert.match(found(lines({ url: "/o?f[x17]=abc" }), "--spec", "odd.json").issues[0]!.message, /Query parameter "f" at \/\*: must be integer/);
  });
  it("doesn't guess the media types of Swagger 2.0", () => {
    const of = (more: object) => put("two.json", { swagger: "2.0", info: { title: "A", version: "1" }, ...more, paths: { "/r": { get: { responses: { 200: { description: "", schema: { type: "file" } } } } } } });
    const pdf = lines({ url: "/r", answerHeaders: { "content-type": "application/pdf" }, answer: "%PDF" });
    of({});
    assert.deepEqual(found(pdf, "--spec", "two.json").issues, []);
    of({ produces: ["application/json"] });
    assert.deepEqual(rules(found(pdf, "--spec", "two.json").issues), ["media-type-documented"]);
  });
  it("doesn't pass an API with mandatory rules that no request reached", () => {
    put("two.yaml", "extends: []\napis: { a: { entry: api.json }, b: { entry: map.json } }\ngate: { mandatory: [traffic/*] }\n");
    put("t.jsonl", lines({ url: "/m", answer: {} }));
    const r = run("t.jsonl", "--config", "two.yaml");
    assert.deepEqual([r.status, /a: no request was for it, so its mandatory rules/.test(r.out + r.err)], [3, true]);
  });
  it("reads JSON, ranges of media types and headers as programs do", () => {
    const range = (first: string, second: string) => ({ [first]: { schema: { type: first.startsWith("*") ? "string" : "object" } }, [second]: { schema: { type: second.startsWith("*") ? "string" : "object" } } });
    const order = { type: "object", properties: { id: { type: "integer", readOnly: true }, count: { type: "integer" } } };
    put("json.json", { ...API, servers: [], paths: {
      "/r": { get: { responses: { 200: { description: "", headers: { "X-Page": { content: json({ type: "object" }) } }, content: range("*/*", "application/*") } } } },
      "/o": { put: { requestBody: { content: json({ type: "array", items: order }) }, responses: { 200: { description: "" } } } },
    } });
    const page = { "content-type": "application/json", "X-Page": '{"next":"/orders?q=%22a%22"}' };
    const twice = JSON.stringify({ request: { method: "GET", url: "/r" }, response: { status: 200, headers: page, body: '{"id":1,"id":1}' } });
    assert.deepEqual(found(twice, "--spec", "json.json").issues, []);
    const sent = Array.from({ length: 30 }, (_, i) => (i === 29 ? { id: i, count: "x" } : { id: i }));
    assert.match(found(lines({ method: "PUT", url: "/o", body: sent }), "--spec", "json.json").issues[0]!.message, /accepts a wrong request: The body at \/\*\/count: must be integer/);
  });
  it("shows no codes that a terminal would follow", () => {
    put("t.jsonl", lines({ ...LIST, answerHeaders: { "content-type": "text/x\u001b[2J" } }, { method: "GET", url: "/v1/orders", answerHeaders: { "x-\u001b[2J": "1" } }));
    assert.doesNotMatch(run("t.jsonl", "--spec", "api.json").out, /\u001b\[2J/);
  });
  it("has SARIF and JUnit reports", () => {
    put("t.jsonl", lines({ ...LIST, answer: [{ id: "1" }] }));
    const sarif = run("t.jsonl", "--spec", "api.json", "--format", "sarif");
    assert.equal(JSON.parse(sarif.out).runs[0].results.some((r: { ruleId: string }) => r.ruleId === "traffic/body-valid"), true);
    assert.match(sarif.err, /api\.json: 1 request for 1 of 3 operations/);
    assert.match(run("t.jsonl", "--spec", "api.json", "--format", "junit").out, /<failure type="traffic\/body-valid"/);
  });
  it("counts the problems that it doesn't list", () => {
    const letters = (n: number) => [...String(n).padStart(4, "0")].map((d) => "abcdefghij"[Number(d)]).join("");
    put("t.jsonl", lines(LIST, ...Array.from({ length: 2005 }, (_, i) => ({ ...LIST, url: `/v1/${letters(i)}` }))));
    const { out, err } = run("t.jsonl", "--spec", "api.json");
    assert.match(out, /\n {2}⚠ 5 more problems aren't listed: too many are at the same place\n/, err);
  });
  it("says what can't be read, and never takes it for a pass", () => {
    const fails = (text: string, what: RegExp) => {
      const r = run(put("bad.jsonl", text), "--spec", "api.json");
      assert.deepEqual([r.status, what.test(r.err)], [3, true], r.err + r.out);
    };
    fails("", /bad\.jsonl is empty/);
    fails("{", /line 1 of bad\.jsonl can't be read: it isn't a JSON object/);
    fails(`${lines(LIST)}\n[]`, /line 2 of bad\.jsonl can't be read/);
    fails('{"request":{"method":"GET","url":"orders"},"response":{"status":200}}', /the "url" must start with/);
    fails('{"request":{"method":"GET","url":"/v1/orders"},"response":{"status":"x"}}', /needs a "status"/);
    fails('{"log":{"entries":[]}}', /there are no requests with an answer/);
    assert.equal(run("none.har", "--spec", "api.json").status, 3);
    assert.equal(run("t.jsonl", "--spec", "none.json").status, 3);
    assert.equal(run("--spec", "api.json").status, 3);
    assert.equal(run("t.jsonl").status, 3);
  });
  it("reads Swagger 2.0", () => {
    put("old.json", { swagger: "2.0", info: { title: "A", version: "1" }, host: "a.example", basePath: "/v2", produces: ["application/json"], paths: { "/a": { get: { responses: { 200: { description: "", headers: { "X-N": { type: "integer" } }, schema: { type: "object", properties: { n: { type: "integer" } } } } } } } } });
    assert.deepEqual(rules(found(lines({ url: "http://a.example/v2/a", answer: { n: "x" }, answerHeaders: { "x-n": "y" } }), "--spec", "old.json").issues), ["body-valid", "header-valid"]);
  });
});

describe("apiward verify --proxy", { skip: process.platform === "win32" ? "a signal ends the process at once there" : false }, () => {
  const start = async (server: Server) => (server.listen(0, "127.0.0.1"), await once(server, "listening"), `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const proxied = async (upstream: string, ...more: string[]) => {
    const child = spawn(process.execPath, [MAIN, "verify", "--proxy", upstream, "--port", "0", "--spec", "api.json", ...more], { cwd: dir, env });
    let [out, err] = ["", ""];
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const closed = once(child, "close");
    while (!/Ctrl-C/.test(err)) await Promise.race([once(child.stderr, "data"), closed.then(() => assert.fail(err))]);
    const address = / on (http:\S+)/.exec(err)![1] as string;
    return { address, log: () => err, stop: async () => (child.kill("SIGINT"), { status: (await closed)[0] as number, out, err }) };
  };
  it("forwards requests as they are, and reports what breaks the contract when it stops", async () => {
    const got: { method?: string; url?: string; host?: string; headers: string[]; body: string }[] = [];
    const api = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        got.push({ method: req.method!, url: req.url!, host: req.headers.host!, headers: req.rawHeaders, body });
        if (req.method === "POST") return void res.writeHead(201, { "Content-Type": "application/json", "X-Two": ["a", "b"] }).end('{"id":1}');
        if (req.method === "HEAD") return void res.writeHead(200, { "x-total": "1", "content-length": "5" }).end();
        const zipped = gzipSync('[{"id":"1"}]');
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "x-total": "1" });
        res.write(zipped.subarray(0, 5));
        setTimeout(() => res.end(zipped.subarray(5)), 20);
      });
    });
    const upstream = await start(api);
    const proxy = await proxied(upstream);
    try {
      const list = await fetch(`${proxy.address}/v1/orders?limit=5&key=hidden`, { headers: { Authorization: "Bearer hidden" } });
      assert.deepEqual([list.status, await list.json()], [200, [{ id: "1" }]]);
      const made = await fetch(`${proxy.address}/v1/orders`, { method: "POST", headers: { "content-type": "application/json", "X-Case": "Kept" }, body: '{"count": 0}' });
      assert.deepEqual([made.status, await made.text(), made.headers.get("x-two")], [201, '{"id":1}', "a, b"]);
      // A body whose length isn't known in advance
      const chunked = request(`${proxy.address}/v1/orders`, { method: "POST", headers: { "content-type": "application/json" } });
      chunked.write('{"count"');
      chunked.end(": 1}");
      const [answer] = (await once(chunked, "response")) as [import("node:http").IncomingMessage];
      answer.resume();
      await once(answer, "end");
      assert.equal((await fetch(`${proxy.address}/v1/orders?limit=5`, { method: "HEAD" })).status, 200);
      assert.deepEqual(got.map((g) => [g.method, g.url, g.host, g.body]), [["GET", "/v1/orders?limit=5&key=hidden", new URL(upstream).host, ""], ["POST", "/v1/orders", new URL(upstream).host, '{"count": 0}'], ["POST", "/v1/orders", new URL(upstream).host, '{"count": 1}'], ["HEAD", "/v1/orders?limit=5", new URL(upstream).host, ""]]);
      assert.ok(got[1]!.headers.includes("Kept"));
      const other = request(`${proxy.address}/v1/orders`, { headers: { host: "evil.example" } }).end();
      const [refused] = (await once(other, "response")) as [import("node:http").IncomingMessage];
      refused.resume();
      assert.equal(refused.statusCode, 403);
    } finally {
      const { status, out, err } = await proxy.stop();
      api.close();
      assert.equal(status, 1);
      assert.match(out, /GET \/orders breaks its schema at \/\*\/id: must be integer \(got string\) \(request 1\)/);
      assert.match(out, /POST \/orders accepts a wrong request/);
      assert.match(out, /api\.json: 4 requests for 2 of 3 operations/);
      assert.match(err, /GET \/v1\/orders 200 \d+ ms\n {2}The 200 of GET \/orders breaks/);
      assert.doesNotMatch(out + err, /hidden/);
    }
  });
  it("counts what was cut off, sends no chunks of its own, and doesn't pass if nothing fits", async () => {
    const got: string[][] = [];
    const api = createServer((req, res) => {
      got.push(req.rawHeaders.map((h) => h.toLowerCase()));
      if (req.url!.includes("cut")) return void (res.writeHead(200, { "content-length": "50" }), res.write("["), setTimeout(() => res.destroy(), 20));
      res.writeHead(404).end();
    });
    const proxy = await proxied(await start(api));
    const plain = connect(Number(new URL(proxy.address).port), "127.0.0.1");
    plain.write("POST /v1/other/cancel HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    plain.resume();
    await once(plain, "close");
    assert.ok(!got[0]!.includes("transfer-encoding") && got[0]!.includes("content-length"));
    await assert.rejects(fetch(`${proxy.address}/v1/orders?cut`).then((r) => r.text()));
    const { status, err } = await proxy.stop();
    api.close();
    assert.deepEqual([status, /the answer stopped in the middle/.test(err), /none of the 1 requests fits an operation/.test(err)], [3, true, true]);
  });
  it("goes on after an answer that isn't valid HTTP, and compares a stream that the client leaves", async () => {
    const api = createTcp((socket) => {
      socket.on("error", () => {});
      socket.once("data", (d) => {
        if (String(d).includes("odd")) socket.end("HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n");
        else socket.write("HTTP/1.1 299 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n");
      });
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const proxy = await proxied(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
    assert.equal((await fetch(`${proxy.address}/v1/orders?odd`)).status, 502);
    const stop = new AbortController();
    const stream = await fetch(`${proxy.address}/v1/orders/7`, { method: "DELETE", signal: stop.signal });
    await stream.body!.getReader().read();
    stop.abort();
    while (!/orders\/7/.test(proxy.log())) await new Promise((r) => setTimeout(r, 10));
    const { status, out, err } = await proxy.stop();
    api.close();
    assert.deepEqual([status, /DELETE \/orders\/\{id\} answered 299/.test(out), /isn't valid HTTP/.test(err), /1 request got no complete answer/.test(err)], [1, true, true, true]);
  });
  it("hands on an answer that comes before the whole request was read", async () => {
    const api = createTcp((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end("HTTP/1.1 413 Too Large\r\nContent-Length: 2\r\nConnection: close\r\n\r\nno"));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    const proxy = await proxied(`http://127.0.0.1:${(api.address() as AddressInfo).port}`);
    const plain = connect(Number(new URL(proxy.address).port), "127.0.0.1");
    let got = "";
    plain.on("error", () => {}).on("data", (d) => (got += d));
    plain.write("POST /v1/orders HTTP/1.1\r\nHost: localhost\r\nContent-Length: 50000000\r\n\r\n");
    const more = setInterval(() => plain.writable && plain.write("x".repeat(100_000)), 5);
    while (!/no$/.test(got)) await new Promise((r) => setTimeout(r, 10));
    clearInterval(more);
    plain.destroy();
    const { err } = await proxy.stop();
    api.close();
    assert.match(got, /^HTTP\/1\.1 413 /);
    assert.doesNotMatch(err, /can't be reached/);
  });
  it("reports what it found also if no request was for an operation of the contract", async () => {
    const api = createServer((_, res) => void res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    const proxy = await proxied(await start(api));
    try {
      await (await fetch(`${proxy.address}/v1/carts`)).text();
    } finally {
      const { status, out, err } = await proxy.stop();
      api.close();
      assert.deepEqual([status, /The API has GET \/carts, and the contract doesn't/.test(out), /none of the 1 requests fits an operation; the contract has paths below \/v1\//.test(out)], [3, true, true], out + err);
    }
  });
  it("says when the API can't be reached, or nothing was compared", async () => {
    const gone = createServer();
    const upstream = await start(gone);
    gone.close();
    const proxy = await proxied(upstream);
    assert.equal((await fetch(`${proxy.address}/v1/orders`)).status, 502);
    const { status, err } = await proxy.stop();
    assert.deepEqual([status, /can't be reached \(ECONNREFUSED\)[^]*there were no answers, so nothing was compared/.test(err)], [3, true]);
    assert.ok(!existsSync(join(dir, ".apiward")));
    for (const bad of ["localhost:3000", "ftp://a", "http://u:p@a"]) assert.equal(run("--proxy", bad, "--spec", "api.json").status, 3, bad);
    assert.equal(run("t.jsonl", "--port", "1", "--spec", "api.json").status, 3);
  });
});
