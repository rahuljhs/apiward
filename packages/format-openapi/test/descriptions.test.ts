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
      'parameter Expand: The description of the schema of the shared parameter "Expand" changed from "c" to "z"',
      'parameter Expand: The description of the shared parameter "Expand" changed from "b" to "y"',
    ]);
  });

  it("of fields once, also when a schema refers to itself", async () => {
    const make = (text: string) => ({ ...api({ requestBody: { content: { "application/json": { schema: TASK } } }, ...answer({ type: "array", items: TASK }) }, { schemas: { Task: task({ description: text }) } }) });
    assert.deepEqual(await told(make("a"), make("b")), ['schema Task due: The description of property "due" of schema "Task" changed from "a" to "b"']);
  });

  it("of members of allOf, items and additional properties", async () => {
    const make = (t: string) => api(answer({ allOf: [TASK, { properties: { x: { type: "array", items: { description: t } }, y: { additionalProperties: { description: t } } } }] }), { schemas: { Task: task({}) } });
    assert.deepEqual((await told(make("a"), make("b"))).map((m) => m.split(": ")[0]).sort(), ["GET /tasks/{} 200 application/json x/[]", "GET /tasks/{} 200 application/json y/*"]);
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

  it("are found in Swagger 2.0, with their place in the file", async () => {
    const make = (t: string) => ({ swagger: "2.0", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "ok", schema: { $ref: "#/definitions/A" } } } } } }, definitions: { A: { type: "object", properties: { x: { type: "string", description: t } } } } });
    const [found, ...others] = await changes(make("a"), make("b"));
    assert.equal(others.length, 0);
    assert.equal(found?.after?.pointer, "/definitions/A/properties/x/description");
  });
});
