import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { reading } from "@apiward/format-openapi/reading";
import { curlOf } from "../src/curl.ts";
import { refusalOf } from "../src/refusal.ts";
import { withRemote } from "../src/remote.ts";
import { openSession, type MockAsk, type MockSend } from "../src/session.ts";
import { cpuTime } from "../../engine/test/cpu-time.ts";

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));

/** What one operation sends, and what the reader gets to see. */
async function sending(doc: object, { mock = false, patience, headers = {}, answer = () => new Response("ok"), edit = (s: MockSend) => s }: { mock?: boolean; patience?: number; headers?: Record<string, string>; answer?: (init: RequestInit) => Response | Promise<Response>; edit?: (s: MockSend) => MockSend } = {}) {
  const graph = await reading.assemble("mem:///a.json", { readText: async () => JSON.stringify(doc) });
  const session = openSession([{ id: "a", pack: reading, graph }], (uri) => uri);
  assert.equal(session.apis[0]?.problem, undefined);
  const requests: { url: string; init: RequestInit & { headers: Record<string, string> } }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => (requests.push({ url, init: init as never }), answer(init))) as typeof fetch;
  const remote = withRemote(session, (async () => ({})) as unknown as MockAsk, { base: "https://a.test/v1", mock, headers }, patience);
  const form = session.form("a", 0)!;
  const what = edit({ api: "a", operation: 0, fields: form.fields, ...(form.bodies[0] !== undefined ? { body: form.bodies[0] } : {}), prefer: mock ? { made: 1 } : {} });
  return { requests, remote, what, send: () => remote.ask({ send: what }) };
}
const doc = (path: string, method: string, operation: object, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { [path]: { [method]: { responses: { "200": { description: "OK" } }, ...operation } } }, ...more });

describe("requests to a server", () => {
  it("go to the API", () => {
    for (const [base, target] of [
      ["https://a.test/v1", "/pets?limit=3&at=../x"],
      ["https://a.test/v1/", "/pets/a..b"],
      ["https://a.test/v1", "/pets/a%2Fb;x=1"],
      ["https://a.test", "/"],
      ["https://a.test", "//evil.test/x"],
    ] as const) assert.equal(refusalOf(base, { target }), undefined, target);
  });

  it("can't be led out of it by a description", () => {
    for (const [base, target] of [
      ["https://a.test/m/evil/v1", "/../../../mocks/orders"],
      ["https://a.test/m/evil", "/%2e%2E/orders"],
      ["https://a.test/m/evil", "/..%2f..%2Fmocks"],
      ["https://a.test/m/evil", "/x%5c..%5Cmocks"],
      ["https://a.test/app/v1", "/..;/..;x=1/manager"],
      ["https://a.test/app/v1", "/%2e.%3Bx/manager"],
      ["https://a.test/app/v1", "/.\t.;/.\n.;/manager"],
      ["https://a.test/app/v1", "/.\r.%2f.%\t2e%2\nfmanager"],
      ["https://a.test/app/v1", "/a/.. "],
      ["https://a.test/m/evil", "\\..\\..\\mocks"],
      ["https://a.test/m/evil", "x"],
      ["https://a.test/v1", "/pets/.."],
      ["https://a.test", ".evil.test/x"],
      ["https://a.test", "@evil.test/x"],
      ["https://a.test", ":81/x"],
      ["https://a.test", ":x/"],
    ] as const) assert.match(refusalOf(base, { target }) ?? "", /leave the API/, JSON.stringify(target));
  });

  it("aren't others because a value in the path comes out as nothing", async () => {
    const repo = (type: string, style: string, explode: boolean) => doc("/repos/{owner}:{repo}", "delete", { parameters: [{ name: "owner", in: "path", required: true, schema: { type: "string" } }, { name: "repo", in: "path", required: true, style, explode, schema: { type } }] });
    const of = (d: object, value: string) => sending(d, { edit: (w) => ({ ...w, fields: w.fields.map((f) => ({ ...f, value: f.name === "repo" ? value : "acme" })) }) });
    for (const style of ["simple", "label", "matrix"]) for (const explode of [true, false]) {
      for (const [type, value] of [["string", ""], ["string", " "], ["array", "[]"], ["array", '[" "]'], ["object", "{ }"], ["object", '{"":""}'], ["object", '{"id":null}'], ["array", '[""]'], ["array", "[null, null]"], ["array", ","]] as const) {
        const s = await of(repo(type, style, explode), value);
        await assert.rejects(s.send(), /Fill in repo/, `${style} ${explode} ${value}`);
        assert.equal(s.requests.length, 0);
      }
      for (const [type, value] of [["array", '["a","b"]'], ["array", '["","b"]'], ["array", "[{}]"], ["array", "[[]]"], ["object", '{"a":"","b":0}'], ["object", '{"a":1}'], ["string", "."], ["string", "..."], ["string", ","], ["string", "0"]] as const) {
        const s = await of(repo(type, style, explode), value);
        await s.send();
        assert.equal(s.requests.length, 1, `${style} ${explode} ${value}`);
      }
    }
  });

  it("are checked in linear time", () => {
    const n = 200_000;
    const start = cpuTime();
    for (const part of [" ", ".", "/", "%2f", "\t", ";", "%"]) refusalOf("https://a.test", { target: `/${part.repeat(n)}x` });
    assert.ok(cpuTime() - start < 2000);
  });

  it("don't follow a redirect", async () => {
    const s = await sending(doc("/x", "delete", {}), { answer: () => Object.defineProperty(new Response(""), "type", { value: "opaqueredirect" }) });
    await assert.rejects(s.send(), /redirect/);
    assert.deepEqual([s.requests.length, s.requests[0]?.init.redirect], [1, "manual"]);
  });

  it("show the redirect of a mock, which a browser hides", async () => {
    const moved = { responses: { "200": { description: "OK" }, "302": { description: "Moved", headers: { Location: { schema: { type: "string" }, example: "/b" } } } } };
    const s = await sending(doc("/a", "get", moved), { mock: true, edit: (w) => ({ ...w, prefer: { code: 302 } }), answer: () => Object.defineProperty(new Response(""), "type", { value: "opaqueredirect" }) });
    const { sent } = await s.send();
    assert.deepEqual([sent?.answer.status, sent?.answer.headers["location"], sent?.request.target], [302, "/b", "/a?__code=302"]);
  });

  it("have no body when the reader empties it", async () => {
    for (const [method, type] of [["post", "application/octet-stream"], ["post", "multipart/form-data"], ["get", "application/json"]] as const) {
      const s = await sending(doc("/a", method, { requestBody: { content: { [type]: {} } } }), { edit: (w) => ({ ...w, body: { type, value: "" } }) });
      await s.send();
      assert.deepEqual([s.requests[0]?.init.body, s.requests[0]?.init.headers["content-type"]], [undefined, undefined], type);
      assert.equal((await s.remote.ask({ request: s.what })).request?.parts, undefined);
    }
  });

  it("have a body of spaces as it was typed", async () => {
    const s = await sending(doc("/a", "post", { requestBody: { content: { "text/plain": {} } } }), { edit: (w) => ({ ...w, body: { type: "text/plain", value: " \n" } }) });
    await s.send();
    assert.deepEqual([s.requests[0]?.init.body, s.requests[0]?.init.headers["content-type"]], [" \n", "text/plain"]);
  });

  it("are one address in the command, whatever the path has", () => {
    assert.match(curlOf("DELETE", "https://a.test/{x1,..}/admin", {}, ""), /^curl --globoff -X 'DELETE' --url /);
    assert.doesNotMatch(curlOf("GET", "https://a.test/a", {}, ""), /globoff/);
  });

  it("don't wait forever", async () => {
    const s = await sending(doc("/a", "get", {}), { patience: 20, answer: ({ signal }) => new Promise((_, no) => signal!.addEventListener("abort", () => no(signal!.reason))) });
    // The timer alone doesn't keep Node running
    const alive = setTimeout(() => undefined, 5000);
    await assert.rejects(s.send(), /within 0\.02 seconds/);
    clearTimeout(alive);
  });

  it("aren't sent without a value in the path, as they would be others", async () => {
    const pet = doc("/pets/{id}", "delete", { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] });
    for (const [value, why] of [["", /Fill in id/], ["..", /leave the API/], [".", /leave the API/]] as const) {
      const s = await sending(pet, { edit: (w) => ({ ...w, fields: w.fields.map((f) => ({ ...f, value })) }) });
      await assert.rejects(s.send(), why);
      assert.equal(s.requests.length, 0);
    }
  });

  it("aren't sent when a browser can't send what the form has", async () => {
    const json = { requestBody: { content: { "application/json": { example: { a: 1 } } } } };
    const form = { requestBody: { content: { "multipart/form-data": { schema: { type: "object", properties: { name: { type: "string", example: "Ann" } } } } } } };
    const file = { requestBody: { content: { "application/octet-stream": {} } } };
    for (const [d, why] of [[doc("/a", "get", json), /body with GET/], [doc("/a", "post", form), /multipart/], [doc("/a", "post", file), /files/]] as const) {
      const s = await sending(d);
      await assert.rejects(s.send(), why);
      assert.equal(s.requests.length, 0);
      // The command has it
      assert.ok((await s.remote.ask({ request: s.what })).request !== undefined);
    }
    // Our mock doesn't look into it
    const s = await sending(doc("/a", "post", form), { mock: true });
    assert.equal((await s.send()).sent?.answer.status, 200);
  });

  it("have the fields of a Swagger 2.0 form as it takes them", async () => {
    const swagger = (consumes: string) => ({ swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": { post: { consumes: [consumes], parameters: [{ name: "name", in: "formData", type: "string", required: true }], responses: { "200": { description: "OK" } } } } } });
    const edit = (w: MockSend): MockSend => ({ ...w, fields: w.fields.map((f) => ({ ...f, value: "Bob" })) });
    const parts = await sending(swagger("multipart/form-data"), { edit });
    await parts.send();
    const { body, headers } = parts.requests[0]!.init;
    assert.deepEqual([(body as FormData).get("name"), headers["content-type"]], ["Bob", undefined]);
    const plain = await sending(swagger("application/x-www-form-urlencoded"), { edit });
    await plain.send();
    assert.deepEqual([plain.requests[0]?.init.body, plain.requests[0]?.init.headers["content-type"]], ["name=Bob", "application/x-www-form-urlencoded"]);
  });

  it("have the page's headers instead of the form's, however they are written", async () => {
    const s = await sending(doc("/a", "get", { security: [{ t: [] }] }, { components: { securitySchemes: { t: { type: "http", scheme: "bearer" } } } }), { headers: { Authorization: "Bearer real" } });
    await s.send();
    assert.deepEqual(s.requests[0]?.init.headers, { authorization: "Bearer real" });
  });

  it("ask a mock for generated data only if it can make some", async () => {
    const answers = (content: object) => doc("/a", "get", { responses: { "200": { description: "OK", content } } });
    const some = await sending(answers({ "application/json": { schema: { type: "string" }, example: "a" } }), { mock: true });
    await some.send();
    assert.equal(some.requests[0]?.url, "https://a.test/v1/a?__dynamic=true&__seed=1");
    const none = await sending(answers({ "application/xml": { schema: { type: "object", properties: { a: { type: "string" } } }, example: "<a/>" } }), { mock: true });
    await none.send();
    assert.equal(none.requests[0]?.url, "https://a.test/v1/a");
  });

  it("can be given up", async () => {
    const s = await sending(doc("/a", "get", {}), { answer: ({ signal }) => new Promise((_, no) => signal!.addEventListener("abort", () => no(signal!.reason))) });
    const waiting = assert.rejects(s.send(), /gave no answer/);
    await new Promise((r) => setTimeout(r, 5));
    s.remote.cancel();
    await waiting;
  });
});
