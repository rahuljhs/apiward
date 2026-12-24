import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

const task = (due: object, more: object = {}) => ({ type: "object", properties: { due: { type: "string", ...due }, parent: { $ref: "#/components/schemas/Task" } }, ...more });
const api = (get: object, components: object = {}, openapi = "3.1.0") => ({ openapi, info: { title: "T", version: "1" }, paths: { "/tasks/{id}": { get: { operationId: "getTask", responses: { "200": { description: "ok" } }, ...get } } }, components });
const answer = (schema: object, description = "ok") => ({ responses: { "200": { description, content: { "application/json": { schema } } } } });
const TASK = { $ref: "#/components/schemas/Task" };

async function changes(before: object, after: object, descriptions = true) {
  const load = (x: object) => openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify(x) }));
  const result = diffApis(await load(before), await load(after), openapiPack, { descriptions });
  assert.deepEqual(result.toolErrors, []);
  return result.changes;
}
const told = async (before: object, after: object) => (await changes(before, after)).map((c) => `${c.subject}: ${c.message}`);

describe("changed descriptions", () => {
  it("are only reported on request, as risky, with both whole texts", async () => {
    const [was, is] = [api({ summary: "Get a task", description: "One.\nTask" }), api({ summary: "Fetch a task", description: "One.\nTask, also a deleted one" })];
    assert.deepEqual(await changes(was, is, false), []);
    const found = await changes(was, is);
    assert.deepEqual(found.map((c) => [c.kind, c.class, c.fails, c.text]), [
      ["description-changed", "risky", false, { before: "One.\nTask", after: "One.\nTask, also a deleted one" }],
      ["description-changed", "risky", false, { before: "Get a task", after: "Fetch a task" }],
    ]);
    assert.equal(found[1]?.message, 'The summary of GET /tasks/{id} changed from "Get a task" to "Fetch a task"');
  });

  it("say when a text was added or removed, and leave out other line breaks", async () => {
    assert.deepEqual(await told(api({ description: "a\n  b" }), api({ description: "a b\n" })), []);
    assert.deepEqual(await told(api({}), api({ description: "New" })), ['GET /tasks/{}: The description of GET /tasks/{id} was added: "New"']);
    assert.deepEqual(await told(api({ description: "Old" }), api({ description: "" })), ['GET /tasks/{}: The description of GET /tasks/{id} was removed. It was "Old"']);
  });

  it("show the part in which long texts differ", async () => {
    const [message] = await told(api({ description: `${"same ".repeat(100)}old` }), api({ description: `${"same ".repeat(100)}new` }));
    assert.match(message ?? "", /from "…(e )?(same )+old" to "…(e )?(same )+new"$/);
    assert.ok((message ?? "").length < 250);
  });

  it("of parameters, also of those that operations share", async () => {
    const make = (own: string, shared: string, schema: string) =>
      api({ parameters: [{ name: "id", in: "path", required: true, description: own, schema: { type: "string" } }, { $ref: "#/components/parameters/Expand" }] }, { parameters: { Expand: { name: "expand", in: "query", description: shared, schema: { type: "string", description: schema } } } });
    assert.deepEqual((await told(make("a", "b", "c"), make("x", "y", "z"))).sort(), [
      'GET /tasks/{} path #0: The description of path parameter "id" of GET /tasks/{id} changed from "a" to "x"',
      'GET /tasks/{} query expand: The description of the schema of query parameter "expand" of GET /tasks/{id} changed from "c" to "z"',
      'parameter Expand: The description of the shared parameter "Expand" changed from "b" to "y"',
    ]);
  });

  it("of fields once, also when a schema refers to itself", async () => {
    const make = (text: string) => ({ ...api({ requestBody: { content: { "application/json": { schema: TASK } } }, ...answer({ type: "array", items: TASK }) }, { schemas: { Task: task({ description: text }) } }) });
    assert.deepEqual(await told(make("a"), make("b")), ['schema Task due: The description of property "due" of schema "Task" changed from "a" to "b"']);
  });

  it("of members of allOf, items and additional properties", async () => {
    const make = (t: string) => api(answer({ allOf: [TASK, { properties: { x: { type: "array", items: { description: t } }, y: { additionalProperties: { description: t } } } }] }), { schemas: { Task: task({}) } });
    assert.deepEqual((await told(make("a"), make("b"))).map((m) => m.split(": ")[0]).sort(), ["GET /tasks/{} response 200 application/json x/[]", "GET /tasks/{} response 200 application/json y/*"]);
  });

  it("next to a $ref count since OpenAPI 3.1", async () => {
    const make = (t: string, version: string) => api(answer({ properties: { main: { ...TASK, description: t } } }), { schemas: { Task: task({}) } }, version);
    assert.equal((await told(make("a", "3.1.0"), make("b", "3.1.0"))).length, 1);
    assert.deepEqual(await told(make("a", "3.0.3"), make("b", "3.0.3")), []);
  });

  it("aren't changed by moving a schema to components", async () => {
    const text = { description: "When" };
    assert.deepEqual(await told(api(answer(task(text, { description: "A task" })), { schemas: { Task: task(text, { description: "A task" }) } }), api(answer(TASK), { schemas: { Task: task(text, { description: "A task" }) } })), []);
  });

  it("are found behind a $ref with something next to it", async () => {
    for (const version of ["3.0.3", "3.1.0"]) {
      const make = (t: string) => api(answer({ properties: { t: { ...TASK, readOnly: true } } }), { schemas: { Task: task({ description: t }) } }, version);
      assert.deepEqual(await told(make("a"), make("b")), ['schema Task due: The description of property "due" of schema "Task" changed from "a" to "b"'], version);
    }
  });

  it("are found when the media type or status is written in another way", async () => {
    const make = (t: string, type: string, status: string) => api({ responses: { [status]: { description: t, content: { [type]: { schema: { description: t } } } } } });
    const texts = async (a: object, b: object) => (await changes(a, b)).filter((c) => c.text !== undefined).length;
    assert.equal(await texts(make("a", "application/json", "200"), make("b", "application/json; charset=utf-8", "200")), 2);
    assert.equal(await texts(make("a", "application/json", "2xx"), make("b", "application/json", "2XX")), 2);
    assert.equal(await texts(make("a", "application/json", "200"), make("b", "application/json", "2XX")), 2);
  });

  it("in every part of a schema, in headers, webhooks and callbacks", async () => {
    const make = (d: string) => {
      const t = { description: d };
      return {
        ...api({
          responses: { "200": { description: "ok", headers: { "X-A": t }, content: { "application/json": { schema: { prefixItems: [t], patternProperties: { "^a": t }, not: t, if: t, then: t, else: t, contains: t } } } } },
          callbacks: { done: { "{$request.body#/url}": { post: { summary: d, requestBody: { ...t, content: {} }, responses: {} } } } },
        }),
        webhooks: { made: { post: { summary: d, requestBody: { ...t, content: {} }, responses: {} } } },
      };
    };
    const found = await told(make("a"), make("b"));
    assert.equal(found.length, 7 + 1 + 2 + 2, found.join("\n"));
  });

  it("aren't mixed up by a new member of oneOf", async () => {
    const make = (...members: object[]) => api(answer({ oneOf: members }));
    const kind = (name: string, text: string) => ({ type: "object", properties: { kind: { const: name }, id: { type: "string", description: text } } });
    const texts = async (a: object, b: object) => (await changes(a, b)).filter((c) => c.text !== undefined).map((c) => c.text);
    const [card, bank, wallet] = [{ description: "A card" }, { description: "A bank account" }, { description: "A wallet" }];
    assert.deepEqual(await texts(make(card, bank), make(wallet, card, bank)), []);
    assert.deepEqual(await texts(make(kind("card", "x"), kind("bank", "y")), make(kind("wallet", "z"), kind("bank", "y"), kind("card", "new"))), [{ before: "x", after: "new" }]);
    assert.deepEqual(await texts(make(card, bank), make(card, wallet)), [{ before: "A bank account", after: "A wallet" }]);
  });

  it("are told once when a schema moves to one without a description", async () => {
    assert.equal((await changes(api(answer(task({}, { description: "When" })), { schemas: { Task: task({}) } }), api(answer(TASK), { schemas: { Task: task({}) } }))).length, 1);
  });

  it("have the subject of other changes there, and say when it is that of the schema", async () => {
    const [found] = await changes(api(answer({ description: "a" })), api(answer({ description: "b" })));
    assert.equal(found?.subject, "GET /tasks/{} response 200 application/json");
    assert.match(found?.message ?? "", /^The description of the schema of the 200 response of GET/);
  });

  it("come after the other changes that are as risky", async () => {
    const found = await changes(api({ operationId: "a", summary: "x" }), api({ operationId: "b", summary: "y" }));
    assert.deepEqual(found.map((c) => c.kind), ["operation-id-changed", "description-changed"]);
  });

  it("are the same in Swagger 2.0 and in the OpenAPI 3 file that replaces it", async () => {
    const two = (t: string) => ({
      swagger: "2.0", info: { title: "T", version: "1" }, consumes: ["application/json"], produces: ["application/json"],
      paths: { "/a": {
        get: { summary: t, description: t, parameters: [{ name: "q", in: "query", type: "string", description: t }], responses: { 200: { description: t, headers: { "X-A": { type: "string", description: t } }, schema: { type: "object", description: t } } } },
        post: { parameters: [{ name: "b", in: "body", description: t, schema: { type: "object" } }], responses: { 200: { description: "ok" } } },
        put: { consumes: ["multipart/form-data"], parameters: [{ name: "f", in: "formData", type: "string", description: t }], responses: { 200: { description: "ok" } } },
      } },
    });
    const three = (t: string) => ({
      openapi: "3.0.3", info: { title: "T", version: "1" },
      paths: { "/a": {
        get: { summary: t, description: t, parameters: [{ name: "q", in: "query", schema: { type: "string" }, description: t }], responses: { 200: { description: t, headers: { "X-A": { schema: { type: "string" }, description: t } }, content: { "application/json": { schema: { type: "object", description: t } } } } } },
        post: { requestBody: { description: t, content: { "application/json": { schema: { type: "object" } } } }, responses: { 200: { description: "ok" } } },
        put: { requestBody: { content: { "multipart/form-data": { schema: { type: "object", properties: { f: { type: "string", description: t } } } } } }, responses: { 200: { description: "ok" } } },
      } },
    });
    const texts = async (a: object, b: object) => (await changes(a, b)).filter((c) => c.text !== undefined).map((c) => c.message);
    assert.deepEqual(await texts(two("a"), three("a")), []);
    assert.equal((await texts(two("a"), three("b"))).length, 8);
    assert.equal((await texts(two("a"), two("b"))).length, 8);
  });

  it("don't hide the other changes when there are too many", async () => {
    const make = (summary: string, more: object) => ({ ...api({}), paths: Object.fromEntries(Array.from({ length: 26_000 }, (_, i) => [`/a${i}`, { get: { summary, responses: {}, ...(i === 0 ? more : {}) } }])) });
    const found = await changes(make("a", {}), make("b", { parameters: [{ name: "q", in: "query", required: true, schema: {} }] }));
    assert.deepEqual(found.map((c) => c.kind), ["request-parameter-required-added", "description-changed"]);
  });

  it("are compared when a schema can be null now", async () => {
    for (const [wrap, version] of [[(s: object) => ({ anyOf: [s, { type: "null" }] }), "3.1.0"], [(s: object) => ({ allOf: [s], nullable: true }), "3.0.3"]] as const) {
      const make = (t: string, wrapped: boolean) => api(answer({ properties: { t: wrapped ? wrap(TASK) : TASK } }), { schemas: { Task: task({ description: t }, { description: "A task" }) } }, version);
      const texts = async (a: object, b: object) => (await changes(a, b)).filter((c) => c.text !== undefined).map((c) => c.subject);
      assert.deepEqual(await texts(make("a", false), make("a", true)), [], version);
      assert.deepEqual(await texts(make("a", false), make("b", true)), ["schema Task due"], version);
      assert.deepEqual(await texts(make("a", true), make("b", false)), ["schema Task due"], version);
    }
  });

  it("are compared when a schema gets one more part", async () => {
    const make = (t: string, ...more: object[]) => api(answer({ properties: { t: { allOf: [TASK, ...more] } } }), { schemas: { Task: task({ description: t }, { description: "A task" }) } });
    const texts = async (a: object, b: object) => (await changes(a, b)).filter((c) => c.text !== undefined).map((c) => c.subject);
    const more = { properties: { x: { type: "string" } } };
    assert.deepEqual(await texts(make("a"), make("a", more)), []);
    assert.deepEqual(await texts(make("a"), make("b", more)), ["schema Task due"]);
  });

  it("are compared however a schema is wrapped", async () => {
    const texts = async (was: object, is: object, more: object = { description: "A task" }) => {
      const make = (t: string, schema: object) => api(answer({ properties: { t: schema } }), { schemas: { Task: task({ description: t }, more) } });
      return (await changes(make("a", was), make("b", is))).filter((c) => c.text !== undefined).map((c) => `${c.subject}: ${c.text?.before} > ${c.text?.after}`).sort();
    };
    const due = "schema Task due: a > b";
    const x = { properties: { x: {} } };
    for (const [was, is] of [
      [{ allOf: [TASK], nullable: true }, { anyOf: [TASK, { type: "null" }] }],
      [{ oneOf: [TASK, x] }, { anyOf: [x, TASK] }],
      [TASK, { allOf: [TASK, x] }],
      [{ anyOf: [x, TASK] }, TASK],
    ] as const) assert.deepEqual(await texts(was, is), [due], JSON.stringify([was, is]));
    const at = "GET /tasks/{} response 200 application/json t";
    assert.deepEqual(await texts(TASK, { allOf: [TASK], description: "Who pays" }), [`${at}: A task > Who pays`, due]);
    // The shared description changed too
    const own = (t: string, schema: object) => api(answer({ properties: { t: schema } }), { schemas: { Task: { type: "object", description: t } } });
    assert.equal((await changes(own("A", TASK), own("B", { allOf: [TASK], description: "Who pays" }))).filter((c) => c.text !== undefined).length, 2);
    // A schema that gets one more part, or has parts itself, is still compared with itself
    const Base = { type: "object", description: "Base text", properties: { z: { type: "string" } } };
    const none = async (was: object, is: object, Task: object) => assert.deepEqual((await changes(api(answer({ properties: { t: was } }), { schemas: { Task, Base } }), api(answer({ properties: { t: is } }), { schemas: { Task, Base } }))).filter((c) => c.text !== undefined), []);
    const BASE = { $ref: "#/components/schemas/Base" };
    const order = { type: "object", description: "Order text", properties: { a: {} } };
    await none(order, { ...order, allOf: [BASE] }, {});
    await none({ type: "string", description: "Own" }, { description: "Own", allOf: [BASE] }, {});
    const inline = { description: "A task", allOf: [{ type: "object", properties: { y: {} } }] };
    await none(TASK, inline, { description: "A task", properties: { y: {} } });
    await none(inline, TASK, { description: "A task", properties: { y: {} } });
    await none(TASK, { allOf: [TASK] }, { description: "A task", allOf: [BASE, { properties: { y: {} } }] });
    // What is next to the members
    const map = (t: string, more: object) => api(answer({ type: "object", additionalProperties: { description: t }, ...more }), { schemas: { Task: task({}) } });
    assert.deepEqual((await changes(map("a", {}), map("b", { allOf: [TASK] }))).flatMap((c) => c.text ?? []), [{ before: "a", after: "b" }]);
  });

  it("don't follow references and wrappers in a circle", { timeout: 20_000 }, async () => {
    const A = { $ref: "#/components/schemas/A" };
    const circle = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i === 0 ? "A" : `A${i}`, { $ref: `#/components/schemas/${i + 1 === n ? "A" : `A${i + 1}`}` }]));
    const all: object[] = [{ A: { allOf: [A] } }, { A: { anyOf: [A, { type: "null" }] } }, { A: { allOf: [{ oneOf: [A] }] } }, { A: { type: "object" } }, { A: { description: "x", properties: { a: A }, allOf: [A] } }, circle(1), circle(2), circle(3), circle(7)];
    for (const was of all) for (const is of all) {
      const load = (schemas: object) => openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify(api(answer(A), { schemas })) }));
      diffApis(await load(was), await load(is), openapiPack, { descriptions: true });
    }
  });

  it("of members with other types aren't mixed up", async () => {
    const make = (...members: string[][]) => api(answer({ oneOf: members.map(([type, description]) => ({ type, description })) }));
    const found = await changes(make(["string", "A name"], ["integer", "A number"]), make(["boolean", "All"], ["string", "A name"], ["integer", "A whole number"]));
    assert.deepEqual(found.flatMap((c) => c.text ?? []), [{ before: "A number", after: "A whole number" }]);
  });

  it("next to a $ref count for headers, and for a schema on one side only", async () => {
    const header = (t: string) => api({ responses: { "200": { description: "ok", headers: { "X-A": { $ref: "#/components/headers/H", description: t } } } } }, { headers: { H: { schema: { type: "string" } } } });
    assert.equal((await told(header("a"), header("b"))).length, 1);
    const Plain = { schemas: { Plain: { type: "object" } } };
    const found = await changes(api(answer({ $ref: "#/components/schemas/Plain", properties: { x: { description: "a" } } }), Plain), api(answer({ type: "object", properties: { x: { description: "b" } } }), Plain));
    assert.equal(found.filter((c) => c.text !== undefined).length, 1);
  });

  it("added to a shared part of Swagger 2.0 are told once", async () => {
    const make = (more: object) => ({ swagger: "2.0", info: { title: "T", version: "1" }, paths: Object.fromEntries(["/a", "/b", "/c"].map((p) => [p, { post: { parameters: [{ $ref: "#/parameters/B" }], responses: { 400: { $ref: "#/responses/E" } } } }])), parameters: { B: { name: "b", in: "body", schema: { type: "object" }, ...more } }, responses: { E: { description: "", ...more } } });
    assert.equal((await changes(make({}), make({ description: "New" }))).length, 2);
  });

  it("are the same when query parameters become one form", async () => {
    const limit = (as: object) => api(as, {}, "3.2.0");
    const make = (t: string) => limit({ parameters: [{ name: "limit", in: "query", description: t, schema: { type: "integer" } }] });
    const form = (t: string) => limit({ parameters: [{ name: "q", in: "querystring", content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { limit: { type: "integer", description: t } } } } } }] });
    assert.deepEqual(await told(make("How many"), form("How many")), []);
    assert.equal((await told(make("How many"), form("At most"))).length, 1);
  });

  it("are found in the parameters of webhooks and callbacks, and in contentSchema", async () => {
    const make = (t: string) => {
      const sent = { post: { parameters: [{ name: "X-Sig", in: "header", description: t, schema: { type: "string", description: t } }], responses: {} } };
      return { ...api({ ...answer({ type: "string", contentSchema: { description: t } }), callbacks: { done: { "{$request.body#/url}": sent } } }), webhooks: { made: sent } };
    };
    assert.equal((await told(make("a"), make("b"))).length, 5);
  });

  it("are found in Swagger 2.0, with their place in the file", async () => {
    const make = (t: string) => ({ swagger: "2.0", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "ok", schema: { $ref: "#/definitions/A" } } } } } }, definitions: { A: { type: "object", properties: { x: { type: "string", description: t } } } } });
    const [found, ...others] = await changes(make("a"), make("b"));
    assert.equal(others.length, 0);
    assert.equal(found?.after?.pointer, "/definitions/A/properties/x/description");
  });
});
