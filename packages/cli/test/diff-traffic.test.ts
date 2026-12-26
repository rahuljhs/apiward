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
    const r = observed(api(paths, { A: object({ x: text }) }), api(paths, { A: object({}) }), lines({ url: "/a", answer: "%PDF", answerHeaders: { "content-type": "application/pdf" } }));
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
});
