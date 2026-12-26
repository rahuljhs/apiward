import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { Change } from "@apiward/engine";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-diff-traffic-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const env = { ...process.env, NO_COLOR: "1" };
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, "diff", ...args], { cwd: dir, encoding: "utf8", env });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const put = (name: string, content: unknown) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), name);

type Json = Record<string, unknown>;
const json = (schema: object) => ({ "application/json": { schema } });
const answers = (schema: object, status = 200) => ({ [status]: { description: "", content: json(schema) } });
const object = (properties: Json, more: Json = {}) => ({ type: "object", properties, ...more });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const whole = { type: "integer" };
const api = (paths: Json, schemas: Json = {}, more: Json = {}) => ({ openapi: "3.1.0", info: { title: "Orders", version: "1" }, paths, components: { schemas }, ...more });

interface Line { readonly url: string; readonly method?: string; readonly headers?: object; readonly body?: unknown; readonly status?: number; readonly answer?: unknown; readonly answerHeaders?: object; readonly time?: string }
const lines = (...all: Line[]) => all.map((l) => JSON.stringify({ ...(l.time !== undefined ? { startedDateTime: l.time } : {}), request: { method: l.method ?? "GET", url: l.url, headers: l.headers ?? {}, ...(l.body !== undefined ? { body: l.body } : {}) }, response: { status: l.status ?? 200, headers: l.answerHeaders ?? {}, ...(l.answer !== undefined ? { body: l.answer } : {}) } })).join("\n");

/** What was seen of each change, by its kind and subject. */
function observed(before: object, now: object, recording: string, ...more: string[]) {
  const r = run(put("old.json", before), put("new.json", now), "--traffic", put("t.jsonl", recording), "--format", "json", ...more);
  assert.notEqual(r.status, 3, r.err);
  const [found] = (JSON.parse(r.out) as { apis: { result: { changes: Change[] }; traffic: object }[] }).apis;
  assert.ok(found !== undefined);
  return { ...Object.fromEntries(found.result.changes.map((c) => [`${c.kind} ${c.subject}`, c.observed])), traffic: found.traffic, out: r.out, err: r.err } as Record<string, unknown>;
}

const ORDERS = api({ "/orders": { get: { responses: answers({ type: "array", items: object({ id: whole, total: whole, note: text }, { required: ["id"] }) }) } }, "/old": { get: { responses: { 200: { description: "" } } } } });
const LESS = api({ "/orders": { get: { responses: answers({ type: "array", items: object({ id: whole }, { required: ["id"] }) }) } } });

describe("apiward diff --traffic", () => {
  it("counts the answers that have a removed property, each once, and says what wasn't seen", () => {
    const r = observed(ORDERS, LESS, lines({ url: "/orders", answer: [{ id: 1, total: 2 }, { id: 2, total: 3 }] }, { url: "/orders", answer: [{ id: 3 }] }, { url: "/orders", answer: [] }));
    assert.deepEqual(r["optional-property-removed GET /orders response 200 application/json []/total"], { status: "seen", in: "answers", count: 1, of: 2 });
    assert.deepEqual(r["optional-property-removed GET /orders response 200 application/json []/note"], { status: "not-seen", in: "answers", count: 0, of: 2 });
    assert.deepEqual(r["operation-removed GET /old"], { status: "unobserved", in: "requests", count: 0 });
    assert.deepEqual(r["traffic"], { requests: 3, operations: { covered: 1, all: 2 } });
  });

  it("doesn't change what is breaking, and shows it in each format", () => {
    const [old, now, t] = [put("old.json", ORDERS), put("new.json", LESS), put("t.jsonl", lines({ url: "/orders", answer: [{ id: 1, total: 2 }], time: "2026-12-01T23:30:00-02:00" }, { url: "/orders", answer: [], time: "2026-12-05T08:00:00Z" }))];
    const [plain, seen] = [run(old, now), run(old, now, "--traffic", t)];
    assert.equal(plain.status, 2);
    assert.equal(seen.status, 2);
    assert.doesNotMatch(plain.out, /recorded/i);
    assert.match(seen.out, /"\[\]\.total" of GET \/orders was removed.*\n +recorded: {2}seen in 1 of 1 answer\n/);
    assert.match(seen.out, /GET \/old was removed.*\n +recorded: {2}no traffic for it, so nothing is known\n/);
    assert.match(seen.out, /Recorded traffic: 2 requests for 1 of 2 operations, from 2026-12-02 to 2026-12-05\. Clients that weren't recorded can use what isn't seen here/);
    assert.equal(seen.out.split("\n").filter((l) => !/recorded/i.test(l)).join("\n"), plain.out);
    assert.match(run(old, now, "--traffic", t, "--format", "markdown").out, /GET \/old was removed — recorded: no traffic for it/);
    assert.match(run(old, now, "--traffic", t, "--format", "junit").out, /Recorded: no traffic for it/);
  });

  it("shows nothing that was sent", () => {
    const secret = ["tok", "en-", "4711"].join("");
    const recording = lines({ url: `/orders?key=${secret}`, headers: { authorization: secret, cookie: `a=${secret}` }, answer: [{ id: 1, note: secret, [secret]: secret }], answerHeaders: { "x-a": secret } }, { url: `/${secret}`, answer: secret });
    for (const format of ["text", "json", "markdown", "junit"]) {
      const r = run(put("old.json", ORDERS), put("new.json", LESS), "--traffic", put("t.jsonl", recording), "--format", format);
      assert.equal(r.status, 2, r.err);
      assert.ok(!`${r.out}${r.err}`.includes(secret), format);
    }
  });

  it("counts a shared schema in all operations that use it, by direction", () => {
    const paths = { "/a": { get: { responses: answers(ref("Order")) } }, "/b": { get: { responses: answers(ref("Order")) }, post: { requestBody: { content: json(ref("Order")) }, responses: { 204: { description: "" } } } }, "/c": { get: { responses: answers(ref("Order")) } }, "/html": { get: { responses: answers(object({ x: text })) } } };
    const order = (more: Json) => ({ Order: object({ id: whole, owner: ref("Owner"), ...more }), Owner: object("total" in more ? { name: text, age: whole } : {}) });
    const r = observed(api(paths, order({ total: whole, rare: text })), api(paths, order({})), lines({ url: "/a", answer: { total: 1, owner: { name: "x" } } }, { url: "/b", answer: { total: 1 } }, { url: "/b", answer: {} }, { url: "/b", method: "POST", body: { id: 1 }, status: 204 }, { url: "/html", answer: null }));
    assert.deepEqual(r["optional-property-removed response schema Order total"], { status: "seen", in: "answers", count: 2, of: 3, operations: { covered: 2, all: 3 } });
    assert.deepEqual(r["optional-property-removed request schema Order total"] ?? r["optional-property-removed POST /b request application/json total"], { status: "not-seen", in: "requests", count: 0, of: 1 });
    // An answer that isn't known counts only for the operations that have it
    assert.deepEqual(r["optional-property-removed response schema Order rare"], { status: "not-seen", in: "answers", count: 0, of: 3, operations: { covered: 2, all: 3 } });
    assert.deepEqual(r["optional-property-removed response schema Owner name"], { status: "seen", in: "answers", count: 1, of: 1 });
    assert.deepEqual(r["optional-property-removed response schema Owner age"], { status: "not-seen", in: "answers", count: 0, of: 1 });
  });

  it("says that a schema is unobserved if no operation with traffic can use it", () => {
    const paths = { "/a": { get: { responses: answers(ref("A")) } }, "/b": { get: { responses: answers(object({ list: { type: "array", items: ref("B") } })) } } };
    const r = observed(api(paths, { A: object({ x: ref("In") }), B: object({ in: ref("Deep") }), Deep: object({ y: text }), In: object({}) }), api(paths, { A: object({ x: ref("In") }), B: object({ in: ref("Deep") }), Deep: object({}), In: object({}) }), lines({ url: "/a", answer: {} }));
    assert.deepEqual(r["optional-property-removed response schema Deep y"], { status: "unobserved", in: "answers", count: 0 });
  });

  it("is unknown where the recording can't tell", () => {
    const paths = (more: Json) => ({ "/a": { get: { parameters: "x" in more ? [{ name: "sid", in: "cookie", schema: text }] : [], responses: answers(object(more)) } }, "/p": { post: { requestBody: { content: json(object(more)) }, responses: { 204: { description: "" } } } } });
    const r = observed(api(paths({ x: text })), api(paths({})), lines({ url: "/a", answer: null }, { url: "/a", answer: {} }, { url: "/p", method: "POST", body: null, status: 204 }));
    for (const [subject, reason] of [["optional-property-removed GET /a response 200 application/json x", "the recording leaves out bodies"], ["request-parameter-removed GET /a cookie sid", "recordings can leave out cookies"], ["optional-property-removed POST /p request application/json x", "the recording leaves out request bodies"]] as const)
      assert.deepEqual(r[subject], { status: "unknown", in: subject.includes("response") ? "answers" : "requests", count: 0, reason }, subject);
    // One that is there is enough
    const seen = observed(api(paths({ x: text })), api(paths({})), lines({ url: "/a", answer: null }, { url: "/a", answer: { x: "1" }, headers: { cookie: "sid=1" } }));
    assert.deepEqual(seen["optional-property-removed GET /a response 200 application/json x"], { status: "seen", in: "answers", count: 1, of: 1 });
    assert.deepEqual(seen["request-parameter-removed GET /a cookie sid"], { status: "seen", in: "requests", count: 1, of: 2 });
  });

  it("knows that a file has no properties", () => {
    const file = { type: "string", format: "binary" };
    const paths = { "/a": { get: { responses: { 200: { description: "", content: { "application/pdf": { schema: file } } }, ...answers(ref("A"), 201) } } } };
    const r = observed(api(paths, { A: object({ x: text }) }), api(paths, { A: object({}) }), lines({ url: "/a", answer: "%PDF", answerHeaders: { "content-type": "application/pdf" } }, { url: "/a", status: 201, answer: {} }));
    assert.equal((Object.entries(r).find(([k]) => k.endsWith(" x"))?.[1] as { status: string }).status, "not-seen");
  });

  it("is unknown for webhooks, security schemes, and parts of schemas with conditions", () => {
    const paths = (then: Json) => ({ "/a": { get: { responses: answers(object({ k: text }, { if: { required: ["k"] }, then: { properties: then }, patternProperties: { "^x-": object(then) } })) } } });
    const old = api(paths({ z: text }), {}, { webhooks: { paid: { post: { requestBody: { content: json(object({ id: text })) }, responses: { 200: { description: "" } } } } } });
    const r = observed(old, api(paths({}), {}, { webhooks: { paid: { post: { requestBody: { content: json(object({})) }, responses: { 200: { description: "" } } } } } }), lines({ url: "/a", answer: { k: "1", z: "2", "x-a": { z: "1" } } }));
    const all = Object.entries(r).filter(([k]) => /^(?!constraint-).* (?:z|id)$|\/(?:z|id)$/.test(k));
    assert.ok(all.length >= 2, Object.keys(r).join());
    for (const [k, v] of all) assert.equal((v as { status: string }).status, "unknown", k);
  });

  it("counts values, media types, statuses, headers and parameters", () => {
    const media = { "application/json": { schema: object({}) }, "text/csv": { schema: text } };
    const before = api({ "/a": { parameters: [{ $ref: "#/components/parameters/Page" }], get: { parameters: [{ name: "status", in: "query", schema: { enum: ["OPEN", "DONE", "OLD"] } }, { name: "X-Team", in: "header", schema: text }], responses: { 200: { description: "", headers: { "X-Total": { schema: whole }, "X-Rare": { schema: whole } }, content: media }, 404: { description: "" }, 202: { $ref: "#/components/responses/Later" } } } } }, {}, { components: { parameters: { Page: { name: "page", in: "query", schema: whole } }, responses: { Later: { description: "" } } } });
    const now = api({ "/a": { get: { parameters: [{ name: "status", in: "query", schema: { enum: ["OPEN"] } }, { name: "team", in: "query", required: true, schema: text }], responses: { 200: { description: "", content: json(object({})) } } } } });
    const r = observed(before, now, lines({ url: "/a?status=DONE&page=1", answer: {}, answerHeaders: { "x-total": "1" } }, { url: "/a?status=OPEN", headers: { "X-Team": "a" }, answer: "a,b", answerHeaders: { "content-type": "text/csv; charset=utf-8" } }, { url: "/a", status: 202 }));
    const of = (kind: string, subject: string) => { const o = r[`${kind} GET /a ${subject}`] as { status: string; count: number; of?: number; around?: true } | undefined; assert.ok(o !== undefined, `${kind} ${subject} in ${Object.keys(r).join("\n")}`); return [o.status, o.count, o.of, ...(o.around ? ["around"] : [])]; };
    const enums = (JSON.parse(r["out"] as string) as { apis: { result: { changes: Change[] } }[] }).apis[0]!.result.changes.filter((c) => c.kind === "enum-value-removed").map((c) => [c.details?.before, c.observed?.status, c.observed?.count, c.observed?.of]);
    assert.deepEqual(enums.sort(), [["DONE", "seen", 1, 2], ["OLD", "not-seen", 0, 2]]);
    assert.deepEqual(of("request-parameter-removed", "query page"), ["seen", 1, 3]);
    assert.deepEqual(of("request-parameter-removed", "header X-Team"), ["seen", 1, 3]);
    assert.deepEqual(of("request-parameter-required-added", "query team"), ["seen", 3, undefined, "around"]);
    assert.deepEqual(of("media-type-removed", "response 200 text/csv"), ["seen", 1, 2]);
    assert.deepEqual(of("response-success-status-removed", "response 202"), ["seen", 1, 3]);
    assert.deepEqual(of("response-status-removed", "response 404"), ["not-seen", 0, 3]);
    assert.deepEqual(of("response-header-removed", "response 200 header x-total"), ["seen", 1, 2]);
    assert.deepEqual(of("response-header-removed", "response 200 header x-rare"), ["not-seen", 0, 2]);
  });

  it("follows allOf, and the variants that a value fits", () => {
    const paths = { "/a": { get: { responses: answers(ref("Pet")) } } };
    const pets = (more: Json) => ({ Pet: { oneOf: [ref("Cat"), ref("Dog")] }, Cat: { allOf: [object({ kind: { const: "cat" } }, { required: ["kind"] }), object({ ...more, lives: whole })] }, Dog: object({ kind: { const: "dog" }, ...more }, { required: ["kind"] }) });
    const r = observed(api(paths, pets({ tail: text })), api(paths, pets({})), lines({ url: "/a", answer: { kind: "cat", tail: "long" } }, { url: "/a", answer: { kind: "dog" } }));
    const found = Object.fromEntries(Object.entries(r).filter(([k]) => k.endsWith("tail")));
    assert.deepEqual(Object.values(found).map((o) => [(o as { status: string }).status, (o as { count: number }).count]).sort(), [["not-seen", 0], ["seen", 1]], JSON.stringify(found));
  });

  it("reads Swagger 2.0, also with forms", () => {
    const v2 = (more: Json, form: Json[]) => ({ swagger: "2.0", info: { title: "A", version: "1" }, basePath: "/v1", produces: ["application/json"], paths: { "/a": { get: { responses: { 200: { description: "", schema: { $ref: "#/definitions/A" } } } }, post: { consumes: ["application/x-www-form-urlencoded"], parameters: form, responses: { 204: { description: "" } } } } }, definitions: { A: object(more) } });
    const field = (name: string) => ({ name, in: "formData", type: "string" });
    const r = observed(v2({ x: text, y: text }, [field("p"), field("q")]), v2({}, []), lines({ url: "/v1/a", answer: { x: "1" }, answerHeaders: { "content-type": "application/json" } }, { url: "/v1/a", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "p=1", status: 204 }));
    const by = (end: string) => { const [, o] = Object.entries(r).find(([k]) => k.endsWith(` ${end}`)) ?? []; assert.ok(o !== undefined, `${end} in ${Object.keys(r).join("\n")}`); return [(o as { status: string }).status, (o as { count: number }).count]; };
    assert.deepEqual(by("x"), ["seen", 1]);
    assert.deepEqual(by("y"), ["not-seen", 0]);
  });

  it("says so if no request fits, and what isn't counted", () => {
    const files = [put("old.json", ORDERS), put("new.json", LESS), "--traffic", put("t.jsonl", lines({ url: "http://localhost:1/x/orders", answer: [{ id: 1, total: 1 }] }))];
    const none = run(...files);
    assert.equal(none.status, 3);
    assert.match(none.err, /none of the 1 requests fits an operation/);
    const r = run(...files, "--server", "http://localhost:1/x");
    assert.equal(r.status, 2, r.err);
    assert.match(r.out, /seen in 1 of 1 answer/);
    assert.match(run("old.json", "new.json", "--server", "http://localhost:1").err, /use it with --traffic/);
    assert.match(run("old.json", "new.json", "--traffic", "missing.har").err, /missing\.har can't be read/);
    put("t.jsonl", `${lines({ url: "/orders", answer: [] }, { url: "/other", answer: 1 })}\n{"request":{"method":"GET","url":"/orders"}}`);
    const some = run("old.json", "new.json", "--traffic", "t.jsonl");
    assert.match(some.err, /1 recorded request isn't for an operation that the old version has, so nothing is said about it/);
    assert.match(some.err, /1 recorded request has no answer, so it isn't counted/);
  });

  it("reads HAR files", () => {
    const entry = { startedDateTime: "2026-12-03T10:00:00.000Z", request: { method: "GET", url: "https://api.example.com/orders", headers: [], bodySize: 0 }, response: { status: 200, headers: [{ name: "Content-Type", value: "application/json" }], content: { size: 20, mimeType: "application/json", text: '[{"id":1,"total":2}]' } } };
    const r = observed(ORDERS, LESS, JSON.stringify({ log: { version: "1.2", entries: [entry, entry] } }));
    assert.deepEqual(r["optional-property-removed GET /orders response 200 application/json []/total"], { status: "seen", in: "answers", count: 2, of: 2 });
    assert.deepEqual(r["traffic"], { requests: 2, operations: { covered: 1, all: 2 }, from: "2026-12-03T10:00:00.000Z", to: "2026-12-03T10:00:00.000Z" });
  });

  it("gives each API of a project its own requests, and compares GraphQL as before", () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: dir, stdio: "ignore" });
    const at = (base: string, spec: object) => ({ ...spec, servers: [{ url: base }] });
    git("init", "-q");
    put("a.json", at("/a", ORDERS));
    put("b.json", at("/b", ORDERS));
    put("s.graphql", "type Query { a: Int, b: Int }\n");
    put(".apiward.yaml", "apis:\n  a: { entry: a.json }\n  b: { entry: b.json }\n  s: { entry: s.graphql }\n");
    git("add", ".apiward.yaml", "a.json", "b.json", "s.graphql");
    git("commit", "-qm", "base");
    put("a.json", at("/a", LESS));
    put("b.json", at("/b", LESS));
    put("s.graphql", "type Query { a: Int }\n");
    put("t.jsonl", lines({ url: "/a/orders", answer: [{ id: 1, total: 1 }] }, { url: "/graphql", method: "POST", body: { query: "{ b }" }, answer: { data: { b: 1 } } }));
    const r = run("--base", "HEAD", "--traffic", "t.jsonl", "--format", "json");
    assert.equal(r.status, 2, r.err);
    const { apis } = JSON.parse(r.out) as { apis: { api: string; result: { changes: Change[] }; traffic: { requests: number } }[] };
    const total = (id: string) => apis.find((x) => x.api === id)?.result.changes.find((c) => c.subject.endsWith("total"))?.observed?.status;
    assert.deepEqual([total("a"), total("b")], ["seen", "unobserved"]);
    assert.equal(apis.find((x) => x.api === "s")?.result.changes[0]?.observed?.status, "unknown");
    rmSync(join(dir, ".apiward.yaml"));
  });

  /** The status and the counts of the only change with this end. */
  const one = (r: Record<string, unknown>, end: string) => {
    const [, o] = Object.entries(r).find(([k]) => k.endsWith(end)) ?? [];
    assert.ok(o !== undefined, `${end} in ${Object.keys(r).join("\n")}`);
    const { status, count, of, around } = o as { status: string; count: number; of?: number; around?: true };
    return [status, count, of, ...(around ? ["around"] : [])];
  };

  it("counts each answer once when several statuses or media types share a place", () => {
    const Error = (more: Json) => ({ description: "", content: json(object(more)) });
    const shared = (more: Json) => api({ "/a": { get: { responses: Object.fromEntries([400, 404, 500].map((s) => [s, { $ref: "#/components/responses/Error" }])) } } }, {}, { components: { responses: { Error: Error(more) } } });
    const v2 = (more: Json) => ({ swagger: "2.0", info: { title: "A", version: "1" }, produces: ["application/json", "application/xml"], paths: { "/a": { get: { responses: { 200: { description: "", schema: object(more) } } } } } });
    const t = put("t.jsonl", lines({ url: "/a", status: 400, answer: { x: "1" } }, { url: "/a", status: 404, answer: { x: "1" } }));
    assert.match(run(put("old.json", shared({ x: text })), put("new.json", shared({})), "--traffic", t).out, /seen in 2 of 2 answers/);
    put("t.jsonl", lines({ url: "/a", answer: { x: "1" }, answerHeaders: { "content-type": "application/json" } }));
    assert.match(run(put("old.json", v2({ x: text })), put("new.json", v2({})), "--traffic", t).out, /seen in 1 of 1 answer\n/);
  });

  it("doesn't take what it can't read for unused", () => {
    const at = (content: Json, parameters: Json[] = []) => api({ "/a": { get: { parameters, responses: { 200: { description: "", content } } }, patch: { requestBody: { content: { "application/merge-patch+json": { schema: object({}) } } }, responses: { 204: { description: "" } } } } });
    const filter = (more: Json) => [{ name: "filter", in: "query", content: json(object(more)) }];
    assert.equal(one(observed(at({}, filter({ x: text })), at({}, filter({})), lines({ url: `/a?filter=${encodeURIComponent('{"x":"1"}')}` })), "x")[0], "unknown");
    const hal = (more: Json) => ({ "application/hal+json": { schema: object(more) } });
    assert.equal(one(observed(at(hal({ x: text })), at(hal({})), lines({ url: "/a", answer: { x: "1" } , answerHeaders: { "content-type": "application/json" } })), "x")[0], "unknown");
    const patch = (more: Json) => api({ "/a": { patch: { requestBody: { content: { "application/merge-patch+json": { schema: object(more) } } }, responses: { 204: { description: "" } } } } });
    assert.equal(one(observed(patch({ x: text }), patch({}), lines({ url: "/a", method: "PATCH", headers: { "content-type": "application/json" }, body: { x: "1" }, status: 204 })), "x")[0], "unknown");
    const rows = (more: Json) => ({ ...api({ "/a": { get: { responses: { 200: { description: "", content: { "application/jsonl": { itemSchema: ref("Row") } } } } } } }, { Row: object(more) }), openapi: "3.2.0" });
    assert.equal(one(observed(rows({ x: text }), rows({}), lines({ url: "/a", answer: '{"x":"1"}\n{"x":"2"}', answerHeaders: { "content-type": "application/jsonl" } })), "x")[0], "unknown");
  });

  it("says nothing about answers and objects that weren't there", () => {
    const only = (more: Json) => api({ "/a": { get: { responses: { ...answers(object({ address: object(more) })), 500: { description: "" } } } } });
    const [old, now] = [only({ x: text }), only({})];
    const x = "address/x";
    assert.deepEqual(one(observed(old, now, lines({ url: "/a", status: 500 }, { url: "/a", status: 500 })), x), ["unobserved", 0, undefined]);
    assert.deepEqual(one(observed(old, now, lines({ url: "/a", answer: {} }, { url: "/a", answer: {} })), x), ["unobserved", 0, undefined]);
    assert.deepEqual(one(observed(old, now, lines({ url: "/a", answer: {} }, { url: "/a", answer: { address: {} } })), x), ["not-seen", 0, 1]);
  });

  it("keeps requests, answers and callbacks with the same schema apart", () => {
    const of = (more: Json) => api({ "/a": { get: { responses: answers(ref("Order")) }, post: { requestBody: { content: json(ref("Order")) }, responses: { 204: { description: "" } }, callbacks: { done: { "{$request.body#/url}": { post: { requestBody: { content: json(ref("Event")) }, responses: { 204: { description: "" } } } } } } } } }, { Order: object({ owner: ref("Owner") }), Owner: object(more), Event: object({ data: ref("Data") }), Data: object(more) });
    const r = observed(of({ x: text }), of({}), lines({ url: "/a", method: "POST", body: {}, status: 204 }));
    assert.deepEqual((r["optional-property-removed response schema Owner x"] as Json)["status"], "unobserved");
    const data = Object.entries(r).filter(([k]) => /schema Data x$/.test(k));
    assert.ok(data.length > 0, Object.keys(r).join("\n"));
    for (const [k, o] of data) assert.equal((o as Json)["status"], "unknown", k);
  });

  it("doesn't say that all requests are hit when only some can be", () => {
    const of = (more: Json) => api({ "/a": { post: { requestBody: { content: json(object({ y: "additionalProperties" in more ? text : { type: ["string", "null"] } }, more)) }, responses: { 204: { description: "" } } } } });
    const r = observed(of({}), of({ additionalProperties: false }), lines({ url: "/a", method: "POST", body: { y: "1" }, status: 204 }));
    const found = Object.entries(r).filter(([k]) => /^(?:additional-properties-restricted|nullable-removed|type-narrowed) /.test(k));
    assert.equal(found.length, 2, Object.keys(r).join("\n"));
    for (const [k, o] of found) assert.equal((o as Json)["around"], true, k);
    assert.match(run("old.json", "new.json", "--traffic", "t.jsonl").out, /recorded: {2}what it belongs to was seen in 1/);
  });

  it("sorts requests with all APIs of the project, also those that aren't compared or are gone", () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: dir, stdio: "ignore" });
    const at = (host: string, more: Json) => api({ "/users": { get: { responses: answers(object(more)) } } }, {}, { servers: [{ url: `https://${host}.example.com` }] });
    git("init", "-q");
    put("a.json", at("a", { x: text }));
    put("b.json", at("b", { x: text }));
    put("s.graphql", "type Query { a: Int, b: Int }\n");
    put(".apiward.yaml", "apis:\n  a: { entry: a.json }\n  b: { entry: b.json }\n  s: { entry: s.graphql }\n");
    git("add", ".apiward.yaml", "a.json", "b.json", "s.graphql");
    git("commit", "-qm", "all");
    put("a.json", at("a", {}));
    put("s.graphql", "type Query { a: Int }\n");
    put("t.jsonl", lines({ url: "https://b.example.com/users", answer: { x: "1" } }));
    assert.match(run("--base", "HEAD", "--api", "a", "--traffic", "t.jsonl").out, /recorded: {2}no traffic for it/);
    put(".apiward.yaml", "apis:\n  a: { entry: a.json }\n  s: { entry: s.graphql }\n");
    const gone = run("--base", "HEAD", "--traffic", "t.jsonl");
    assert.match(gone.out, /API "b" was removed.*\n +recorded: {2}seen in 1 request\n/);
    assert.equal(gone.err, "");
    // Nothing is said about how many requests a GraphQL API got
    assert.match(gone.out, /Query\.b.*\n +recorded: {2}unknown: Apiward can't map recorded GraphQL/);
    assert.equal(gone.out.match(/no request was for it/g)?.length, 1);
    rmSync(join(dir, ".apiward.yaml"));
  });

  it("counts what doesn't have a thing that became required", () => {
    const of = (required: boolean) => api({ "/a": { get: { parameters: [{ name: "team", in: "query", required, schema: text }], responses: { 204: { description: "" } } }, post: { requestBody: { required, content: json(object({ x: text }, required ? { required: ["x"] } : {})) }, responses: { 204: { description: "" } } } } });
    const r = observed(of(false), of(true), lines({ url: "/a", status: 204 }, { url: "/a?team=1", status: 204 }, { url: "/a", method: "POST", status: 204, body: "" }, { url: "/a", method: "POST", status: 204, body: { x: "1" } }));
    assert.deepEqual(r["request-parameter-became-required GET /a query team"], { status: "seen", in: "requests", count: 1, of: 2, missing: true });
    assert.deepEqual(Object.entries(r).find(([k]) => k.startsWith("request-body-became-required"))?.[1], { status: "seen", in: "requests", count: 1, of: 2, missing: true });
    assert.deepEqual(Object.entries(r).find(([k]) => k.startsWith("property-became-required"))?.[1], { status: "not-seen", in: "requests", count: 0, of: 1, missing: true });
    const { out } = run("old.json", "new.json", "--traffic", "t.jsonl");
    assert.match(out, /recorded: {2}missing in 1 of 2 requests/);
    assert.match(out, /recorded: {2}missing in 0 of 1 request/);
  });

  it("is unknown when bodies or their media types are left out", () => {
    const of = (more: boolean) => api({ "/a": { get: { responses: { 200: { description: "", content: { ...json(object({})), ...(more ? { "text/csv": { schema: text } } : {}) } } } }, post: { ...(more ? { requestBody: { content: json(object({})) } } : {}), responses: { 204: { description: "" } } } } });
    const r = observed(of(true), of(false), lines({ url: "/a", answer: "a,b" }, { url: "/a", method: "POST", body: null, status: 204 }));
    assert.equal(one(r, "text/csv")[0], "unknown");
    assert.equal((Object.entries(r).find(([k]) => k.startsWith("request-body-removed"))?.[1] as Json)["status"], "unknown");
  });

  it("is unknown for what can be behind a discriminator or a parameter that isn't read", () => {
    const pets = (more: Json) => api({ "/pets": { get: { responses: answers({ type: "array", items: ref("Pet") }) } }, "/dogs": { get: { responses: answers(ref("Dog")) } } }, { Pet: object({ kind: text }, { discriminator: { propertyName: "kind" }, required: ["kind"] }), Dog: { allOf: [ref("Pet"), object(more)] } });
    const dogs = lines({ url: "/dogs", answer: { kind: "Dog" } }, { url: "/pets", answer: [{ kind: "Dog", tail: "long" }] });
    assert.equal(one(observed(pets({ tail: text }), pets({}), dogs), "tail")[0], "unknown");
    const filter = (more: Json) => api({ "/a": { get: { parameters: [{ name: "filter", in: "query", style: "deepObject", explode: true, schema: object({ a: text, ...more }) }], responses: { 204: { description: "" } } } } });
    assert.equal(one(observed(filter({ x: text }), filter({}), lines({ url: "/a?filter[a]=1", status: 204 }, { url: "/a?filter[x][gt]=5", status: 204 })), "x")[0], "unknown");
  });

  it("keeps apart what was seen in one media type, and not in the other", () => {
    const of = (type: unknown) => api({ "/a": { post: { requestBody: { content: { ...json(object({ y: { type } })), "application/vnd.a+json": { schema: object({ y: { type } }) } } }, responses: { 204: { description: "" } } } } });
    const t = put("t.jsonl", lines({ url: "/a", method: "POST", headers: { "content-type": "application/vnd.a+json" }, body: { y: "1" }, status: 204 }));
    assert.match(run(put("old.json", of(["string", "null"])), put("new.json", of("string")), "--traffic", t).out, /recorded: {2}what it belongs to was seen in 1 of 1 request\n/);
  });

  it("knows retired APIs, those at one address, and recordings that are only for GraphQL", () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: dir, stdio: "ignore" });
    const users = (more: Json) => api({ "/users": { get: { responses: answers(object(more)) } } });
    const commit = (config: string) => {
      put("a.json", users({ x: text }));
      put("b.json", users({ x: text }));
      put("s.graphql", "type Query { a: Int, b: Int }\n");
      put(".apiward.yaml", config);
      git("add", ".apiward.yaml", "a.json", "b.json", "s.graphql");
      git("commit", "-qm", "all", "--allow-empty");
      put("a.json", users({}));
      put("b.json", users({}));
      put("s.graphql", "type Query { a: Int }\n");
    };
    git("init", "-q");
    const status = (r: { out: string }, id: string) => (JSON.parse(r.out) as { apis: { api: string; result: { changes: Change[] } }[] }).apis.find((x) => x.api === id)?.result.changes[0]?.observed?.status;
    commit("apis:\n  a: { entry: a.json, status: retired }\n  b: { entry: b.json }\n");
    put("t.jsonl", lines({ url: "/users", answer: { x: "1" } }));
    const old = run("--base", "HEAD", "--traffic", "t.jsonl", "--format", "json");
    assert.deepEqual([status(old, "a"), status(old, "b")], ["unknown", "seen"]);
    commit("apis:\n  a: { entry: a.json }\n  b: { entry: b.json }\n  s: { entry: s.graphql }\n");
    const two = run("--base", "HEAD", "--traffic", "t.jsonl", "--format", "json");
    assert.deepEqual([status(two, "a"), status(two, "b")], ["seen", "unknown"]);
    put("t.jsonl", lines({ url: "/graphql", method: "POST", body: { query: "{ b }" }, answer: { data: { b: 1 } } }));
    const graphql = run("--base", "HEAD", "--api", "s", "--traffic", "t.jsonl", "--format", "json");
    assert.equal(graphql.status, 2, graphql.err);
    assert.equal(status(graphql, "s"), "unknown");
    rmSync(join(dir, ".apiward.yaml"));
  });
});
