import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { reading } from "@apiward/format-openapi/reading";
import { addressOf, withRemote } from "../src/remote.ts";
import { openSession, type MockAsk, type MockSend } from "../src/session.ts";

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));

/** What one operation sends, and what the reader gets to see. */
async function sending(doc: object, { mock = false, headers = {}, answer = () => new Response("ok"), edit = (s: MockSend) => s }: { mock?: boolean; headers?: Record<string, string>; answer?: (init: RequestInit) => Response | Promise<Response>; edit?: (s: MockSend) => MockSend } = {}) {
  const graph = await reading.assemble("mem:///a.json", { readText: async () => JSON.stringify(doc) });
  const session = openSession([{ id: "a", pack: reading, graph }], (uri) => uri);
  assert.equal(session.apis[0]?.problem, undefined);
  const requests: { url: string; init: RequestInit & { headers: Record<string, string> } }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => (requests.push({ url, init: init as never }), answer(init))) as typeof fetch;
  const remote = withRemote(session, (async () => ({})) as unknown as MockAsk, { base: "https://a.test/v1", mock, headers });
  const form = session.form("a", 0)!;
  const what = edit({ api: "a", operation: 0, fields: form.fields, ...(form.bodies[0] !== undefined ? { body: form.bodies[0] } : {}), prefer: mock ? { made: 1 } : {} });
  return { requests, remote, what, send: () => remote.ask({ send: what }) };
}
const doc = (path: string, method: string, operation: object, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { [path]: { [method]: { responses: { "200": { description: "OK" } }, ...operation } } }, ...more });

describe("requests to a server", () => {
  it("go to the API", () => {
    for (const [base, target, url] of [
      ["https://a.test/v1", "/pets?limit=3&at=../x", "https://a.test/v1/pets?limit=3&at=../x"],
      ["https://a.test/v1/", "/pets/a..b", "https://a.test/v1/pets/a..b"],
      ["https://a.test", "/", "https://a.test/"],
      ["https://a.test", "//evil.test/x", "https://a.test//evil.test/x"],
    ] as const) assert.equal(addressOf(base, target), url);
  });

  it("can't be led out of it by a description", () => {
    for (const [base, target] of [
      ["https://a.test/m/evil/v1", "/../../../mocks/orders"],
      ["https://a.test/m/evil", "/%2e%2E/orders"],
      ["https://a.test/m/evil", "\\..\\..\\mocks"],
      ["https://a.test/m/evil", "x"],
      ["https://a.test/v1", "/pets/.."],
      ["https://a.test", ".evil.test/x"],
      ["https://a.test", "@evil.test/x"],
      ["https://a.test", ":81/x"],
    ] as const) assert.throws(() => addressOf(base, target), /leave the API/, target);
  });

  it("don't follow a redirect", async () => {
    const s = await sending(doc("/x", "delete", {}), { answer: () => Object.defineProperty(new Response(""), "type", { value: "opaqueredirect" }) });
    await assert.rejects(s.send(), /redirect/);
    assert.deepEqual([s.requests.length, s.requests[0]?.init.redirect], [1, "manual"]);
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
