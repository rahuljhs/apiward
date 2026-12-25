import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost, type SeveritySetting } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

async function found(rule: string, api: object, files: Record<string, object> = {}, severity?: SeveritySetting): Promise<string[]> {
  const host = new MemoryHost(Object.fromEntries(Object.entries({ "a.json": { openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }, ...files }).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)])));
  const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], optional: ["agents"], ...(severity !== undefined ? { overrides: new Map([[`agents/${rule}`, severity]]) } : {}) });
  return issues.filter((i) => i.ruleId === `agents/${rule}`).map((i) => `${i.severity} ${i.location.pointer}: ${i.message}`);
}
const json = (schema: object, type = "application/json") => ({ content: { [type]: { schema } } });
const FIELDS = { type: "object", properties: { a: { type: "string" } } };

describe("agents/create-is-repeatable", () => {
  const RULE = "create-is-repeatable";
  const key = (more: object = { required: true }, name = "Idempotency-Key") => ({ name, in: "header", schema: { type: "string" }, ...more });
  const post = (more: object = {}, status = "201") => ({ paths: { "/a": { post: { responses: { [status]: { description: "" } }, ...more } } } });
  const NONE = "warn /paths/~1a/post: This creates something, and has no key such as a required `Idempotency-Key` header that makes it safe to repeat";

  it("wants a key where something is created", async () => {
    assert.deepEqual(await found(RULE, post()), [NONE]);
    assert.deepEqual(await found(RULE, post({ parameters: [key({ required: true }, "X-Request-ID")] })), [NONE]);
    assert.deepEqual(await found(RULE, { ...post(), openapi: undefined, swagger: "2.0" }), [NONE]);
  });
  it("leaves out searches, previews and other methods", async () => {
    assert.deepEqual(await found(RULE, post({}, "200")), []);
    assert.deepEqual(await found(RULE, { paths: { "/a": { put: { responses: { 201: { description: "" } } } } } }), []);
  });
  it("takes a required key of the operation, of its path, or in the body", async () => {
    for (const name of ["Idempotency-Key", "idempotency_key", "X-Idempotency-Key", "Repeatability-Request-ID"]) assert.deepEqual(await found(RULE, post({ parameters: [key({ required: true }, name)] })), [], name);
    const shared = { components: { parameters: { Key: key() } } };
    assert.deepEqual(await found(RULE, { ...post({ parameters: [{ $ref: "#/components/parameters/Key" }] }), ...shared }), []);
    const { paths } = post();
    assert.deepEqual(await found(RULE, { paths: { "/a": { ...paths["/a"], parameters: [key()] } } }), []);
    assert.deepEqual(await found(RULE, post({ requestBody: json({ allOf: [FIELDS, { required: ["clientToken"], properties: { clientToken: { type: "string" } } }] }) })), []);
  });
  it("takes a required key in a form, or in the body next to an optional header", async () => {
    const form = { required: ["idempotency_key"], properties: { idempotency_key: { type: "string" } } };
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data", "application/xml", "*/*"]) assert.deepEqual(await found(RULE, post({ requestBody: json(form, type) })), [], type);
    const old = { ...post({ consumes: ["multipart/form-data"], parameters: [{ name: "idempotency_key", in: "formData", type: "string", required: true }] }), openapi: undefined, swagger: "2.0" };
    assert.deepEqual(await found(RULE, old), []);
    assert.deepEqual(await found(RULE, post({ parameters: [key({})], requestBody: json({ required: ["clientToken"], properties: { clientToken: {} } }) })), []);
  });
  it("takes the key of the path, also when the operation has another one", async () => {
    const own = [{ name: "clientToken", in: "query", schema: { type: "string" } }];
    assert.deepEqual(await found(RULE, { paths: { "/a": { ...post({ parameters: own }).paths["/a"], parameters: [key()] } } }), []);
    assert.equal((await found(RULE, { paths: { "/a": { ...post({ parameters: [key({})] }).paths["/a"], parameters: [key()] } } })).length, 1, "the same one is replaced");
  });
  it("says nothing when a part can't be read", async () => {
    assert.deepEqual(await found(RULE, post({ parameters: [{ $ref: "https://example.com/common.json#/Key" }] })), []);
    assert.deepEqual(await found(RULE, post({ requestBody: { $ref: "https://example.com/common.json#/Body" } })), []);
  });
  it("says when the key can be left out", async () => {
    assert.match((await found(RULE, post({ parameters: [key({})] }))).join(), /"Idempotency-Key" makes this request safe to repeat, but it isn't required/);
    assert.match((await found(RULE, post({ requestBody: json({ properties: { idempotencyKey: {} } }) }))).join(), /The key in the body .* isn't required/);
  });
});

describe("agents/error-has-code", () => {
  const RULE = "error-has-code";
  const error = (schema: object, status = "409", type?: string) => ({ paths: { "/a": { get: { responses: { [status]: { description: "", ...json(schema, type) } } } } } });
  const props = (properties: object) => ({ type: "object", properties });

  it("wants a code or a type", async () => {
    const at = "/paths/~1a/get/responses/409/content/application~1json/schema";
    assert.deepEqual(await found(RULE, error(props({ message: {} }))), [`info ${at}: This error has no machine-readable \`code\` or \`type\` that says what went wrong`]);
    assert.equal((await found(RULE, error(props({ type: { const: "about:blank" }, title: {} }), "default", "application/problem+json"))).length, 1);
    assert.equal((await found(RULE, error({ type: "string" }, "5XX"))).length, 1);
    assert.equal((await found(RULE, error({ oneOf: [props({ code: {} }), props({ message: {} })] }))).length, 1);
  });
  it("finds it where APIs have it", async () => {
    for (const schema of [props({ code: {} }), props({ type: { type: "string", default: "about:blank" } }), props({ error_code: {} }), props({ error: props({ code: {} }) }), props({ errors: { type: "array", items: props({ code: {} }) } }), { allOf: [props({ message: {} }), props({ code: {} })] }, { oneOf: [props({ code: {} }), props({ type: {} })] }])
      assert.deepEqual(await found(RULE, error(schema)), [], JSON.stringify(schema));
  });
  it("finds it in a list that can be null, and in errors of OAuth 2.0", async () => {
    const list = { type: "array", items: props({ code: {} }) };
    for (const schema of [props({ errors: { anyOf: [list, { type: "null" }] } }), props({ errors: { allOf: [list] } }), props({ error: { type: "string", enum: ["invalid_request", "invalid_grant"] } }), props({ error: { type: "string" }, error_description: { type: "string" } }), list])
      assert.deepEqual(await found(RULE, error(schema)), [], JSON.stringify(schema));
    assert.equal((await found(RULE, error(props({ error: { type: "string" } })))).length, 1);
  });
  it("follows references to the values", async () => {
    const ref = { $ref: "#/components/schemas/V" };
    const report = async (properties: object, V: object) => (await found(RULE, { ...error(props(properties)), components: { schemas: { V } } })).length;
    const codes = { type: "string", enum: ["not_found", "conflict"] };
    assert.equal(await report({ error: ref }, codes), 0);
    assert.equal(await report({ error: { allOf: [ref] } }, codes), 0);
    assert.equal(await report({ type: ref }, { const: "about:blank" }), 1);
  });
  it("knows the media types of Swagger 2.0", async () => {
    const api = (more: object, own: object = {}) => ({ openapi: undefined, swagger: "2.0", ...more, paths: { "/a": { get: { ...own, responses: { 404: { description: "", schema: { type: "string" } } } } } } });
    assert.deepEqual(await found(RULE, api({ produces: ["text/plain"] })), []);
    assert.deepEqual(await found(RULE, api({ produces: ["application/json"] }, { produces: ["text/plain"] })), []);
    assert.equal((await found(RULE, api({ produces: ["application/json"] }))).length, 1);
    assert.equal((await found(RULE, api({}))).length, 1);
    const E = { $ref: "#/responses/E" };
    const shared = { openapi: undefined, swagger: "2.0", paths: Object.fromEntries([["/a", "text/plain"], ["/b", "application/json"]].map(([p, type]) => [p, { get: { produces: [type], responses: { 404: E } } }])), responses: { E: { description: "", schema: props({ message: {} }) } } };
    assert.equal((await found(RULE, shared)).length, 1);
  });
  it("takes a required property that lists its values, whatever its name is", async () => {
    const name = { type: "string", enum: ["INVALID_REQUEST"] };
    const details = { type: "array", items: props({ issue: { type: "string" } }) };
    assert.deepEqual(await found(RULE, error({ ...props({ name, message: {}, details }), required: ["name"] })), []);
    assert.deepEqual(await found(RULE, error({ allOf: [props({ name }), { required: ["name"] }] })), []);
    assert.deepEqual(await found(RULE, error({ ...props({ name: { $ref: "https://example.com/a.json#/N" } }), required: ["name"] })), [], "it can't be known");
    assert.deepEqual(await found(RULE, error(props({ error: { ...props({ reason: { const: "expired" } }), required: ["reason"] } }))), []);
    for (const schema of [props({ name }), { ...props({ name: { type: "string" } }), required: ["name"] }, { ...props({ status: { const: "error" } }), required: ["status"] }, { ...props({ status: { enum: ["success", "fail", "error"] } }), required: ["status"] }, { ...props({ status: { enum: [409] } }), required: ["status"] }, { ...props({ type: { const: "about:blank" } }), required: ["type"] }])
      assert.equal((await found(RULE, error(schema))).length, 1, JSON.stringify(schema));
  });
  it("reports a schema that several errors share once, at the schema", async () => {
    const Err = props({ message: {} });
    const { get } = error({ $ref: "#/components/schemas/Err" }).paths["/a"];
    const wrapped = { get: { responses: { 500: { description: "", ...json({ $ref: "#/components/schemas/Same" }) } } } };
    assert.deepEqual(await found(RULE, { paths: { "/a": { get }, "/b": { get }, "/c": wrapped }, components: { schemas: { Err, Same: { $ref: "#/components/schemas/Err" } } } }), ["info /components/schemas/Err: This error has no machine-readable `code` or `type` that says what went wrong"]);
  });
  it("says nothing about other answers, errors without JSON, and what it can't read", async () => {
    assert.deepEqual(await found(RULE, error(props({ message: {} }), "200")), []);
    assert.deepEqual(await found(RULE, error({ type: "string" }, "404", "text/html")), []);
    assert.deepEqual(await found(RULE, error({ $ref: "https://example.com/error.json" })), []);
    assert.deepEqual(await found(RULE, { paths: { "/a": { get: { responses: { 401: { description: "" } } } } } }), []);
  });
  it("reports a shared error once", async () => {
    const op = { responses: { 404: { $ref: "#/components/responses/E" }, 409: { $ref: "#/components/responses/E" } } };
    assert.equal((await found(RULE, { paths: { "/a": { get: op }, "/b": { get: op } }, components: { responses: { E: { description: "", ...json(props({ message: {} })) } } } })).length, 1);
  });
});

describe("agents/list-has-limit", () => {
  const RULE = "list-has-limit";
  const LIST = { type: "array", items: { type: "object" } };
  const get = (schema: object, parameters: object[] = [], more: object = {}) => ({ paths: { "/a": { get: { parameters, responses: { 200: { description: "", ...json(schema) } }, ...more } } } });
  const limit = (schema: object, name = "limit") => ({ name, in: "query", schema: { type: "integer", ...schema } });

  it("wants a limit for a list, also inside a page", async () => {
    const message = ["info /paths/~1a/get: This answers with a list, and has no `limit` parameter or `maxItems`"];
    assert.deepEqual(await found(RULE, get(LIST)), message);
    assert.deepEqual(await found(RULE, get({ type: "object", properties: { data: LIST, next: { type: "string" } } })), message);
  });
  it("wants a maximum for the parameter", async () => {
    assert.deepEqual(await found(RULE, get(LIST, [limit({})])), ['info /paths/~1a/get/parameters/0: "limit" has no `maximum`, so an agent can ask for any number']);
    for (const name of ["limit", "page_size", "perPage", "page[limit]", "$top"]) assert.deepEqual(await found(RULE, get(LIST, [limit({ maximum: 100 }, name)])), [], name);
  });
  it("looks at every parameter that can be the limit", async () => {
    const count = { name: "$count", in: "query", schema: { type: "boolean" } };
    assert.deepEqual(await found(RULE, get(LIST, [count, limit({ maximum: 100 }, "$top")])), []);
    assert.deepEqual(await found(RULE, get(LIST, [limit({}, "size"), limit({ maximum: 100 })])), []);
    assert.match((await found(RULE, get(LIST, [count]))).join(), /has no `limit` parameter/);
    const api = get(LIST, [count]);
    assert.deepEqual(await found(RULE, { paths: { "/a": { ...api.paths["/a"], parameters: [limit({ maximum: 100 })] } } }), []);
    assert.match((await found(RULE, get(LIST, [{ name: "size", in: "query", schema: { type: "string", enum: ["S", "M"] } }]))).join(), /has no `limit` parameter/);
    assert.deepEqual(await found(RULE, get(LIST, [limit({ enum: [10, 50] })])), []);
    assert.deepEqual(await found(RULE, get(LIST, [{ $ref: "https://example.com/common.json#/Limit" }])), []);
  });
  it("leaves out short lists and answers that only have a list among other things", async () => {
    assert.deepEqual(await found(RULE, get({ ...LIST, maxItems: 7 })), []);
    assert.deepEqual(await found(RULE, get({ type: "object", properties: { title: {}, tags: LIST } })), []);
    assert.deepEqual(await found(RULE, { paths: { "/a": { post: { responses: { 200: { description: "", ...json(LIST) } } } } } }), []);
  });
  it("reads Swagger 2.0", async () => {
    const api = (more: object) => ({ openapi: undefined, swagger: "2.0", paths: { "/a": { get: { parameters: [{ name: "limit", in: "query", type: "integer", ...more }], responses: { 200: { description: "", schema: LIST } } } } } });
    assert.equal((await found(RULE, api({}))).length, 1);
    assert.deepEqual(await found(RULE, api({ maximum: 50 })), []);
  });
});

describe("agents/list-has-limit, for lists with the name of the path", () => {
  const list = { type: "array", items: { type: "object" } };
  const get = (path: string, schema: object, more: object = {}) => found("list-has-limit", { paths: { [path]: { get: { responses: { 200: { description: "", ...json(schema) } } } } }, ...more });
  const of = (name: string, schema: object = list) => ({ type: "object", properties: { [name]: schema } });

  it("finds them", async () => {
    for (const [path, name] of [["/v2/locations", "locations"], ["/order-items/", "orderItems"], ["/users/{id}/orders", "orders"], ["/Messages.json", "messages"]] as const) assert.equal((await get(path, of(name))).length, 1, path);
    const schemas = { Page: { allOf: [{ type: "object" }, of("locations")] } };
    assert.equal((await get("/locations", { $ref: "#/components/schemas/Page" }, { components: { schemas } })).length, 1);
  });
  it("compares with every path that leads to the operation", async () => {
    const item = { get: { responses: { 200: { description: "", ...json(of("locations")) } } } };
    const ref = { $ref: "#/components/pathItems/L" };
    assert.equal((await found("list-has-limit", { paths: { "/places": ref, "/locations": ref }, components: { pathItems: { L: item } } })).length, 1);
  });
  it("ignores what is next to a reference before OpenAPI 3.1", async () => {
    const schema = { $ref: "#/components/schemas/P", ...of("locations") };
    const more = { components: { schemas: { P: { type: "object" } } } };
    assert.equal((await get("/locations", schema, more)).length, 1);
    assert.deepEqual(await get("/locations", schema, { ...more, openapi: "3.0.3" }), []);
    assert.equal((await get("/locations", { $ref: "#/components/schemas/P" }, { openapi: "3.0.3", components: { schemas: { P: of("locations") } } })).length, 1);
    assert.equal((await get("/locations", { allOf: [of("locations"), { $ref: "https://example.com/a.json" }] }, { openapi: "3.0.3" })).length, 1);
  });
  it("takes the only list of an answer with pages, whatever its name", async () => {
    const paged = (properties: object, more: object = {}, name = "page") => ({ paths: { "/orgs/{org}/hosted-runners": { get: { parameters: [{ name, in: "query", schema: { type: "integer" } }], responses: { 200: { description: "", ...json({ type: "object", properties, ...more }) } } } } } });
    const all = async (api: object) => (await Promise.all(["list-has-limit", "page-says-more", "list-can-be-narrowed"].map((r) => found(r, api, {}, "info")))).map((f) => f.length);
    const texts = { type: "array", items: { type: "string" } };
    assert.deepEqual(await all(paged({ hosted_runners: list })), [1, 1, 1]);
    for (const properties of [{ runners: list }, { names: texts }, { runners: list, errors: list, warnings: texts }]) assert.deepEqual(await all(paged(properties)), [1, 1, 1], JSON.stringify(properties));
    assert.deepEqual(await all(paged({}, { allOf: [of("runners"), of("runners", { type: "array", description: "Newest first" })] })), [1, 1, 1]);
    // Which of two is meant, and what is in another file, isn't known
    for (const api of [paged({ commits: list, files: list }), paged({ runners: list, other: { $ref: "https://example.com/a.json" } }), paged({ runners: list }, { allOf: [{ $ref: "https://example.com/a.json" }] }), paged({ errors: list }), paged({ result: { type: "object", properties: { rows_found: list, next: {} } }, messages: list }), paged({ runners: list, id: {} }), paged({ runners: list }, {}, "id")]) assert.deepEqual(await all(api), [0, 0, 0], JSON.stringify(api));
    assert.deepEqual(await all(paged({ runners: list, links: list })), [1, 0, 1], "links lead to the next page");
    assert.deepEqual(await found("list-has-limit", paged({ runners: { ...list, maxItems: 10 } })), []);
  });
  it("leaves out other lists, short ones and single things", async () => {
    assert.deepEqual(await get("/app", of("events")), []);
    assert.deepEqual(await get("/locations/{locations}", of("locations")), []);
    assert.deepEqual(await get("/locations", of("locations", { ...list, maxItems: 10 })), []);
    assert.deepEqual(await get("/locations", of("locations", { type: "string" })), []);
  });
});

describe("agents/body-refuses-unknown", () => {
  const RULE = "body-refuses-unknown";
  const post = (schema: object, more: object = {}) => ({ paths: { "/a": { post: { requestBody: json(schema), responses: {} } }, "/b": { put: { requestBody: json(schema), responses: {} } } }, ...more });
  const New = { components: { schemas: { New: FIELDS, Closed: { ...FIELDS, additionalProperties: false } } } };

  it("reports the schema, once", async () => {
    assert.deepEqual(await found(RULE, post({ $ref: "#/components/schemas/New" }, New)), ["info /components/schemas/New: This request body doesn't refuse unknown fields"]);
    assert.equal((await found(RULE, post({ ...FIELDS, additionalProperties: true }))).length, 2);
  });
  it("takes additionalProperties, and unevaluatedProperties where it exists", async () => {
    assert.deepEqual(await found(RULE, post({ $ref: "#/components/schemas/Closed" }, New)), []);
    const beside = { $ref: "#/components/schemas/New", unevaluatedProperties: false };
    assert.deepEqual(await found(RULE, post(beside, New)), []);
    assert.equal((await found(RULE, { ...post(beside, New), openapi: "3.0.3" })).length, 1);
    assert.deepEqual(await found(RULE, post({ oneOf: [{ $ref: "#/components/schemas/Closed" }, { ...FIELDS, unevaluatedProperties: false }] }, New)), []);
  });
  it("looks at forms like at JSON, and not at other bodies", async () => {
    const form = (type: string) => found(RULE, { paths: { "/a": { post: { requestBody: json(FIELDS, type), responses: {} } } } });
    for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) assert.equal((await form(type)).length, 1, type);
    assert.deepEqual(await form("application/xml"), []);
  });
  it("sees what a schema on the way says", async () => {
    const schemas = { New: { $ref: "#/components/schemas/Task", unevaluatedProperties: false }, Task: FIELDS };
    assert.deepEqual(await found(RULE, post({ $ref: "#/components/schemas/New" }, { components: { schemas } })), []);
  });
  it("leaves out allOf where nothing could close it", async () => {
    const all = { allOf: [{ $ref: "#/components/schemas/New" }, { properties: { b: {} } }] };
    assert.deepEqual(await found(RULE, { ...post(all, New), openapi: "3.0.3" }), []);
    assert.equal((await found(RULE, post(all, New))).length, 2);
    assert.deepEqual(await found(RULE, { ...post({ oneOf: [all] }, New), openapi: "3.0.3" }), []);
    assert.equal((await found(RULE, { ...post({ oneOf: [all, FIELDS] }, New), openapi: "3.0.3" })).length, 2);
  });
  it("leaves out maps, bodies without described fields, and what it can't read", async () => {
    for (const schema of [{ ...FIELDS, additionalProperties: { type: "string" } }, { type: "object" }, { type: "array", items: FIELDS }, { allOf: [FIELDS, { $ref: "https://example.com/a.json" }] }]) assert.deepEqual(await found(RULE, post(schema)), [], JSON.stringify(schema));
  });
  it("reads the media types of requests for a body in another Swagger 2.0 file", async () => {
    const api = (consumes: string, produces: string) => ({ openapi: undefined, swagger: "2.0", consumes: [consumes], produces: [produces], paths: { "/a": { post: { parameters: [{ $ref: "common.json#/Body" }], responses: {} } } } });
    const files = { "common.json": { Body: { name: "b", in: "body", schema: FIELDS } } };
    assert.equal((await found(RULE, api("application/json", "text/csv"), files)).length, 1);
    assert.deepEqual(await found(RULE, api("application/xml", "application/json"), files), []);
  });
  it("reads Swagger 2.0", async () => {
    assert.equal((await found(RULE, { openapi: undefined, swagger: "2.0", paths: { "/a": { post: { parameters: [{ name: "b", in: "body", schema: FIELDS }], responses: {} } } } })).length, 1);
  });
});

describe("agents/argument-has-simple-name", () => {
  const RULE = "argument-has-simple-name";
  const names = async (api: object, files?: Record<string, object>) => (await found(RULE, api, files)).map((m) => /"(.*)" has other/.exec(m)?.[1]).sort();
  const put = (schema: object, more: object = {}, type?: string) => ({ paths: { "/a": { put: { requestBody: json(schema, type), responses: {} } } }, ...more });
  const query = (name: string, where = "query") => ({ name, in: where, schema: {} });

  it("reports query and path parameters, but not headers and cookies", async () => {
    const parameters = [query("filter[name]"), query("$top"), query("page_size"), query("Idempotency-Key", "header"), query("a-b", "cookie")];
    const api = { paths: { "/a/{order-id}": { parameters: [query("order-id", "path")], get: { parameters, responses: {} }, put: { responses: {} } } } };
    assert.deepEqual(await names(api), ["$top", "filter[name]", "order-id"]);
    assert.deepEqual(await found(RULE, { paths: { "/a": { get: { parameters: [query("$top")], responses: {} } } } }), [`info /paths/~1a/get/parameters/0: "$top" has other characters than letters, digits and '_', and not every model can write such a name for an argument`]);
  });
  it("reports fields of parameters that are objects", async () => {
    const schema = { type: "object", properties: { "created-at": {} } };
    const of = (parameter: object, openapi = "3.1.0") => names({ openapi, paths: { "/a": { get: { parameters: [parameter], responses: {} } } } });
    assert.deepEqual(await of({ name: "filter", in: "query", style: "deepObject", schema }), ["created-at"]);
    assert.deepEqual(await of({ name: "filter", in: "query", ...json(schema) }), ["created-at"]);
    assert.deepEqual(await of({ name: "the-query", in: "querystring", ...json(schema, "application/x-www-form-urlencoded") }, "3.2.0"), ["created-at"]);
    assert.deepEqual(await of({ name: "X-Filter", in: "header", schema }), []);
  });
  it("reports fields that only some bodies have", async () => {
    const field = (name: string) => ({ properties: { [name]: {} } });
    const api = put({ if: field("not-this"), then: field("a-1"), else: field("a-2"), dependentSchemas: { b: field("a-3") }, patternProperties: { "^x": field("a-4") } });
    assert.deepEqual(await names(api), ["a-1", "a-2", "a-3", "a-4"]);
    assert.deepEqual(await names({ ...api, openapi: "3.0.3" }), []);
  });
  it("reports a shared parameter once", async () => {
    const get = { parameters: [{ $ref: "#/components/parameters/Top" }], responses: {} };
    assert.deepEqual(await names({ paths: { "/a": { get }, "/b": { get } }, components: { parameters: { Top: query("$top") } } }), ["$top"]);
  });
  it("reports fields of bodies, wherever they are in it", async () => {
    const S = { properties: { "s-1": {}, self: { $ref: "#/components/schemas/S" } } };
    const schema = { properties: { "a.b": {}, ok_1: { type: "array", items: { properties: { "c d": {} } } }, map: { additionalProperties: { properties: { "e-f": {} } } } }, allOf: [{ $ref: "#/components/schemas/S" }], oneOf: [{ properties: { "g:h": {} } }] };
    assert.deepEqual(await names(put(schema, { components: { schemas: { S } } })), ["a.b", "c d", "e-f", "g:h", "s-1"]);
    assert.deepEqual(await names(put({ properties: { "a.b": {} } }, {}, "multipart/form-data")), ["a.b"]);
  });
  it("leaves out fields that are only in answers, answers, and what it can't read", async () => {
    assert.deepEqual(await names(put({ properties: { "a.b": { readOnly: true }, "c.d": { $ref: "#/components/schemas/Id" } } }, { components: { schemas: { Id: { readOnly: true } } } })), []);
    assert.deepEqual(await names({ paths: { "/a": { get: { responses: { 200: { description: "", ...json({ properties: { "a.b": {} } }) } } } } } }), []);
    assert.deepEqual(await names(put({ $ref: "https://example.com/a.json" })), []);
  });
  it("ignores what is next to a reference before OpenAPI 3.1", async () => {
    const api = put({ $ref: "#/components/schemas/S", properties: { "a.b": {} } }, { components: { schemas: { S: FIELDS } } });
    assert.deepEqual(await names(api), ["a.b"]);
    assert.deepEqual(await names({ ...api, openapi: "3.0.3" }), []);
    const chain = put({ $ref: "#/components/schemas/A" }, { components: { schemas: { A: { $ref: "#/components/schemas/B", properties: { "order.key": {} } }, B: FIELDS } } });
    assert.deepEqual(await names(chain), ["order.key"]);
  });
  it("reads Swagger 2.0", async () => {
    const parameters = [{ name: "a-b", in: "formData", type: "string" }];
    const body = [{ name: "the-body", in: "body", schema: { properties: { "c-d": {} } } }];
    assert.deepEqual(await names({ openapi: undefined, swagger: "2.0", paths: { "/a": { post: { parameters, responses: {} }, put: { parameters: body, responses: {} } } } }), ["a-b", "c-d"]);
  });
});

describe("agents/page-says-more", () => {
  const RULE = "page-says-more";
  const LIST = { type: "array", items: { type: "object" } };
  const at = (name: string, schema: object = { type: "string" }) => ({ name, in: "query", schema });
  const get = (schema: object, parameters: object[] = [at("cursor")], more: object = {}) => ({ paths: { "/a": { get: { parameters, responses: { 200: { description: "", ...json(schema), ...more } } } } } });
  const page = (more: object) => ({ type: "object", properties: { data: LIST, ...more } });
  const MESSAGE = ["info /paths/~1a/get: This answers with a page of a list, and nothing in the answer says whether there is more"];

  it("wants a sign that there is more", async () => {
    for (const name of ["cursor", "page", "offset", "starting_after", "page_token", "page[number]", "$skip"]) assert.deepEqual(await found(RULE, get(LIST, [at(name)])), MESSAGE, name);
    assert.deepEqual(await found(RULE, get(page({ object: { type: "string" } }))), MESSAGE);
    assert.deepEqual(await found(RULE, get(page({ meta: { type: "object", properties: { request_id: {} } } }))), MESSAGE);
  });
  it("takes one in the answer, one level down, or in a header", async () => {
    for (const name of ["next", "next_cursor", "hasMore", "total", "totalCount", "links", "_links", "count", "isLastPage"]) assert.deepEqual(await found(RULE, get(page({ [name]: {} }))), [], name);
    for (const name of ["meta", "pagination", "page_info"]) assert.deepEqual(await found(RULE, get(page({ [name]: { type: "object", properties: { total: {} } } }))), [], name);
    for (const name of ["Link", "X-Total-Count", "X-Next-Page", "X-WP-Total", "X-WP-TotalPages", "X-Pagination-Total-Count"]) assert.deepEqual(await found(RULE, get(LIST, undefined, { headers: { [name]: { schema: { type: "string" } } } })), [], name);
    assert.deepEqual(await found(RULE, get(LIST, undefined, { headers: { "X-RateLimit-Remaining": { schema: { type: "integer" } } } })), MESSAGE, "that is about requests");
    const schemas = { Page: { type: "object", properties: { has_more: { type: "boolean" } } } };
    assert.deepEqual(await found(RULE, { ...get({ allOf: [{ $ref: "#/components/schemas/Page" }, page({})] }), components: { schemas } }), []);
  });
  it("doesn't take a sum or a date for one", async () => {
    for (const name of ["totalAmount", "nextPaymentDate", "remainingBalance", "subtotal", "grandTotal", "totalSales", "total_tax", "totalFees", "context", "totalDiscount", "orderTotal"]) assert.deepEqual(await found(RULE, get(page({ [name]: {} }))), MESSAGE, name);
    for (const name of ["totalOrders", "total_items", "itemsTotal", "remaining", "remaining_count", "nextPageUri", "@odata.nextLink", "endCursor", "nextpagetoken", "totalResults", "totalOrderCount", "totalUsersCount", "estimatedTotal"]) assert.deepEqual(await found(RULE, get(page({ [name]: {} }))), [], name);
  });
  it("leaves out what isn't a page of a list, and what can't be read", async () => {
    assert.deepEqual(await found(RULE, get(LIST, [at("limit")])), []);
    assert.deepEqual(await found(RULE, get({ type: "object", properties: { id: {}, output: LIST } }, [at("starting_after")])), [], "a stream");
    assert.deepEqual(await found(RULE, get(LIST, [at("after", { type: "string", format: "date-time" })])), []);
    assert.deepEqual(await found(RULE, get(page({ meta: { type: "object" } }))), [], "nothing says what is in it");
    assert.deepEqual(await found(RULE, get({ allOf: [page({}), { $ref: "https://example.com/common.json#/Page" }] })), []);
  });
  it("reads Swagger 2.0", async () => {
    const api = (headers: object) => ({ openapi: undefined, swagger: "2.0", paths: { "/a": { get: { parameters: [{ name: "page", in: "query", type: "integer" }], responses: { 200: { description: "", schema: LIST, headers } } } } } });
    assert.deepEqual(await found(RULE, api({})), MESSAGE);
    assert.deepEqual(await found(RULE, api({ Link: { type: "string" } })), []);
  });
});

describe("agents/money-has-currency and agents/money-is-exact", () => {
  const [CURRENCY, EXACT] = ["money-has-currency", "money-is-exact"];
  const props = (properties: object) => ({ type: "object", properties });
  const api = (schema: object, more: object = {}) => ({ paths: { "/a": { get: { responses: { 200: { description: "", ...json(schema) } } } } }, ...more });
  const names = async (rule: string, a: object) => (await found(rule, a)).map((m) => /"(.*?)"/.exec(m)?.[1]);
  const number = { type: "number" };

  it("wants a currency next to an amount, around it or in its description", async () => {
    assert.deepEqual(await found(CURRENCY, api(props({ price: number }))), ['info /paths/~1a/get/responses/200/content/application~1json/schema/properties/price: Nothing says which currency "price" is in']);
    assert.deepEqual(await names(CURRENCY, api(props({ unitPrice: { type: "integer" }, total_amount: { type: "string" }, fee: { type: ["number", "null"] } }))), ["unitPrice", "total_amount", "fee"]);
    for (const key of ["currency", "currencyCode", "price_currency"]) assert.deepEqual(await found(CURRENCY, api(props({ price: number, [key]: { type: "string" } }))), [], key);
    for (const description of ["In euro cents", "The price in USD", "In the smallest currency unit", "Costs in €", "Price in SGD", "In Swiss francs"]) assert.deepEqual(await found(CURRENCY, api(props({ price: { ...number, description } }))), [], description);
    // A price in the API of a language model, and points that limit how much is asked for
    assert.deepEqual(await names(CURRENCY, api(props({ cost: { ...number, description: "Total token cost of the request" }, fee: { ...number, description: "The point cost of the query" }, price: { ...number, description: "The price as a floating point amount" }, amount: { ...number, description: "The price point amount" }, concurrency: { type: "integer" } }))), ["cost", "price", "amount"]);
    assert.deepEqual(await found(CURRENCY, api(props({ currency: {}, lines: { type: "array", items: props({ price: number }) } }))), []);
    assert.deepEqual(await found(CURRENCY, api({ allOf: [props({ currency: {} }), props({ price: number })] })), []);
  });
  it("says nothing about the currency when a part can't be read", async () => {
    const all = { allOf: [{ $ref: "https://example.com/common.json#/Money" }, props({ price: number })] };
    assert.deepEqual([await found(CURRENCY, api(all)), await names(EXACT, api(all))], [[], ["price"]]);
  });
  it("finds money whose name or description also has something else", async () => {
    const all = props({ storage_cost: number, token_price: number, price: { ...number, description: "Price including 19% VAT" }, fee: { ...number, description: "You earn points for it" } });
    for (const rule of [CURRENCY, EXACT]) assert.deepEqual(await names(rule, api(all)), ["storage_cost", "token_price", "price", "fee"], rule);
  });
  it("wants a type that holds every amount", async () => {
    const all = props({ price: number, cost: { type: ["number", "null"] }, fee: { type: "integer" }, balance: { type: "string" }, currency: {} });
    assert.deepEqual(await names(EXACT, api(all)), ["price", "cost"]);
    assert.deepEqual(await names(EXACT, { paths: { "/a": { post: { requestBody: json(props({ amount: number })), responses: {} } } } }), ["amount"]);
  });
  it("leaves out what isn't money", async () => {
    const all = props({ space_amount: number, keepLastAmount: number, days_since_low_balance: number, pointsBalance: number, coffee: number, total: number, price: { type: "object" }, balance: { ...number, description: "Loyalty points" }, cost: { type: "string", enum: ["low", "high"] }, fee: { ...number, description: "The fee in percent" } });
    assert.deepEqual([await found(CURRENCY, api(all)), await found(EXACT, api(all))], [[], []]);
  });
  it("looks inside query parameters that are lists or objects", async () => {
    const get = (parameters: object[], shared: object[] = []) => ({ paths: { "/a": { parameters: shared, get: { parameters, responses: {} } } } });
    const lines = { name: "lines", in: "query", schema: { type: "array", items: props({ unitAmount: { type: "integer" } }) } };
    const refund = { name: "refund", in: "query", style: "deepObject", schema: props({ amount: { type: "integer" } }) };
    const filter = { name: "filter", in: "query", content: { "application/json": { schema: props({ min: props({ price: number }) }) } } };
    const minPrice = { name: "minPrice", in: "query", content: { "application/json": { schema: number } } };
    const currency = { name: "currency", in: "query", schema: { type: "string" } };
    assert.deepEqual((await names(CURRENCY, get([lines, refund, filter, minPrice]))).sort(), ["amount", "minPrice", "price", "unitAmount"]);
    assert.deepEqual(await names(CURRENCY, get([], [lines])), ["unitAmount"]);
    for (const a of [get([lines, refund, filter, currency]), get([lines], [currency]), get([currency], [lines]), get([{ ...lines, in: "header" }]), get([{ ...lines, description: "Amounts are in euro cents" }])]) assert.deepEqual(await names(CURRENCY, a), []);
    assert.deepEqual(await names(CURRENCY, get([{ ...refund, schema: props({ amount: number, currency: {} }) }])), []);
    assert.deepEqual(await names(EXACT, get([filter, minPrice])), [], "a filter isn't added up");
  });
  it("takes a text named price for the ID of one, unless something says that it is an amount", async () => {
    const text = { type: "string" };
    for (const price of [text, { ...text, description: "The ID of the price object" }, { ...text, description: "Identifier of a price", example: "1" }, { ...text, format: "uuid" }, { ...text, example: "price_1Mo" }]) assert.deepEqual(await found(CURRENCY, api(props({ price, default_price: price }))), [], JSON.stringify(price));
    for (const price of [{ ...text, description: "What it costs" }, { ...text, pattern: "^\\d+$" }, { ...text, format: "decimal" }, { ...text, example: "12.50" }, { ...text, examples: ["-1.00"] }]) assert.deepEqual(await names(CURRENCY, api(props({ price }))), ["price"], JSON.stringify(price));
  });
  it("doesn't take it for an ID if it can be a number", async () => {
    for (const price of [{ anyOf: [number, { type: "string" }] }, { type: ["number", "string"] }]) assert.deepEqual(await names(CURRENCY, api(props({ price }))), ["price"], JSON.stringify(price));
    assert.deepEqual(await found(CURRENCY, api(props({ price: { type: ["string", "null"] } }))), []);
  });
  it("knows subtotals, and words after the noun", async () => {
    const all = ["subtotal", "sub_total", "unitPriceNet", "amountDue", "price_max", "balanceAfter", "amount_paid", "orderSubtotal", "cartSubTotal"];
    assert.deepEqual(await names(CURRENCY, api(props(Object.fromEntries(all.map((k) => [k, number]))))), all);
    assert.deepEqual(await names(EXACT, api(props({ total: number, tax: number, max: number, paid: number, price_id: number }))), []);
  });
  it("wants a currency for query parameters too", async () => {
    const query = (name: string, more: object = {}, schema: object = number) => ({ name, in: "query", schema, ...more });
    const op = (...parameters: object[]) => ({ paths: { "/a": { get: { parameters, responses: {} } } } });
    assert.deepEqual(await found(CURRENCY, op(query("minAmount"), query("limit"))), ['info /paths/~1a/get/parameters/0: Nothing says which currency "minAmount" is in']);
    assert.deepEqual(await names(CURRENCY, op(query("price_max"), { ...query("amount"), in: "header" })), ["price_max"]);
    assert.deepEqual(await found(EXACT, op(query("minAmount"))), [], "a filter isn't added up");
    for (const all of [[query("minAmount"), query("currency")], [query("minAmount", { description: "In cents" })], [query("minAmount", {}, { ...number, description: "In EUR" })], [query("price", { description: "The ID of a price" }, { type: "string" })], [query("price", { description: "Filter for those that contain this recurring price ID." }, { type: "string" })], [query("minAmount"), { $ref: "https://example.com/c.json#/P" }]]) assert.deepEqual(await found(CURRENCY, op(...all)), [], JSON.stringify(all));
    const text = { type: "string" };
    for (const more of [{ description: "Highest price" }, { example: "12.50" }, { examples: { one: { value: "9.99" } } }]) assert.deepEqual(await names(CURRENCY, op(query("maxPrice", more, text))), ["maxPrice"], JSON.stringify(more));
    assert.deepEqual(await found(CURRENCY, op(query("price", {}, text))), []);
    const own = query("minAmount", { description: "In cents" });
    const shared = (...ops: object[]) => ({ paths: { "/a": { parameters: [query("minAmount")], ...Object.fromEntries(ops.map((o, i) => [["get", "delete"][i], { responses: {}, ...o }])) } } });
    assert.deepEqual(await found(CURRENCY, shared({ parameters: [own] })), [], "its own counts instead");
    assert.equal((await found(CURRENCY, shared({ parameters: [own] }, {}))).length, 1);
    const old = { openapi: undefined, swagger: "2.0", paths: { "/a": { get: { parameters: [{ name: "minAmount", in: "query", type: "number" }], responses: {} } } } };
    assert.deepEqual(await names(CURRENCY, old), ["minAmount"]);
  });
  it("reports a shared schema once, if one of its places has no currency", async () => {
    const Item = props({ price: number, parent: { $ref: "#/components/schemas/Item" } });
    const ref = { $ref: "#/components/schemas/Item" };
    const more = { components: { schemas: { Item } } };
    assert.deepEqual(await found(CURRENCY, api(props({ currency: {}, item: ref }), more)), []);
    assert.deepEqual((await found(CURRENCY, api({ oneOf: [props({ currency: {}, item: ref }), props({ item: ref, other: ref })] }, more))).length, 1);
    assert.equal((await found(EXACT, api(props({ a: ref, b: ref }), more))).length, 1);
  });
});

describe("agents/quantity-has-unit", () => {
  const props = (properties: object) => ({ type: "object", properties });
  const names = async (a: object) => (await found("quantity-has-unit", a)).map((m) => /"(.*?)"/.exec(m)?.[1]);
  const inAnswer = (properties: object) => names({ paths: { "/a": { get: { responses: { 200: { description: "", ...json(props(properties)) } } } } } });
  const inQuery = (...parameters: object[]) => names({ paths: { "/a": { get: { parameters, responses: {} } } } });
  const [number, integer] = [{ type: "number" }, { type: "integer" }];

  it("wants a unit for a number that measures something", async () => {
    assert.deepEqual(await inAnswer({ duration: { ...number, description: "Time spent delivering." }, max_timeout: integer, cacheTtl: { type: ["integer", "null"] }, distance: { ...number, maximum: 5000 } }), ["duration", "max_timeout", "cacheTtl", "distance"]);
    assert.deepEqual(await inQuery({ name: "timeout", in: "query", description: "Timeout for the operation", schema: integer }, { name: "X-Timeout", in: "header", schema: integer }, { name: "opts", in: "query", schema: props({ interval: integer }) }), ["timeout", "X-Timeout", "interval"]);
  });
  it("finds the unit in the name, the description, or next to it", async () => {
    assert.deepEqual(await inAnswer({ timeout_ms: integer, durationSeconds: integer, weightKg: number, weight_in_grams: number }), []);
    for (const description of ["In seconds", "How long it took (ms)", "Kilometres from here", "Weight in lbs.", "In g", "Days until it ends", "Timeout in µs", "Duration (us)", "Defaults to 500ms", "Default is 30s", "Duration in min", "The number of billing cycles the subscription will be paused", "How many periods it lasts", "Count of retries", "How long to pause. Maximum number of cycles", "Duration as the number of cycles"]) assert.deepEqual(await inAnswer({ distance: { ...number, description } }), [], description);
    assert.deepEqual(await inAnswer({ weight: number, weight_unit: { type: "string" } }), []);
    for (const description of ["Shipping weight for US orders", "Contact us to raise this", "Weight of the parcel, from 0 to 5000", "From 0 to 1000", "Used for a number of reasons", "Accepts any number of formats", "Time to wait before the number of retries is reset", "Weight of the parcel, used to work out the number of boxes"]) assert.deepEqual(await inAnswer({ weight: { ...number, description } }), ["weight"], description);
    for (const other of ["unit_price", "units_sold", "businessUnit", "organizational_unit"]) assert.deepEqual(await inAnswer({ weight: number, [other]: {} }), ["weight"], other);
    for (const unit of ["weightUnit", "uom", "unit_of_measure", "units"]) assert.deepEqual(await inAnswer({ weight: number, [unit]: {} }), [], unit);
    assert.deepEqual(await inAnswer({ unit: { type: "string" }, parcel: props({ weight: number }) }), []);
    assert.deepEqual(await inAnswer({ timeout: { type: "integer", oneOf: [{ title: "ONE_MINUTE", const: 60 }] } }), []);
    assert.deepEqual(await inQuery({ name: "distance", in: "query", schema: number }, { name: "unit", in: "query", schema: { type: "string" } }), []);
    assert.deepEqual(await inQuery({ name: "timeout", in: "query", description: "In seconds", schema: integer }), []);
  });
  it("leaves out texts, factors and names that mostly count", async () => {
    assert.deepEqual(await inAnswer({ duration: { type: "string", format: "duration" }, quantity: integer, length: integer, depth: integer, temperature: number }), []);
    for (const more of [{ maximum: 1 }, { maximum: 100 }, { description: "Relative weight of this rule" }, { description: "In the range 1-100." }]) assert.deepEqual(await inAnswer({ weight: { ...number, ...more }, volume: { ...number, ...more } }), [], JSON.stringify(more));
    assert.deepEqual(await inAnswer({ frequency: { type: "string" }, interval: integer }), []);
  });
  it("checks width and height only for what has a weight or a depth", async () => {
    assert.deepEqual(await inAnswer({ width: integer, height: integer, screen_width: integer, color_depth: integer }), []);
    assert.deepEqual(await inAnswer({ width: number, height: number, depth: number }), ["width", "height"]);
    assert.deepEqual(await inAnswer({ box_width: number, box_weight: number }), ["box_width", "box_weight"]);
  });
});

describe("agents/list-can-be-narrowed", () => {
  const list = json({ type: "object", properties: { data: { type: "array", items: { type: "object" } } } });
  const api = (...names: (string | object)[]) => ({ paths: { "/a": { get: { parameters: names.map((n) => (typeof n === "string" ? { name: n, in: "query", schema: { type: "string" } } : n)), responses: { 200: { description: "", ...list } } } } } });
  const narrowed = async (a: object) => (await found("list-can-be-narrowed", a, {}, "info")).map((m) => m.replace(/^.*?: /, ""));
  it("is off by default", async () => assert.deepEqual(await found("list-can-be-narrowed", api("cursor")), []));
  it("reports a list with pages and nothing to find something in it", async () => {
    for (const names of [["cursor"], ["page", "per_page", "sort", "order"], ["offset", "limit", "fields", "expand[]", "include_total"]]) assert.deepEqual(await narrowed(api(...names)), ["This list has pages, and no parameter to find something in it"], names.join());
  });
  it("counts any other query parameter, and a date", async () => {
    for (const p of ["status", "q", "from", "within", "show_id", "created[gte]", { name: "before", in: "query", schema: { type: "string", format: "date-time" } }]) assert.deepEqual(await narrowed(api("cursor", p)), [], JSON.stringify(p));
    assert.equal((await narrowed(api("cursor", { name: "X-Status", in: "header", schema: {} }))).length, 1);
  });
  it("says nothing without pages, or when a parameter can't be read", async () => {
    assert.deepEqual([await narrowed(api("limit")), await narrowed(api("cursor", { $ref: "https://example.com/p.json" }))], [[], []]);
  });
});

describe("agents/accepted-says-next", () => {
  const RULE = "accepted-says-next";
  const post = (answer: object, more: object = {}, status = "202") => ({ paths: { "/exports": { post: { responses: { [status]: { description: "Accepted", ...answer } }, ...more } } } });
  const MESSAGE = ["info /paths/~1exports/post/responses/202: This says that the work is accepted, and nothing about how to learn that it is done"];
  const empty = { type: "object" };

  it("reports a 202 with nothing in it", async () => {
    for (const answer of [{}, json(empty), json({ type: "object", properties: {}, additionalProperties: false }), json({ type: ["object", "null"] }), json({ type: ["object"] }), { headers: { "X-RateLimit-Remaining": {} } }]) assert.deepEqual(await found(RULE, post(answer)), MESSAGE, JSON.stringify(answer));
    for (const description of ["Starts an export of all orders.", "This is an asynchronous process.", "Sends an email to a customer.", "Creates a webhook.", "Turns off notifications for a thread."]) assert.deepEqual(await found(RULE, post({}, { description })), MESSAGE, description);
    assert.equal((await found(RULE, { ...post({ schema: empty }), openapi: undefined, swagger: "2.0" })).length, 1);
    assert.deepEqual(await found(RULE, post({}, {}, "200")), []);
  });
  it("takes a body, a header or a link that leads on", async () => {
    for (const answer of [json({ properties: { status: {} } }), json({ type: "array", items: empty }), json({ type: "string" }, "text/plain"), json({ $ref: "https://example.com/a.json" }), { $ref: "https://example.com/b.json" }, { links: { result: { operationId: "getExport" } } }]) assert.deepEqual(await found(RULE, post(answer)), [], JSON.stringify(answer));
    const post31 = post({ $ref: "#/components/responses/A", description: "Poll `GET /exports/{id}`" });
    const components = { responses: { A: { description: "Accepted" } } };
    assert.deepEqual([(await found(RULE, { ...post31, components })).length, (await found(RULE, { ...post31, components, openapi: "3.0.3" })).length], [0, 1]);
    assert.deepEqual(await found(RULE, post({}, { callbacks: { done: { "{$request.body#/url}": { post: { responses: {} } } } } })), []);
    assert.deepEqual(await found(RULE, { ...post({ content: { "text/event-stream": { itemSchema: { properties: { status: {} } } } } }), openapi: "3.2.0" }), []);
    for (const name of ["Location", "retry-after", "Operation-Location", "Azure-AsyncOperation", "X-Job-Id"]) assert.deepEqual(await found(RULE, post({ headers: { [name]: { schema: { type: "string" } } } })), [], name);
  });
  it("takes a description that says how to see that it is done", async () => {
    for (const description of ["Poll `GET /exports/{id}`", "You get an email with the file", "Sends a webhook when it is ready", "The result is sent by email. A notification says that it is done", `${"Long. ".repeat(500)}Poll GET /exports/1`, "Check its status with getExport", "When the report is ready, the response is a 302 redirect", "Try again in a few seconds", "After the task completes, subsequent requests return the result"]) {
      assert.deepEqual(await found(RULE, post({ description })), [], description);
      assert.deepEqual(await found(RULE, post({}, { description })), [], description);
    }
  });
});

describe("agents/busy-says-when", () => {
  const RULE = "busy-says-when";
  const get = (answer: object, more: object = {}, status = "429") => ({ paths: { "/a": { get: { responses: { [status]: { description: "Too many requests", ...answer } }, ...more } } } });
  const message = (status = "429") => [`info /paths/~1a/get/responses/${status}: This ${status} doesn't say how long to wait before trying again`];
  const error = { type: "object", properties: { message: { type: "string" } } };

  it("reports a 429 or 503 that says nothing about it", async () => {
    for (const answer of [{}, json(error), ...["password_reset", "offset", "dataset", "preset", "retry_attempts", "retrying"].map((n) => json({ properties: { [n]: {} } })), { headers: { "X-Password-Reset": {}, "X-Offset": {} } }, { headers: { "X-RateLimit-Limit": {}, "X-RateLimit-Remaining": {} } }]) assert.deepEqual(await found(RULE, get(answer)), message(), JSON.stringify(answer));
    for (const description of ["Too many requests. Try again later.", "The operation takes longer than 600 seconds.", "Retry with the same key", "The maximum of 5 parallel downloads has been met.", "Do not try a second time.", "Too many requests for an hour-long session", "You are not allowed to download within a month of signup"]) assert.deepEqual(await found(RULE, get({ description })), message(), description);
    for (const description of ["Get weather for the next 5 days", "Lists events within a day range", "Sales in each month", "The report of 7 days per month", "Calls are limited to 2 hours."]) assert.deepEqual(await found(RULE, get({}, { description })), message(), description);
    assert.deepEqual(await found(RULE, get({}, {}, "503")), message("503"));
    assert.deepEqual(await found(RULE, { ...get({ schema: error }), openapi: undefined, swagger: "2.0" }), message());
    for (const status of ["500", "5XX", "default"]) assert.deepEqual(await found(RULE, get({}, {}, status)), [], status);
  });
  it("takes a header, a property or a description", async () => {
    for (const name of ["Retry-After", "retry-after", "X-RateLimit-Reset", "RateLimit-Reset", "RateLimit", "X-Quota-Reset", "X-Rate-Limit-Requests-Reset", "x-ratelimit-reset-requests", "X-Retry-After", "x-ms-retry-after-ms", "X-RateLimit-Retry-After"]) assert.deepEqual(await found(RULE, get({ headers: { [name]: { schema: { type: "integer" } } } })), [], name);
    for (const name of ["retry_after", "retryAfterMs", "reset_at", "resetsAt", "quota_reset", "rate_limit_reset_at", "wait_seconds"]) for (const schema of [{ properties: { [name]: {} } }, { properties: { error: { allOf: [error, { properties: { [name]: {} } }] } } }, { properties: { errors: { type: "array", items: { properties: { [name]: {} } } } } }]) assert.deepEqual(await found(RULE, get(json(schema))), [], JSON.stringify(schema));
    for (const description of ["Try again in 30 seconds.", "Try again in 30\n  seconds.", "One request per second", "Try again after about 30 seconds", "Wait a minute and retry", "At most 1,000 requests per hour", "Rate limited to 5 req/s", "Rate limit: 100/hour", "Limited to 10/second", "Wait 1.5 seconds", "Try again in five minutes", "See the Retry-After header", "Use exponential backoff"]) {
      assert.deepEqual(await found(RULE, get({ description })), [], description);
      assert.deepEqual(await found(RULE, get({}, { description })), [], description);
    }
    assert.deepEqual(await found(RULE, get({ description: "Resets every hour" })), []);
    for (const answer of [json({ $ref: "https://example.com/a.json" }), { $ref: "https://example.com/b.json" }, json({ properties: { error: { $ref: "https://example.com/a.json" } } })]) assert.deepEqual(await found(RULE, get(answer)), [], "a part can't be read");
    const beside = { ...get({ $ref: "#/components/responses/A", description: "Try again in 5 seconds" }), components: { responses: { A: { description: "Busy" } } } };
    assert.deepEqual([(await found(RULE, beside)).length, (await found(RULE, { ...beside, openapi: "3.0.3" })).length], [0, 1]);
  });
  it("reports a shared answer once, and copies of it", async () => {
    const paths = (answer: object) => ({ paths: Object.fromEntries([1, 2, 3].map((i) => [`/a${i}`, get(answer).paths["/a"]])) });
    assert.deepEqual(await found(RULE, { ...paths({ $ref: "#/components/responses/Busy" }), components: { responses: { Busy: { description: "Too many requests" } } } }), ["info /components/responses/Busy: This 429 doesn't say how long to wait before trying again"]);
    assert.deepEqual(await found(RULE, paths({})), ["info /paths/~1a1/get/responses/429: This 429 doesn't say how long to wait before trying again, and 2 other operations have the same"]);
  });
});

describe("agents/description-tells-apart", () => {
  const RULE = "description-tells-apart";
  const api = (...operations: object[]) => ({ paths: Object.fromEntries(operations.map((o, i) => [`/a${i}`, { get: { operationId: `get${i}`, responses: {}, ...o } }])) });
  const messages = async (a: object) => (await found(RULE, a)).map((m) => m.replace(/^\S+ /, ""));

  it("reports operations with the same description, once", async () => {
    assert.deepEqual(await messages(api({ description: "Returns a note." }, { description: " returns a\n NOTE." }, { description: "Returns a draft." })), ['/paths/~1a0/get: "get0" has the same description as "get1"']);
    assert.deepEqual(await messages(api({ summary: "A" }, { summary: "A" }, { summary: "A", description: "" })), ['/paths/~1a0/get: "get0" has the same summary as "get1" and "get2"']);
    assert.deepEqual(await messages(api(...Array.from({ length: 6 }, () => ({ description: "A" })))), ['/paths/~1a0/get: "get0" has the same description as "get1", "get2", "get3" and 2 more']);
    assert.deepEqual(await messages(api({ description: "A", operationId: undefined }, { description: "A", operationId: undefined })), ['/paths/~1a0/get: "GET /a0" has the same description as "GET /a1"']);
  });
  it("says when the summaries differ", async () => {
    assert.deepEqual(await messages(api({ summary: "B", description: "A" }, { summary: "C", description: "A" })), ['/paths/~1a0/get: "get0" has the same description as "get1". Their summaries differ, but not every tool has them']);
  });
  it("leaves out deprecated ones, HEAD, and those without a text", async () => {
    assert.deepEqual(await messages(api({ description: "A" }, { description: "A", deprecated: true }, {}, {})), []);
    const o = { description: "A", responses: {} };
    assert.deepEqual(await messages({ paths: { "/a": { get: o, head: o, options: o } } }), []);
  });
  it("compares very long texts to their end", async () => {
    const long = "a ".repeat(5000);
    assert.equal((await messages(api({ description: long }, { description: long }, { description: `${long}Returns v1.` }, { description: `${long}Returns v2.` }))).length, 1);
    assert.deepEqual(await messages(api({ description: `${long}Returns v1.` }, { description: `${long}Returns v2.` })), []);
  });
});
