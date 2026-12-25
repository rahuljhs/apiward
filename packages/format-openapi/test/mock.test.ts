import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, type MockAnswer } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

type Json = any;
async function mockOf(api: object, files: Record<string, object> = {}, options: object = {}) {
  const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api), ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)])) });
  const graph = await openapiPack.assemble("mem:///a.json", host);
  const mock = openapiPack.mock!(graph, openapiPack.version(graph) as string, { seed: 1, invalidStatus: 422, ...options });
  const call = (method: string, url: string, headers: Record<string, string> = {}, body = ""): MockAnswer & { json: Json; label: string } => {
    const [path = "", query = ""] = url.split("?");
    const found = mock.find(method, path);
    assert.ok(found !== undefined && "answer" in found, `${method} ${url} isn't found`);
    const answer = found.answer({ path, query, headers, body });
    let json: Json;
    try {
      json = JSON.parse(answer.body);
    } catch {}
    return { ...answer, json, label: found.label };
  };
  return { mock, call };
}
const OK = { responses: { 200: { description: "OK" } } };
const api = (paths: object, more: object = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, ...more });
const answering = (content: object, more: object = {}) => ({ responses: { 200: { description: "OK", content } }, ...more });
const rules = (a: MockAnswer) => (a.issues ?? []).map((i) => `${i.ruleId.replace("mock/", "")} ${i.name ?? i.in}${i.pointer ?? ""}`);

describe("mock: patterns that can't be read", () => {
  it("are told at the start, and each answer is the same", async () => {
    const New = { type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^([0-9]+$" } } };
    const { mock, call } = await mockOf(api({ "/things": { post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/New" } } } }, responses: { 201: { description: "Added", content: { "application/json": { schema: { $ref: "#/components/schemas/New" } } } } } } } }, { components: { schemas: { New } } }));
    assert.deepEqual(mock.problems.map((p) => p.message), ['pattern "^([0-9]+$" isn\'t a valid regular expression (Unterminated group), so the mock doesn\'t check it']);
    const post = (body: object) => call("POST", "/things", { "content-type": "application/json" }, JSON.stringify(body));
    for (let i = 0; i < 2; i++) assert.equal(post({ code: "12" }).status, 201);
    // The rest of the schema still counts
    for (let i = 0; i < 2; i++) assert.deepEqual([post({}).status, post({ code: 1 }).status], [422, 422]);
  });
});

describe("mock: finding the operation", () => {
  it("prefers fixed text over parameters, but needs the method", async () => {
    const { mock, call } = await mockOf(api({ "/pets/{id}": { get: OK, delete: OK }, "/pets/mine": { get: OK }, "/pets/{id}.json": { get: OK }, "/{a}/x": { get: OK }, "/r/{from}-{to}": { get: OK } }));
    assert.equal(call("GET", "/pets/mine").label, "GET /pets/mine");
    assert.equal(call("DELETE", "/pets/mine").label, "DELETE /pets/{id}");
    assert.equal(call("GET", "/pets/7.json").label, "GET /pets/{id}.json");
    assert.equal(call("GET", "/pets/x").label, "GET /pets/{id}");
    assert.equal(call("GET", "/r/1-2").label, "GET /r/{from}-{to}");
    assert.equal(call("HEAD", "/pets/mine").label, "GET /pets/mine");
    assert.deepEqual(mock.find("PUT", "/pets/mine"), { allow: ["DELETE", "GET", "HEAD"] });
    for (const path of ["/", "/pets", "/pets/", "/pets/1/2", "/r/1"]) assert.equal(mock.find("GET", path), undefined, path);
  });

  it("knows where the API is from its servers", async () => {
    const bases = async (servers: object[]) => (await mockOf(api({}, { servers }))).mock.bases;
    assert.deepEqual(await bases([{ url: "https://x.com/v1/" }, { url: "http://localhost:3000/v1" }, { url: "/v2" }, { url: "https://x.com" }]), ["/v1", "/v2", ""]);
    assert.deepEqual(await bases([{ url: "https://{host}/{base}", variables: { host: { default: "a.b" }, base: { default: "v3" } } }]), ["/v3"]);
    assert.deepEqual((await mockOf({ swagger: "2.0", info: { title: "A", version: "1" }, basePath: "/api", paths: {} })).mock.bases, ["/api"]);
  });

  it("follows references to other files", async () => {
    const { call } = await mockOf(api({ "/a": { $ref: "b.json#/item" } }), { "b.json": { item: { get: answering({ "application/json": { schema: { $ref: "#/S" } } }) }, S: { type: "integer", enum: [5] } } });
    assert.equal(call("GET", "/a").json, 5);
  });
});

describe("mock: requests that break the contract", () => {
  const parameter = async (p: object, url: string, headers: Record<string, string> = {}) => rules((await mockOf(api({ "/a": { get: { ...OK, parameters: [p] } }, "/a/{p}": { get: { ...OK, parameters: [p] } } }))).call("GET", url, headers));

  it("reads each style of parameter", async () => {
    const ints = { type: "array", items: { type: "integer" } };
    const point = { type: "object", required: ["x"], properties: { x: { type: "integer" }, y: { type: "integer" } } };
    const query = (more: object) => ({ name: "p", in: "query", ...more });
    const path = (more: object) => ({ name: "p", in: "path", required: true, ...more });
    for (const [p, good, bad] of [
      [query({ schema: { type: "integer" } }), "/a?p=3", "/a?p=x"],
      [query({ schema: { type: "boolean" } }), "/a?p=true", "/a?p=1"],
      [query({ schema: { type: ["integer", "null"] } }), "/a?p=", "/a?p=x"],
      [query({ schema: { oneOf: [{ type: "integer" }, { enum: ["all"] }] } }), "/a?p=all", "/a?p=none"],
      [query({ schema: ints }), "/a?p=1&p=2", "/a?p=1&p=x"],
      [query({ schema: ints, explode: false }), "/a?p=1,2", "/a?p=1,x"],
      [query({ schema: ints, style: "pipeDelimited", explode: false }), "/a?p=1%7C2", "/a?p=1%7Cx"],
      [query({ schema: ints, style: "spaceDelimited", explode: false }), "/a?p=1%202", "/a?p=1%20x"],
      [query({ schema: point, style: "deepObject" }), "/a?p[x]=1&p%5By%5D=2", "/a?p[y]=1"],
      [query({ schema: point }), "/a?x=1&other=3", "/a?x=k"],
      [query({ schema: point, explode: false }), "/a?p=x,1,y,2", "/a?p=y,2"],
      [query({ content: { "application/json": { schema: point } } }), "/a?p=%7B%22x%22%3A1%7D", "/a?p=%7B"],
      [path({ schema: { type: "integer" } }), "/a/3", "/a/x"],
      [path({ schema: ints }), "/a/1,2", "/a/1,x"],
      [path({ schema: ints, style: "label", explode: true }), "/a/.1.2", "/a/.1.x"],
      [path({ schema: ints, style: "matrix", explode: true }), "/a/;p=1;p=2", "/a/;p=1;p=x"],
      [path({ schema: point }), "/a/x,1", "/a/y,1"],
      [path({ schema: point, explode: true }), "/a/x=1,y=2", "/a/y=1"],
      [path({ schema: { type: "string", enum: ["a b/c"] } }), "/a/a%20b%2Fc", "/a/a%20b"],
    ] as const) {
      assert.deepEqual(await parameter(p, good), [], good);
      const found = await parameter(p, bad);
      assert.ok(found.length > 0 && found.every((r) => r.startsWith("parameter-valid p")), `${bad}: ${found}`);
    }
  });

  it("asks for what is required", async () => {
    for (const where of ["query", "header", "cookie"]) {
      assert.deepEqual(await parameter({ name: "P", in: where, required: true, schema: { type: "string" } }, "/a"), ["parameter-required P"]);
      assert.deepEqual(await parameter({ name: "P", in: where, schema: { type: "string" } }, "/a"), []);
    }
    assert.deepEqual(await parameter({ name: "P", in: "header", required: true, schema: { type: "integer" } }, "/a", { p: "3" }), []);
    assert.deepEqual(await parameter({ name: "P", in: "cookie", required: true, schema: { type: "integer" } }, "/a", { cookie: "o=1; P=x" }), ["parameter-valid P"]);
  });

  it("checks the body for its media type, and never repeats what was sent", async () => {
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" }, id: { type: "integer", readOnly: true }, tags: { type: "array", items: { enum: ["a"] } } } };
    const { call } = await mockOf(api({ "/a": { post: { ...OK, requestBody: { required: true, content: { "application/json": { schema }, "application/x-www-form-urlencoded": { schema }, "image/*": {} } } } } }));
    const send = (type: string, body: string) => {
      const a = call("POST", "/a", type === "" ? {} : { "content-type": type }, body);
      assert.ok(!a.body.includes("s3cret"), a.body);
      return rules(a);
    };
    assert.deepEqual(send("application/json; charset=utf-8", '{"n":1}'), []);
    assert.deepEqual(send("application/json", '{"n":"s3cret","id":1}'), ["body-valid body/n", "body-valid body/id"]);
    assert.deepEqual(send("application/json", "{s3cret"), ["body-valid body"]);
    assert.deepEqual(send("application/json", ""), ["body-required body"]);
    assert.deepEqual(send("text/csv", "s3cret"), ["body-type body"]);
    assert.deepEqual(send("", "s3cret"), ["body-type body"]);
    assert.deepEqual(send("image/png", "…"), []);
    assert.deepEqual(send("application/x-www-form-urlencoded", "n=1&tags=a&tags=a"), []);
    assert.deepEqual(send("application/x-www-form-urlencoded", "n=s3cret&tags=b"), ["body-valid body/n", "body-valid body/tags/0"]);
  });

  it("answers with the contract's own 401 or 403, or a problem", async () => {
    const schemes = { key: { type: "apiKey", in: "query", name: "k" }, token: { type: "http", scheme: "bearer" }, basic: { type: "http", scheme: "basic" } };
    const { call } = await mockOf(
      api(
        {
          "/a": { get: OK },
          "/open": { get: { ...OK, security: [] } },
          "/maybe": { get: { ...OK, security: [{}, { key: [] }] } },
          "/both": { get: { ...OK, security: [{ key: [], basic: [] }] } },
          "/own": { get: { responses: { ...OK.responses, 403: { description: "no", content: { "application/json": { example: "no" } } } } } },
        },
        { security: [{ key: [] }, { token: [] }], components: { securitySchemes: schemes } },
      ),
    );
    assert.equal(call("GET", "/a").status, 401);
    assert.equal(call("GET", "/a?k=1").status, 200);
    assert.equal(call("GET", "/a", { authorization: "bearer x" }).status, 200);
    assert.equal(call("GET", "/a", { authorization: "Basic x" }).status, 401);
    assert.equal(call("GET", "/open").status, 200);
    assert.equal(call("GET", "/maybe").status, 200);
    assert.equal(call("GET", "/both?k=1").status, 401);
    assert.equal(call("GET", "/both?k=1").headers["www-authenticate"], 'Basic realm="mock"');
    assert.deepEqual([call("GET", "/own").status, call("GET", "/own").json], [403, "no"]);
  });
});

describe("mock: more requests", () => {
  it("reads values whose schema has no type", async () => {
    const { call } = await mockOf(api({ "/a": { get: { ...OK, parameters: [{ name: "p", in: "query", schema: { enum: [1, true, "x"] } }] } } }));
    for (const p of ["1", "true", "x"]) assert.equal(call("GET", `/a?p=${p}`).status, 200, p);
    assert.equal(call("GET", "/a?p=2").status, 422);
  });

  it("reads forms as their encoding says", async () => {
    const schema = { type: "object", required: ["address"], additionalProperties: false, properties: { address: { type: "object", required: ["city"], properties: { city: { type: "string" }, no: { type: "integer" } } }, ids: { type: "array", items: { type: "integer" } } } };
    const post = async (encoding: object | undefined, body: string) => {
      const { call } = await mockOf(api({ "/a": { post: { ...OK, requestBody: { content: { "application/x-www-form-urlencoded": { schema, ...(encoding ? { encoding } : {}) } } } } } }));
      return rules(call("POST", "/a", { "content-type": "application/x-www-form-urlencoded" }, body));
    };
    const deep = { address: { style: "deepObject", explode: true }, ids: { style: "form", explode: false } };
    assert.deepEqual(await post(deep, "address[city]=Paris&address[no]=3&ids=1,2"), []);
    assert.deepEqual((await post(deep, "address[no]=x&ids=1,b")).sort(), ["body-valid body/address", "body-valid body/address/no", "body-valid body/ids/1"]);
    assert.deepEqual(await post(deep, "ids=1"), ["body-valid body"]);
    assert.deepEqual(await post(deep, "address[city][x]=1"), [], "nobody says how that is written");
    assert.deepEqual(await post(undefined, "address=%7B%22city%22%3A%22Paris%22%7D&ids=1&ids=2"), []);
    assert.deepEqual(await post(undefined, "address=%7B%22city%22%3A1%7D"), ["body-valid body/address/city"]);
    assert.deepEqual(await post({ address: { style: "form", explode: true } }, "city=Paris&no=1"), []);
  });

  it("doesn't take a + in a cookie for a space", async () => {
    const { call } = await mockOf(api({ "/a": { get: { ...OK, parameters: [{ name: "s", in: "cookie", schema: { type: "string", pattern: "^[a-z+=]+$" } }] } } }));
    assert.equal(call("GET", "/a", { cookie: "s=ab+cd==" }).status, 200);
  });

  it("finds security schemes by address in 3.2, and names those that don't exist", async () => {
    const { mock, call } = await mockOf({ ...api({ "/a": { get: { ...OK, security: [{ "#/components/securitySchemes/t": [] }] } }, "/b": { get: { ...OK, security: [{ typo: [] }] } } }, { components: { securitySchemes: { t: { type: "http", scheme: "bearer" } } } }), openapi: "3.2.0" });
    assert.equal(call("GET", "/a").status, 401);
    assert.deepEqual(mock.problems.map((p) => p.message), ['there is no security scheme "typo", so the mock doesn\'t ask for it']);
  });

  it("names references that lead nowhere, but not those in examples", async () => {
    const { mock } = await mockOf(api({ "/a": { $ref: "nope.json" }, "/b": { get: { parameters: [{ $ref: "#/components/parameters/nope" }], ...answering({ "application/json": { schema: { type: "object", properties: { default: { $ref: "#/gone" } } }, example: { $ref: "#/data" } } }) } } }));
    assert.deepEqual(mock.problems.map((p) => /"\$ref": "(.*?)"/.exec(p.message)?.[1]).sort(), ["#/components/parameters/nope", "#/gone", "nope.json"]);
  });

  it("never repeats numbers that were sent, and has no methods that HTTP can't have", async () => {
    const { mock, call } = await mockOf({ ...api({ "/a": { get: { ...OK, parameters: [{ name: "otp", in: "query", schema: { type: "integer", maximum: 9999, multipleOf: 5 } }] }, additionalOperations: { "COPY\u2192": OK, COPY: OK } } }), openapi: "3.2.0" });
    const a = call("GET", "/a?otp=884213");
    assert.equal(a.status, 422);
    assert.ok(!a.body.includes("884213"), a.body);
    assert.deepEqual(mock.find("PUT", "/a"), { allow: ["COPY", "GET", "HEAD"] });
  });
});

describe("mock: a request to fill in", () => {
  const ints = { type: "array", items: { type: "integer" }, minItems: 2 };
  const point = { type: "object", required: ["x", "y"], properties: { x: { type: "integer" }, y: { type: "integer" } } };

  it("is filled with what works, for each style", async () => {
    const parameters = [
      ...(["simple", "label", "matrix"].flatMap((style) => [true, false].map((explode) => ({ in: "path", style, explode, schema: ints })))),
      ...[true, false].map((explode) => ({ in: "path", explode, schema: point })),
      ...[{}, { explode: false }, { style: "spaceDelimited", explode: false }, { style: "pipeDelimited", explode: false }].map((more) => ({ in: "query", schema: ints, ...more })),
      ...[{}, { explode: false }, { style: "deepObject" }].map((more) => ({ in: "query", schema: point, ...more })),
      { in: "query", content: { "application/json": { schema: point } } },
      { in: "query", schema: { type: "string", enum: ["a b&c=+,é"] } },
      { in: "header", schema: ints },
      { in: "header", schema: point, explode: true },
      { in: "cookie", schema: { type: "string", enum: ["a b;c"] } },
      { in: "path", style: "label", explode: true, schema: { type: "array", minItems: 2, items: { enum: [1.5] , type: "number" } } },
      ...["path", "query"].flatMap((where) => [true, false].map((explode) => ({ in: where, explode, schema: { type: "array", minItems: 1, items: { type: "string", enum: ["Paris, FR"] } } }))),
      { in: "query", explode: false, schema: { type: "object", required: ["c", "d"], properties: { c: { type: "string", enum: ["Paris, FR"] }, d: { type: "integer" } } } },
    ];
    for (const p of parameters) {
      const { mock } = await mockOf(api({ [p.in === "path" ? "/a/{p}" : "/a"]: { get: { ...OK, parameters: [{ name: "p", required: true, ...p }] } } }));
      const [op] = mock.operations;
      const { fields } = op!.form();
      const request = op!.request(fields, undefined);
      const found = mock.find("GET", request.path);
      assert.ok(found !== undefined && "answer" in found, request.path);
      const a = found.answer(request);
      assert.equal(a.status, 200, JSON.stringify({ p, request, a }));
    }
  });

  const unchanged = async (spec: object, method = "POST") => {
    const { mock } = await mockOf(spec);
    const op = mock.operations.find((o) => o.method === method)!;
    const form = op.form();
    return (form.bodies.length > 0 ? form.bodies : [undefined]).map((body) => {
      const request = op.request(form.fields, body);
      const found = mock.find(method, request.path);
      assert.ok(found !== undefined && "answer" in found, request.path);
      const a = found.answer(request);
      return a.status === 200 ? 200 : a.body;
    });
  };

  it("is filled with what works for lists in Swagger 2.0", async () => {
    for (const where of ["path", "query", "header"]) {
      for (const collectionFormat of [undefined, "csv", "ssv", "tsv", "pipes"]) {
        const parameters = [{ name: "p", in: where, required: true, type: "array", items: { type: "integer" }, minItems: 2, ...(collectionFormat ? { collectionFormat } : {}) }];
        const spec = { swagger: "2.0", info: { title: "A", version: "1" }, paths: { [where === "path" ? "/a/{p}" : "/a"]: { get: { parameters, responses: { 200: { description: "OK" } } } } } };
        assert.deepEqual(await unchanged(spec, "GET"), [200], `${where} ${collectionFormat}`);
      }
    }
  });

  it("has a body that works for each media type", async () => {
    const content = { "application/json": {}, "text/plain": { schema: { type: "integer" } }, "text/csv": {}, "image/*": {} };
    assert.deepEqual(await unchanged(api({ "/a": { post: { ...OK, requestBody: { required: true, content } } } })), [200, 200, 200, 200]);
    for (const range of ["application/*", "*/*"]) assert.deepEqual(await unchanged(api({ "/a": { post: { ...OK, requestBody: { required: true, content: { [range]: { schema: point } } } } } })), [200]);
    assert.deepEqual(await unchanged(api({ "/a": { post: { ...OK, requestBody: { required: true, content: { "*/*": { schema: ints }, "application/json": { schema: point } } } } } })), [200]);
  });

  it("has a key that fits, when it is declared as a parameter too", async () => {
    const more = { security: [{ key: [] }], components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } } } };
    assert.deepEqual(await unchanged(api({ "/a": { get: { ...OK, parameters: [{ name: "x-key", in: "header", required: true, schema: { type: "string", minLength: 32 } }] } } }, more), "GET"), [200]);
  });

  it("can ask for the default response next to a range", async () => {
    const { mock } = await mockOf(api({ "/a": { get: { responses: { 200: { description: "" }, "5XX": { description: "" }, default: { description: "" } } } } }));
    assert.deepEqual(mock.operations[0]!.form().responses.map((r) => r.code), [200, 500, 400]);
  });

  it("is answered by the operation that is meant", async () => {
    const op = (name: string) => ({ post: { ...OK, parameters: [{ name: "x-t", in: "header", required: true, schema: { enum: [name] } }, { name: "n", in: "query", schema: { type: "integer" } }] } });
    const { mock } = await mockOf(api({ "/#a": op("a"), "/#b": op("b") }));
    const found = mock.find("POST", "/", mock.operations[1]);
    assert.ok(found !== undefined && "answer" in found);
    const { issues } = found.answer({ path: "/", query: "n=zz", headers: { "x-t": "b" }, body: "" });
    assert.deepEqual(issues?.map((i) => i.name), ["n"]);
  });

  it("has a field for what is in the path and isn't declared", async () => {
    const { mock } = await mockOf(api({ "/a/{b}/{c": { get: OK } }));
    const [op] = mock.operations;
    assert.deepEqual(op!.form().fields.map((f) => [f.in, f.name]), [["path", "b"]]);
    assert.equal(op!.request(op!.form().fields, undefined).path, "/a/1/{c");
  });

  it("has credentials, bodies and what can be asked for", async () => {
    const { mock } = await mockOf(
      api(
        { "/a/{id}": { post: { summary: "Do", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" }, example: "x/1" }, { name: "q", in: "query", description: "Why", schema: { type: "integer", example: 5 } }], requestBody: { required: true, content: { "application/json": { schema: point }, "application/x-www-form-urlencoded": { schema: { type: "object", properties: { p: point } }, encoding: { p: { style: "deepObject", explode: true } } }, "multipart/form-data": {} } }, responses: { 201: { description: "Made", content: { "application/json": { examples: { one: { value: 1 } } } } }, 400: { description: "Bad" }, "4XX": { description: "Other" }, default: { description: "Oops" } } } } },
        { security: [{ key: [], token: [] }], components: { securitySchemes: { key: { type: "apiKey", in: "query", name: "k" }, token: { type: "oauth2", flows: {} } } } },
      ),
    );
    const [op] = mock.operations;
    const form = op!.form();
    assert.equal(op!.about, "Do");
    assert.deepEqual(form.fields.map((f) => [f.in, f.name, f.value, f.required]), [["query", "k", "mock-key", true], ["header", "Authorization", "Bearer mock-token", true], ["path", "id", "x/1", true], ["query", "q", "", false]]);
    assert.equal(form.fields[3]?.example, "5");
    assert.deepEqual(form.responses.map((r) => [r.name, r.code, ...r.examples]), [["201", 201, "one"], ["400", 400], ["4XX", 401], ["DEFAULT", 500]].map((r) => (r[0] === "DEFAULT" ? ["default", 500] : r)));
    for (const body of form.bodies) {
      const request = op!.request(form.fields, body);
      assert.equal(request.path, "/a/x%2F1");
      const found = mock.find("POST", request.path);
      assert.ok(found !== undefined && "answer" in found);
      assert.equal(found.answer(request).status, 201, body.type);
    }
    assert.equal(op!.request([], undefined).headers["content-type"], undefined);
  });
});

describe("mock: the answer", () => {
  const S = { type: "object", required: ["id"], properties: { id: { type: "integer" }, secret: { type: "string", writeOnly: true } } };

  it("is an example, or data that fits the schema", async () => {
    const { call } = await mockOf(api({ "/e": { get: answering({ "application/json": { schema: S, example: { id: 42 } } }) }, "/g": { get: answering({ "application/json": { schema: S } }) } }));
    assert.deepEqual(call("GET", "/e").json, { id: 42 });
    assert.notDeepEqual(call("GET", "/e", { prefer: "dynamic=true" }).json, { id: 42 });
    assert.deepEqual(Object.keys(call("GET", "/g").json), ["id"]);
    assert.equal(call("GET", "/g").body, call("GET", "/g").body);
  });

  it("is what Prefer or the query asks for", async () => {
    const examples = { one: { value: { id: 1 } }, two: { $ref: "#/components/examples/two" } };
    const json = (extra: object) => ({ description: "x", content: { "application/json": { schema: S, ...extra } } });
    const { call } = await mockOf(api({ "/a": { get: { parameters: [{ name: "q", in: "query", required: true, schema: {} }], responses: { 201: json({}), 200: json({ examples }), "4XX": json({}), default: json({}) } } } }, { components: { examples: { two: { value: { id: 2 } } } } }));
    assert.deepEqual(call("GET", "/a?q=1").json, { id: 1 });
    assert.deepEqual(call("GET", "/a?q=1", { prefer: "respond-async, code=200; example=two" }).json, { id: 2 });
    assert.deepEqual(call("GET", "/a?q=1&__example=two").json, { id: 2 });
    assert.equal(call("GET", "/a?q=1&__code=201").status, 201);
    assert.equal(call("GET", "/a?__code=404").status, 404, "whoever asks for an error gets it, also without what is required");
    assert.equal(call("GET", "/a?__code=503").status, 503);
    assert.match(call("GET", "/a?q=1&__example=three").json.detail, /no example "three"; it has one, two/);
    assert.equal(call("GET", "/a?__code=99").status, 400);
  });

  it("is dropped when the request asks for that, if the request is right", async () => {
    const { call } = await mockOf(api({ "/a": { post: { responses: { ...OK.responses, 503: { description: "Busy" } }, parameters: [{ name: "n", in: "query", required: true, schema: { type: "integer" } }] } } }));
    const dropped = (url: string, prefer?: string) => call("POST", url, prefer === undefined ? {} : { prefer }).dropped;
    assert.deepEqual([dropped("/a?n=1", "no-answer"), dropped("/a?n=1", "respond-async, No-Answer"), dropped("/a?n=1&__no-answer=true"), dropped("/a?n=x", "code=503, no-answer")], [true, true, true, true]);
    assert.deepEqual([dropped("/a?n=1"), dropped("/a?n=1&__no-answer=false"), dropped("/a?n=1", "no-answer=false")], [undefined, undefined, undefined]);
    const wrong = call("POST", "/a?n=x", { prefer: "no-answer" });
    assert.deepEqual([wrong.status, wrong.dropped], [422, undefined]);
    // The mock's own explanations aren't dropped
    const bad = await mockOf(api({ "/a": { get: answering({ "application/json": { schema: { type: "integer" }, example: "x" } }) } }));
    assert.deepEqual([bad.call("GET", "/a", { prefer: "no-answer" })].map((a) => [a.status, a.dropped]), [[500, undefined]]);
  });

  it("isn't sent when it breaks the contract", async () => {
    const { call } = await mockOf(api({ "/e": { get: answering({ "application/json": { schema: S, example: { id: "x" } } }) }, "/h": { get: { responses: { 200: { description: "OK", headers: { "X-N": { schema: { type: "integer" }, example: "x" } } } } } }, "/n": { get: answering({ "application/json": { schema: { type: "integer", minimum: 2, maximum: 1 } } }) } }));
    const bad = call("GET", "/e");
    assert.deepEqual([bad.status, rules(bad)], [500, ["response-valid response/id"]]);
    assert.deepEqual([call("GET", "/h").status, rules(call("GET", "/h"))], [500, ["response-valid X-N"]]);
    assert.match(call("GET", "/n").json.detail, /add an example/);
  });

  it("has the media type that the client takes", async () => {
    const { call } = await mockOf(api({ "/a": { get: answering({ "text/plain": { example: "hi" }, "application/json": { example: 1 }, "application/xml": { schema: S } }) } }));
    const type = (accept?: string) => {
      const a = call("GET", "/a", accept === undefined ? {} : { accept });
      return a.status === 200 ? a.headers["content-type"] : a.status;
    };
    assert.deepEqual([type(), type("text/*"), type("application/json;q=0.1, text/plain"), type("*/*;q=0.5, application/json;q=0"), type("image/png"), type("application/xml")], ["application/json", "text/plain", "text/plain", "text/plain", 406, 500]);
  });

  it("has the headers of the contract, but not those of the connection", async () => {
    const headers = { "X-N": { schema: { type: "integer", enum: [3] } }, "X-List": { schema: {}, example: ["a", "b\r\nEvil: 1"] }, "Content-Length": { schema: { type: "integer" } }, "Transfer-Encoding": { schema: { type: "string" } }, "Bad\nName": { schema: {}, example: "x" } };
    const { call } = await mockOf(api({ "/a": { get: { responses: { 204: { description: "OK", headers } } } } }));
    assert.deepEqual({ ...call("GET", "/a").headers }, { "x-n": "3", "x-list": "a,b??Evil: 1" });
  });

  it("works for Swagger 2.0", async () => {
    const { call } = await mockOf({
      swagger: "2.0", info: { title: "A", version: "1" }, basePath: "/v1", produces: ["application/json"],
      paths: {
        "/a": {
          get: { parameters: [{ name: "ids", in: "query", type: "array", items: { type: "integer" }, collectionFormat: "pipes" }, { name: "n", in: "query", type: "integer", maximum: 5, required: true }], responses: { 200: { description: "OK", schema: { $ref: "#/definitions/S" }, headers: { "X-N": { type: "integer" } } } } },
          post: { parameters: [{ name: "b", in: "body", required: true, schema: { $ref: "#/definitions/S" } }], responses: { 201: { description: "OK", schema: { type: "integer" }, examples: { "application/json": 7 } } } },
          put: { consumes: ["application/x-www-form-urlencoded"], parameters: [{ name: "f", in: "formData", type: "integer", required: true }], responses: OK.responses },
        },
      },
      definitions: { S: { type: "object", required: ["id"], properties: { id: { type: "integer" }, note: { type: "string", "x-nullable": true } } } },
    });
    const good = call("GET", "/a?n=1&ids=1%7C2");
    assert.equal(good.status, 200, good.body);
    assert.equal(typeof good.json.id, "number");
    assert.match(good.headers["x-n"] ?? "", /^\d+$/);
    assert.deepEqual(rules(call("GET", "/a?n=6&ids=1%7Cx")), ["parameter-valid ids/1", "parameter-valid n"]);
    assert.equal(call("POST", "/a", { "content-type": "application/json" }, '{"id":1,"note":null}').json, 7);
    assert.deepEqual(rules(call("POST", "/a", { "content-type": "application/json" }, "{}")), ["body-valid body"]);
    const form = { "content-type": "application/x-www-form-urlencoded" };
    assert.deepEqual([call("PUT", "/a", form, "f=1").status, rules(call("PUT", "/a", form, "f=x")), rules(call("PUT", "/a", form, "g=1"))], [200, ["parameter-valid f"], ["parameter-required f"]]);
  });

  it("works for what is new in 3.2", async () => {
    const { call } = await mockOf({
      openapi: "3.2.0", info: { title: "A", version: "1" },
      paths: {
        "/s": { get: { responses: { 200: { description: "OK", content: { "application/jsonl": { itemSchema: S } } } } }, query: OK, additionalOperations: { COPY: OK } },
        "/e": { get: { responses: { 200: { description: "OK", content: { "text/event-stream": { itemSchema: { type: "object", properties: { data: { type: "string" } } }, examples: { a: { dataValue: [{ event: "x", data: "1\n2" }] } } } } } } } },
        "/q": { get: { parameters: [{ name: "q", in: "querystring", required: true, content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { n: { type: "integer" } } } } } }], ...OK } },
      },
    });
    assert.match(call("GET", "/s").body, /^\{"id":\d+\}\n$/);
    assert.equal(call("QUERY", "/s").status, 200);
    assert.equal(call("COPY", "/s").status, 200);
    assert.equal(call("GET", "/e").body, "event: x\ndata: 1\ndata: 2\n\n");
    assert.deepEqual([call("GET", "/q?n=1").status, rules(call("GET", "/q?n=x")), rules(call("GET", "/q"))], [200, ["parameter-valid q/n"], ["parameter-required q"]]);
  });

  it("goes on to a media type that it can write", async () => {
    const { call } = await mockOf(api({ "/a": { get: answering({ "application/json": { schema: S }, "application/xml": { schema: S } }) } }));
    const a = call("GET", "/a", { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" });
    assert.deepEqual([a.status, a.headers["content-type"]], [200, "application/json"]);
  });

  it("accepts the examples that the rule for examples accepts", async () => {
    const { call } = await mockOf(api({ "/a": { get: answering({ "application/json": { schema: { type: "string", format: "date-time" }, example: "2024-01-01 10:00:00" } }) } }));
    assert.equal(call("GET", "/a").json, "2024-01-01 10:00:00");
  });

  it("leaves Swagger 2.0 examples as they are", async () => {
    const example = { type: "file", "x-nullable": true };
    const { call } = await mockOf({
      swagger: "2.0", info: { title: "A", version: "1" },
      paths: { "/a": { get: { responses: { 200: { description: "OK", schema: { type: "object", properties: { type: { type: "string", enum: ["file"] }, default: { type: "string", "x-nullable": true } } }, examples: { "application/json": example } }, default: { description: "file", schema: { type: "file" } } } } } },
    });
    assert.deepEqual(call("GET", "/a").json, example);
    assert.equal(call("GET", "/a?__code=500").status, 500);
  });

  it("refuses what is wrong for certain, lets through what takes too long to check, and chooses what it could check", async () => {
    const ref = (i: number) => ({ $ref: `#/components/schemas/A${i}` });
    const schemas = Object.fromEntries([...Array.from({ length: 40 }, (_, i) => [`A${i}`, { allOf: [ref(i + 1), ref(i + 1)] }]), ["A40", { type: "string" }]]);
    const op = (id: string, schema: object) => ({ post: { operationId: id, requestBody: { content: { "application/json": { schema } } }, responses: { 200: { description: "OK", content: { "text/plain": { example: id } } } } } });
    const { call } = await mockOf(api({ "/one": op("one", { type: "object", properties: { id: { type: "integer" }, a: ref(0) } }), "/#hard": op("hard", { properties: { a: ref(0) } }), "/#easy": op("easy", { properties: { a: { type: "string" } } }) }, { components: { schemas } }));
    const post = (url: string, body: object) => call("POST", url, { "content-type": "application/json" }, JSON.stringify(body));
    const wrong = post("/one", { id: "x", a: "x" });
    assert.deepEqual([wrong.status, rules(wrong)], [422, ["body-valid body/id"]]);
    const unsure = post("/one", { id: 1, a: "x" });
    assert.deepEqual([unsure.status, unsure.issues, unsure.unchecked], [200, undefined, ["The body: can't be checked completely, because the schema takes too many steps"]]);
    assert.equal(post("/", { a: "x" }).body, "easy");
  });

  it("tells operations apart whose paths differ after a #", async () => {
    const op = (name: string) => ({ post: { parameters: [{ name: "X-Target", in: "header", required: true, schema: { enum: [name] } }], ...answering({ "application/json": { example: name } }) } });
    const { call } = await mockOf(api({ "/#T=a": op("a"), "/#T=b": op("b") }));
    assert.deepEqual([call("POST", "/", { "x-target": "a" }).json, call("POST", "/", { "x-target": "b" }).json, call("POST", "/", { "x-target": "c" }).status], ["a", "b", 422]);
  });

  it("says where the data is from, and where the mistake is", async () => {
    const schema = { type: "object", required: ["id"], properties: { id: { type: "integer" } } };
    const get = (content: object) => ({ get: { responses: { 200: { description: "OK", content: { "application/json": content } } } } });
    const { mock } = await mockOf(api({ "/given": get({ schema, example: { id: 1 } }), "/made": get({ schema }), "/wrong": get({ schema, examples: { a: { value: { id: "x" } } } }), "/lost": get({ schema: { $ref: "#/nope" } }) }));
    const ask = (path: string, query = "") => {
      const found = mock.find("GET", path);
      assert.ok(found !== undefined && "answer" in found);
      const { status, source, mistake } = found.answer({ path, query, headers: {}, body: "" });
      return [status, source, mistake?.replace(/^[^#]*/, "")];
    };
    assert.deepEqual(ask("/given"), [200, "example", undefined]);
    assert.deepEqual(ask("/given", "__dynamic=true&__seed=7"), [200, "generated", undefined]);
    assert.deepEqual(ask("/made"), [200, "generated", undefined]);
    assert.deepEqual(ask("/wrong"), [500, "example", "#/paths/~1wrong/get/responses/200/content/application~1json/examples/a/value/id"]);
    assert.deepEqual(ask("/lost"), [500, "generated", "#/paths/~1lost/get/responses/200/content/application~1json/schema/$ref"]);
    assert.equal(ask("/made", "__seed=x")[0], 400);
    assert.equal(ask("/made", "__seed=4294967296")[0], 400);
  });
});

it("says what other tools have to send for files", async () => {
  const OK = { responses: { 200: { description: "OK" } } };
  const partsOf = async (spec: object) => {
    const graph = await openapiPack.assemble("mem:///f.json", new MemoryHost({ "mem:///f.json": JSON.stringify(spec) }));
    const mock = openapiPack.mock!(graph, openapiPack.version(graph)!, { seed: 1, invalidStatus: 422 });
    return mock.operations.map((o) => {
      const { fields, bodies } = o.form();
      return o.request(fields.map((x) => ({ ...x, value: x.value || "a" })), bodies[0]).parts;
    });
  };
  const info = { title: "A", version: "1" };
  const old = (consumes: string[], type: string) => ({ post: { ...OK, consumes, parameters: [{ name: "f", in: "formData", type, required: true }, { name: "note", in: "formData", type: "string", enum: ["n"], required: true }] } });
  assert.deepEqual(await partsOf({ swagger: "2.0", info, paths: { "/a": old(["multipart/form-data"], "file"), "/b": old(["application/x-www-form-urlencoded"], "string") } }), [[{ name: "f" }, { name: "note", value: "n" }], undefined]);
  const body = (type: string, schema: object) => ({ post: { ...OK, requestBody: { required: true, content: { [type]: { schema } } } } });
  const form = { type: "object", required: ["f", "many", "note"], properties: { f: { type: "string", format: "binary" }, many: { type: "array", minItems: 1, items: { type: "string", format: "binary" } }, note: { enum: ["n"] } } };
  assert.deepEqual(await partsOf({ openapi: "3.0.3", info, paths: { "/a": body("multipart/form-data", form), "/b": body("image/png", { type: "string", format: "binary" }), "/c": body("application/json", { type: "object" }) } }), [[{ name: "f" }, { name: "many" }, { name: "note", value: "n" }], [{ name: "" }], undefined]);
});

it("mock: a schema behind an $anchor under components", async () => {
  const { call } = await mockOf(api({ "/a": { get: answering({ "application/json": { schema: { type: "array", minItems: 1, items: { $ref: "#pet" } } } }) } }, { components: { schemas: { Pet: { $anchor: "pet", type: "object", required: ["a"], properties: { a: { type: "integer" } } } } } }));
  const { status, json, issues } = call("GET", "/a");
  assert.deepEqual([status, typeof json[0].a, issues ?? []], [200, "number", []]);
});

it("follows references that are relative to an $id", async () => {
  const Pet = { $id: "https://x.example/schemas/pet", type: "object", required: ["age", "parent"], properties: { age: { $ref: "age" }, parent: { $ref: "#/$defs/parent" } }, $defs: { parent: { type: "object", required: ["name"], properties: { name: { const: "Ada" } } } } };
  // The same text means another schema below another $id
  const Car = { $id: "https://x.example/cars/car", type: "object", required: ["age"], properties: { age: { $ref: "age" } } };
  const schemas = { Pet, Car, Age: { $id: "https://x.example/schemas/age", const: 7 }, CarAge: { $id: "https://x.example/cars/age", const: "new" } };
  const to = (name: string) => answering({ "application/json": { schema: { $ref: `#/components/schemas/${name}` } } });
  const { mock, call } = await mockOf(api({ "/pet": { get: to("Pet"), post: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } } }, ...OK } }, "/car": { get: to("Car") } }, { components: { schemas } }));
  assert.deepEqual(mock.problems, []);
  assert.deepEqual(call("GET", "/pet").json, { age: 7, parent: { name: "Ada" } });
  assert.deepEqual(call("GET", "/car").json, { age: "new" });
  const post = (body: object) => call("POST", "/pet", { "content-type": "application/json" }, JSON.stringify(body)).status;
  assert.deepEqual([post({ age: 7, parent: { name: "Ada" } }), post({ age: 8, parent: { name: "Ada" } })], [200, 422]);
});

it("tells two schemas apart that are one in YAML", async () => {
  const text = `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /cats: { get: { responses: { 200: { description: OK, content: { application/json: { schema: { $ref: "#/components/schemas/Cat" } } } } } } }
  /dogs: { get: { responses: { 200: { description: OK, content: { application/json: { schema: { $ref: "#/components/schemas/Dog" } } } } } } }
components:
  schemas:
    Cat: &pet { type: object, required: [petType], discriminator: { propertyName: petType }, properties: { petType: { type: string } } }
    Dog: *pet
`;
  const graph = await openapiPack.assemble("mem:///a.yaml", new MemoryHost({ "mem:///a.yaml": text }));
  const mock = openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422 });
  const get = (path: string) => {
    const found = mock.find("GET", path);
    assert.ok(found !== undefined && "answer" in found);
    return JSON.parse(found.answer({ path, query: "", headers: {}, body: "" }).body);
  };
  assert.deepEqual([get("/cats"), get("/dogs")], [{ petType: "Cat" }, { petType: "Dog" }]);
});

it("doesn't mix up schemas that have the same $id", async () => {
  const part = (value: unknown) => ({ $id: "https://x.example/pet", type: "object", required: ["size"], properties: { size: { $ref: "#/$defs/size" } }, $defs: { size: { const: value } } });
  const to = (name: string) => answering({ "application/json": { schema: { $ref: `#/components/schemas/${name}` } } });
  const { call } = await mockOf(api({ "/a": { get: to("A") }, "/b": { get: to("B") } }, { components: { schemas: { A: part(1), B: part("b") } } }));
  assert.deepEqual([call("GET", "/a").json, call("GET", "/b").json], [{ size: 1 }, { size: "b" }]);
});

it("says that a reference below an $id leads nowhere", async () => {
  const { mock } = await mockOf(api({ "/a": { get: OK } }, { components: { schemas: { A: { $id: "https://x.example/a", properties: { b: { $ref: "gone" } } } } } }));
  assert.deepEqual(mock.problems.map((p) => p.message), ['"$ref": "gone" leads nowhere, so the mock doesn\'t have what it stands for']);
});

describe("mock: a request that breaks the contract gets the contract's own error", () => {
  const Order = { type: "object", required: ["count"], properties: { count: { type: "integer", minimum: 1 } } };
  const send = async (responses: object, more: object = {}, sent: object = { count: 0 }, headers: Record<string, string> = {}, options: object = {}) =>
    (await mockOf({ ...api({ "/orders": { post: { requestBody: { required: true, content: { "application/json": { schema: Order } } }, responses: { 201: { description: "Ordered" }, ...responses } } } }), ...more }, {}, options)).call("POST", "/orders", { "content-type": "application/json", ...headers }, JSON.stringify(sent));
  const problem = (schema: object, more: object = {}) => ({ description: "Wrong", content: { "application/problem+json": { schema, ...more } } });
  const text = "The body at /count: must be >= 1";

  it("with the first problem as its text, and all of them next to it", async () => {
    const schema = { type: "object", required: ["code", "detail"], properties: { code: { type: "string", enum: ["INVALID", "OUT_OF_STOCK"] }, detail: { type: "string" }, status: { type: "integer" } } };
    const a = await send({ 422: problem(schema) });
    assert.deepEqual([a.status, a.headers["content-type"], a.json.code, a.json.detail, a.json.status], [422, "application/problem+json", "INVALID", text, 422]);
    assert.deepEqual([a.json.issues, a.reason, a.source], [a.issues, "1 problem in the request for POST /orders", undefined]);
    assert.equal(a.headers["x-mock-issues"], undefined);
    const closed = await send({ 422: problem({ ...schema, additionalProperties: false }) });
    assert.deepEqual([closed.json.detail, closed.json.issues, JSON.parse(closed.headers["x-mock-issues"] as string)], [text, undefined, closed.issues]);
  });

  it("in the forms that APIs use, also with an example", async () => {
    const message = { type: "object", properties: { message: { type: "string" }, type: { enum: ["a"] } } };
    assert.deepEqual((await send({ 400: problem({ type: "object", properties: { error: message } }) })).json.error, { message: text, type: "a" });
    assert.equal((await send({ 400: problem({ type: "object", properties: { errors: { type: "array", items: message } } }) })).json.errors[0].message, text);
    const example = await send({ 400: problem({ type: "object", properties: { code: {}, message: { type: "string" } } }, { example: { code: "E1", message: "Bad" } }) });
    assert.deepEqual([example.status, example.json.code, example.json.message], [400, "E1", text]);
    // A text that can't be any other one stays
    assert.equal((await send({ 400: problem({ type: "object", properties: { message: { enum: ["Bad"] }, detail: { type: "string" } } }) })).json.message, "Bad");
    assert.equal((await send({ 400: problem({ type: "object", properties: { message: { type: "string", maxLength: 9 } } }) })).json.message.length < 10, true);
    const list = await send({ 400: problem({ type: "array", items: { type: "string" } }) });
    assert.deepEqual([Array.isArray(list.json), JSON.parse(list.headers["x-mock-issues"] as string).length], [true, 1]);
  });

  it("with the status that the operation has for it", async () => {
    const one = problem({ type: "object" });
    const status = async (responses: object, options?: object) => (await send(responses, {}, undefined, undefined, options)).status;
    assert.deepEqual([await status({ 400: one }), await status({ 400: one, 422: one }), await status({ "4XX": one }), await status({ 404: one }), await status({ default: one }), await status({ 400: one, 409: one }, { invalidStatus: 409 }), await status({ 422: one }, { invalidStatus: 400 })], [400, 422, 422, 422, 422, 409, 422]);
    assert.match((await send({ 404: one })).json.title, /breaks the contract/);
  });

  it("whatever it accepts, and as a problem when the contract has no body for it or none can be made", async () => {
    const xml = { description: "Wrong", content: { "application/xml": { schema: { type: "object" } } } };
    assert.equal((await send({ 422: problem({ type: "object" }) }, {}, undefined, { accept: "application/json" })).headers["content-type"], "application/problem+json");
    for (const response of [{ description: "Wrong" }, { description: "Wrong", content: { "application/json": {} } }, xml, problem({ $ref: "#/nowhere" })]) {
      const a = await send({ 422: response });
      assert.deepEqual([a.status, a.json.issues], [422, a.issues], JSON.stringify(response));
    }
    const { call } = await mockOf({ swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { parameters: [{ name: "n", in: "query", type: "integer" }], responses: { 200: { description: "OK" }, 400: { description: "Wrong" } } } } } });
    const old = call("GET", "/a?n=x");
    assert.deepEqual([old.status, old.body, JSON.parse(old.headers["x-mock-issues"] as string)[0].name], [400, "", "n"]);
  });

  it("without values of the request, and with a header that isn't too long", async () => {
    const schema = { type: "object", properties: { detail: { type: "string" } }, additionalProperties: false };
    const sent = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${"é".repeat(300)}${i}`, "geheim"]));
    const { call } = await mockOf(api({ "/a": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { a: {} }, additionalProperties: false } } } }, responses: { 422: problem(schema) } } } }));
    const a = call("POST", "/a", { "content-type": "application/json" }, JSON.stringify(sent));
    const header = a.headers["x-mock-issues"] as string;
    assert.ok(header.length <= 4000 && /^[\x20-\x7e]+$/.test(header) && JSON.parse(header).length > 0);
    assert.doesNotMatch(JSON.stringify(a), /geheim/);
  });
});

describe("mock: what the contract doesn't have", () => {
  const warned = (a: MockAnswer) => (a.warnings ?? []).map((w) => w.message);
  const query = (...parameters: object[]) => ({ parameters: parameters.map((p) => ({ in: "query", schema: { type: "string" }, ...p })), ...OK });

  it("query parameters are told, with the likely name, and refused with strict", async () => {
    const doc = api({ "/orders": { get: query({ name: "status" }) } });
    const a = (await mockOf(doc)).call("GET", "/orders?stauts=DONE&x=secret&__code=200&secret");
    assert.deepEqual([a.status, warned(a)], [200, ['Query parameter "stauts" isn\'t in the contract. Did you mean "status"?', 'Query parameter "x" isn\'t in the contract', "A query parameter without a value isn't in the contract"]]);
    const strict = (await mockOf(doc, {}, { strict: true })).call("GET", "/orders?stauts=DONE");
    assert.deepEqual([strict.status, rules(strict), strict.issues?.[0]?.severity, strict.warnings], [422, ["parameter-unknown stauts"], "error", undefined]);
  });

  it("knows all that a query can have", async () => {
    const object = { type: "object", properties: { a: {}, b: {} } };
    const { call } = await mockOf(
      api(
        {
          "/deep": { get: query({ name: "filter", style: "deepObject", schema: object }) },
          "/spread": { get: query({ name: "filter", schema: object }) },
          "/free": { get: query({ name: "filter", schema: { type: "object", additionalProperties: { type: "string" } } }) },
          "/aws?acl": { get: query({ name: "X" }) },
        },
        { components: { securitySchemes: { key: { type: "apiKey", in: "query", name: "api_key" } } } },
      ),
    );
    const names = (url: string) => (call("GET", url).warnings ?? []).map((w) => w.name);
    assert.deepEqual([names("/deep?filter[a]=1&filter[b]=2&api_key=1&other[a]=1"), names("/spread?a=1&b=2&c=3"), names("/free?anything=1"), names("/aws?acl&X=1&Y=2")], [["other[a]"], ["c"], [], ["Y"]]);
  });

  it("leaves out what a variant or a subtype can have, and a value without a name", async () => {
    const Pet = { type: "object", required: ["petType"], properties: { petType: { type: "string" }, name: {} }, discriminator: { propertyName: "petType", mapping: { cat: "#/components/schemas/Cat" } } };
    const Cat = { allOf: [{ $ref: "#/components/schemas/Pet" }, { type: "object", properties: { huntingSkill: {} } }] };
    const json = (schema: object) => ({ post: { requestBody: { content: { "application/json": { schema } } }, ...OK } });
    const a = { type: "object", properties: { a: { type: "string" } } };
    const filter = { name: "filter", schema: { oneOf: [{ type: "string" }, a] } };
    const { call } = await mockOf(
      api(
        { "/pet": json({ $ref: "#/components/schemas/Pet" }), "/cat": json({ $ref: "#/components/schemas/Cat" }), "/free": json({ anyOf: [a, { type: "object" }] }), "/parts": json({ ...a, anyOf: [{ required: ["a"] }, { required: ["b"] }] }), "/q": { get: query(filter) } },
        { components: { schemas: { Pet, Cat } } },
      ),
      {},
      { strict: true },
    );
    const post = (url: string, body: object) => call("POST", url, { "content-type": "application/json" }, JSON.stringify(body)).status;
    assert.deepEqual([post("/pet", { petType: "cat", huntingSkill: "lazy" }), post("/cat", { petType: "cat", huntingSkill: "lazy" }), post("/cat", { petType: "cat", huntingSkil: "lazy" }), post("/free", { anything: 1 }), post("/parts", { a: "x" }), post("/parts", { a: "x", c: 1 })], [200, 200, 422, 200, 200, 422]);
    assert.deepEqual([call("GET", "/q?filter=abc").status, call("GET", "/q?a=1").status], [200, 200]);
    assert.equal(call("GET", "/q?c2VjcmV0dG9rZW4=").issues?.[0]?.message, "A query parameter without a value isn't in the contract");
  });

  it("compares every way to write names, and only those", async () => {
    const json = (schema: object) => ({ post: { requestBody: { content: { "application/json": { schema } } }, ...OK } });
    const a = { type: "object", properties: { a: {} } };
    const form = { type: "object", properties: { m: { type: "object", additionalProperties: { type: "string" } } } };
    const { call } = await mockOf(
      api({
        "/dependent": json({ ...a, dependentRequired: { a: ["b"] } }),
        "/list": json({ anyOf: [{ type: "array", items: a }, { type: "array" }] }),
        "/all": json({ anyOf: [a, { allOf: [{ type: "object" }] }] }),
        "/one": json(a),
        "/form": { post: { requestBody: { content: { "application/x-www-form-urlencoded": { schema: form, encoding: { m: { style: "form", explode: true } } } } }, ...OK } },
        "/deep": { get: query({ name: "filter", style: "deepObject", schema: { type: "object", properties: { status: { type: "string" } } } }) },
      }),
      {},
      { strict: true },
    );
    const post = (url: string, body: string, type = "json") => call("POST", url, { "content-type": `application/${type}` }, body).status;
    assert.deepEqual([post("/dependent", '{"a":1,"b":2}'), post("/list", '[{"b":1}]'), post("/all", '{"z":1}'), post("/form", "k=1", "x-www-form-urlencoded")], [200, 200, 200, 200]);
    assert.deepEqual([post("/one", '\uFEFF{"a":1}'), post("/one", '\uFEFF{"b":1}')], [200, 422]);
    assert.equal(call("GET", "/deep?filter[status]=1").status, 200);
    assert.equal(call("GET", "/deep?filter[stauts]=1").issues?.[0]?.message, 'Query parameter "filter[stauts]" isn\'t in the contract. Did you mean "filter[status]"?');
  });

  it("properties are told at any depth, unless any are allowed or they are refused already", async () => {
    const schema = {
      type: "object",
      required: ["later"],
      properties: { name: { type: "string" }, lines: { type: "array", items: { $ref: "#/components/schemas/Line" } }, meta: { type: "object", additionalProperties: { type: "object", properties: { x: {} } } }, any: {}, closed: { type: "object", properties: { a: {} }, additionalProperties: false } },
    };
    const Line = { allOf: [{ type: "object", properties: { sku: {} } }, { oneOf: Array.from({ length: 20 }, (_, i) => ({ type: "object", required: [`v${i}`], properties: { [`v${i}`]: {} } })) }] };
    const { call } = await mockOf(api({ "/a": { post: { requestBody: { content: { "application/json": { schema }, "application/x-www-form-urlencoded": { schema: { type: "object", properties: { name: {} } } } } }, ...OK } } }, { components: { schemas: { Line } } }));
    const send = (body: object) => call("POST", "/a", { "content-type": "application/json" }, JSON.stringify(body));
    const a = send({ later: 1, nmae: 1, lines: [{ sku: 1, v19: 1 }, { sku: 1, v2: 1, skuu: 1 }], meta: { k: { x: 1, y: 1 } }, any: { z: 1 } });
    assert.equal(a.status, 200);
    assert.deepEqual(a.warnings?.map((w) => w.pointer).sort(), ["/lines/1/skuu", "/meta/k/y", "/nmae"]);
    assert.ok(warned(a).includes('The body at /lines/1: property "skuu" isn\'t in the contract. Did you mean "sku"?'));
    const wrong = send({ later: 1, closed: { b: 1 } });
    assert.deepEqual([rules(wrong), wrong.warnings], [["body-valid body/closed/b"], undefined]);
    assert.deepEqual(warned(call("POST", "/a", { "content-type": "application/x-www-form-urlencoded" }, "name=a&nam=b")), ['Form field "nam" isn\'t in the contract. Did you mean "name"?']);
  });
});

describe("mock: how long to wait", () => {
  const integer = { type: "integer", minimum: 1, maximum: 100_000 };
  const busy = (properties: object, header: object = { schema: integer }) => {
    const answer = { description: "Busy", headers: { "Retry-After": header }, content: { "application/json": { schema: { type: "object", required: Object.keys(properties), properties } } } };
    return mockOf(api({ "/a": { get: { responses: { 200: { description: "OK" }, 429: answer, 503: answer, 500: answer } } } }));
  };
  const ask = async (mock: ReturnType<typeof busy>, prefer = "code=429") => {
    const { status, headers, body } = (await mock).call("GET", "/a", { prefer });
    assert.equal(status, Number(/\d+/.exec(prefer)?.[0]));
    return { header: Number(headers["retry-after"]), body: JSON.parse(body as string) };
  };
  it("is the same in the header and the body of a 429 and a 503", async () => {
    const mock = busy({ retryAfter: integer, retry_after: integer, retryAfterSeconds: { type: "number" }, retryAfterMs: { type: "integer" }, retryAfterMinutes: integer, error: { type: "object", required: ["retry_after"], properties: { retry_after: integer } } });
    for (const prefer of ["code=429", "code=503", "code=429, dynamic=true", "code=429, seed=5"]) {
      const { header, body } = await ask(mock, prefer);
      assert.ok(header > 0);
      assert.deepEqual([body.retryAfter, body.retry_after, body.retryAfterSeconds, body.retryAfterMs, body.error.retry_after], [header, header, header, header * 1000, header], prefer);
    }
    const other = await ask(mock, "code=500");
    assert.notEqual(other.body.retryAfter, other.header);
  });
  it("takes the example of the header, and leaves those of the body", async () => {
    const { header, body } = await ask(busy({ retryAfter: integer, retryAfterSeconds: { ...integer, example: 7 } }, { schema: integer, example: 30 }));
    assert.deepEqual([header, body], [30, { retryAfter: 30, retryAfterSeconds: 7 }]);
    const said = { schema: integer, example: 30 };
    const whole = (example: object) => ({ type: "object", required: ["retryAfter"], properties: { retryAfter: integer }, ...example });
    const written = await ask(busy({ retryAfter: { ...integer, examples: [7] }, error: whole({ example: { retryAfter: 8 } }), other: whole({ examples: [{ retryAfter: 9 }] }), retry_after: { allOf: [integer, { example: 6 }] } }, said));
    assert.deepEqual(written.body, { retryAfter: 7, error: { retryAfter: 8 }, other: { retryAfter: 9 }, retry_after: 6 });
    // Without examples, they are made up like the rest
    const { body: made } = await ask(busy({ retryAfter: { ...integer, examples: [7] }, error: whole({ example: { retryAfter: 8 } }) }, said), "code=429, dynamic=true");
    assert.equal(made.retryAfter, made.error.retryAfter);
  });
  it("is the same in each item of a stream", async () => {
    const answer = { description: "Busy", headers: { "Retry-After": { schema: integer, example: 30 } }, content: { "application/jsonl": { itemSchema: { type: "object", required: ["retryAfter"], properties: { retryAfter: integer } } } } };
    const { call } = await mockOf({ ...api({ "/a": { get: { responses: { 429: answer } } } }), openapi: "3.2.0" });
    assert.deepEqual(JSON.parse(call("GET", "/a", { prefer: "code=429" }).body as string), { retryAfter: 30 });
  });
  it("finds the property in every part that describes it", async () => {
    const error = (properties: object) => ({ properties: { error: { type: "object", required: Object.keys(properties), properties } } });
    const both = { type: "object", required: ["error"], allOf: [error({ code: { type: "string" } }), error({ retryAfter: integer, retry_after: { enum: [10, 30, 60] } })] };
    const { body } = await ask(busy({ both }, { schema: integer, example: 30 }));
    assert.deepEqual([body.both.error.retryAfter, body.both.error.retry_after, typeof body.both.error.code], [30, 30, "string"]);  });
  it("leaves the body alone if the value wouldn't fit, or the header has a date", async () => {
    const small = await ask(busy({ retryAfter: { type: "integer", minimum: 1, maximum: 5 }, retry_after: integer }, { schema: integer, example: 30 }));
    assert.ok(small.body.retryAfter <= 5);
    assert.equal(small.body.retry_after, 30); // the others still have it
    const without = await ask(busy({ retryAfter: { type: "integer" } }, { schema: { type: "string" }, example: "soon" }));
    const date = await ask(busy({ retryAfter: { type: "integer" } }, { schema: { type: "string" }, example: "Fri, 25 Dec 2026 19:00:00 GMT" }));
    assert.deepEqual(date.body, without.body);
    // What one value can be may depend on the others
    const never = { type: "object", required: ["retryAfter"], properties: { retryAfter: integer }, not: { properties: { retryAfter: { const: 30 } } } };
    assert.notEqual((await ask(busy({ never }, { schema: integer, example: 30 }))).body.never.retryAfter, 30);
  });
});

describe("mock: generated answers take over what the request has", () => {
  const body = (schema: object) => ({ requestBody: { content: { "application/json": { schema } } } });
  const answer = (schema: object, more: object = {}) => ({ responses: { 201: { description: "OK", content: { "application/json": { schema, ...more } } } } });
  const post = { "content-type": "application/json" };

  it("from the body, by the same name and level, if it is valid", async () => {
    const Line = { type: "object", required: ["sku"], properties: { sku: { type: "string" }, qty: { type: "integer" }, price: { type: "number" } } };
    const Order = { type: "object", required: ["id", "count"], properties: { id: { type: "string" }, productId: { type: "string", example: "cedar" }, count: { type: "integer" }, lines: { type: "array", items: Line }, tags: { type: "array", items: { type: "string" } }, meta: { type: "object", additionalProperties: { type: "string" } }, address: { type: "object", properties: { city: { type: "string" }, id: { type: "integer" } } }, state: { enum: ["NEW"] }, secret: { type: "string", writeOnly: true } } };
    const { call } = await mockOf(api({ "/orders": { post: { ...body({ type: "object" }), ...answer(Order) } } }));
    const sent = { productId: "lamp", count: 7, lines: [{ sku: "a", qty: 1 }, { sku: "b", qty: 2 }], tags: ["x", "y", "z"], meta: { k: "v" }, address: { city: "Oslo", id: "no number" }, state: "DONE", secret: "s", unknown: 1 };
    const ask = () => call("POST", "/orders", post, JSON.stringify(sent));
    const { json, status, issues } = ask();
    assert.deepEqual([status, issues, json.productId, json.count, json.tags, json.meta, json.address.city, typeof json.address.id, json.state, json.secret, json.unknown], [201, undefined, "lamp", 7, sent.tags, sent.meta, "Oslo", "number", "NEW", undefined, undefined]);
    assert.deepEqual(json.lines.map((l: Json) => [l.sku, l.qty, typeof l.price]), [["a", 1, "number"], ["b", 2, "number"]]);
    assert.equal(ask().body, ask().body);
  });

  it("from the path, with the type of the answer, and from the query for lists", async () => {
    const Order = { type: "object", required: ["id", "status"], properties: { id: { type: "integer" }, status: { type: "string", enum: ["OPEN", "DONE"] } } };
    const get = (schema: object, more: object = {}) => ({ get: { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }].filter(() => more === Order), responses: answer(schema).responses } });
    const status = { name: "status", in: "query", schema: { type: "array", items: { type: "string" } }, explode: false };
    const { call } = await mockOf(api({ "/orders/{id}": get(Order, Order), "/orders": { get: { parameters: [status], ...answer({ type: "array", minItems: 2, items: Order }) } }, "/pages": { get: { parameters: [status], ...answer({ type: "object", properties: { status: { type: "string" }, items: { type: "array", items: Order } } }) } } }));
    assert.equal(call("GET", "/orders/42").json.id, 42);
    assert.deepEqual(call("GET", "/orders?status=DONE,OPEN").json.map((o: Json) => o.status), ["DONE", "DONE"]);
    const page = call("GET", "/pages?status=DONE").json;
    assert.equal(page.items[0].status, "DONE");
    assert.notEqual(page.status, "DONE");
    assert.equal(call("GET", "/orders?status=OTHER").json[0].status, call("GET", "/orders").json[0].status);
  });

  it("chooses the variant that the request is about", async () => {
    const pay = (type: string, name: string) => ({ type: "object", required: ["type", name], properties: { type: { const: type }, [name]: { type: "string" } } });
    const schemas = { Card: pay("card", "number"), Bank: pay("bank", "iban"), Pay: { oneOf: [{ $ref: "#/components/schemas/Card" }, { $ref: "#/components/schemas/Bank" }], discriminator: { propertyName: "type", mapping: { card: "#/components/schemas/Card", bank: "#/components/schemas/Bank" } } } };
    const Pay = { $ref: "#/components/schemas/Pay" };
    const { call } = await mockOf(api({ "/pay": { post: { ...body(Pay), ...answer(Pay) } } }, { components: { schemas } }));
    for (const sent of [{ type: "bank", iban: "NO1" }, { type: "card", number: "1" }]) assert.deepEqual(call("POST", "/pay", post, JSON.stringify(sent)).json, sent);
  });

  it("chooses a variant for each item, and among many", async () => {
    const kind = (i: number, more: object = {}) => ({ type: "object", required: ["type", `f${i}`], properties: { type: { type: "string", enum: [`t${i}`] }, [`f${i}`]: { type: "string" }, ...more } });
    const Any = { oneOf: Array.from({ length: 12 }, (_, i) => kind(i, { amount: { type: "integer" } })) };
    const { call } = await mockOf(api({ "/pay": { post: { ...body({}), ...answer({ type: "object", properties: { items: { type: "array", items: Any }, one: Any } }) } } }));
    const sent = { items: [{ type: "t1", f1: "x", amount: 1 }, { type: "t11", f11: "y", amount: 2 }], one: { type: "t7", f7: "z", amount: 3 } };
    assert.deepEqual(call("POST", "/pay", post, JSON.stringify(sent)).json, sent);
  });

  it("keeps the name of a subtype, the entries of a map, and items that nobody describes", async () => {
    const text = { type: "string" };
    const Pet = { type: "object", required: ["petType"], properties: { petType: text, name: text }, discriminator: { propertyName: "petType" } };
    const Cat = { type: "object", required: ["kind", "purrs"], properties: { kind: text, purrs: { type: "boolean" } } };
    const Dog = { type: "object", required: ["kind", "barks"], properties: { kind: text, barks: { type: "boolean" } } };
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const One = { oneOf: [ref("Dog"), ref("Cat")], discriminator: { propertyName: "kind", mapping: { cat: ref("Cat").$ref, kitty: ref("Cat").$ref, dog: ref("Dog").$ref } } };
    const many = { oneOf: Array.from({ length: 8 }, (_, i) => ({ type: "object", required: [`f${i}`], properties: { [`f${i}`]: text }, additionalProperties: false })) };
    const map = { type: "object", additionalProperties: text };
    const schemas: Record<string, object> = { pet: ref("Pet"), one: One, many, map, mixed: { ...map, properties: { a: text } }, open: { type: "object", properties: { data: {}, arr: { type: "array" } } } };
    const { call } = await mockOf(api(Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [`/${name}`, { post: { ...body({}), ...answer(schema) } }])), { components: { schemas: { Pet, Cat, Dog } } }));
    for (const [name, sent] of Object.entries({ pet: { petType: "cat", name: "Tom" }, one: { kind: "kitty", purrs: true }, many: { f7: "mine" }, map: { env: "prod" }, mixed: { a: "1", env: "prod" }, open: { data: [{ a: 1 }], arr: [{ a: 1 }] } })) assert.deepEqual(call("POST", `/${name}`, post, JSON.stringify(sent)).json, sent, name);
  });

  it("puts what a list is asked for into the example of its items", async () => {
    const Order = { type: "object", properties: { id: { type: "string" }, status: { type: "string" } }, example: { id: "1", status: "OPEN" } };
    const { call } = await mockOf(api({ "/o": { get: { parameters: [{ name: "status", in: "query", schema: { type: "string" } }], ...answer({ type: "object", properties: { data: { type: "array", items: Order } } }) } } }));
    assert.deepEqual([call("GET", "/o?status=DONE").json, call("GET", "/o").json], [{ data: [{ id: "1", status: "DONE" }] }, { data: [{ id: "1", status: "OPEN" }] }]);
  });

  it("also of what is inside itself, but not of what is very deep or large", async () => {
    const Node = { type: "object", required: ["name"], properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } }, meta: { type: "object" } } };
    const { call } = await mockOf(api({ "/tree": { post: { requestBody: { content: { "application/json": {} } }, ...answer({ $ref: "#/components/schemas/Node" }) } } }, { components: { schemas: { Node } } }));
    const tree = { name: "a", children: [{ name: "b", children: [{ name: "c", children: [], meta: {} }], meta: {} }], meta: { k: 1 } };
    assert.deepEqual(call("POST", "/tree", post, JSON.stringify(tree)).json, tree);
    for (const deep of [`${'{"a":'.repeat(5000)}1${"}".repeat(5000)}`, `${'{"a":'.repeat(900)}[1${",1".repeat(100_000)}]${"}".repeat(900)}`]) {
      const a = call("POST", "/tree", post, `{"name":"mine","meta":${deep}}`);
      assert.deepEqual([a.status, a.body.length < 1000], [201, true]);
    }
  });

  it("but not in examples, in errors that are asked for, or when the whole wouldn't be valid", async () => {
    const schema = { type: "object", required: ["a"], properties: { a: { type: "integer" }, message: { type: "string" } } };
    const { call } = await mockOf(api({ "/example": { post: { ...body({}), ...answer(schema, { example: { a: 1 } }) } }, "/schema": { post: { ...body({}), ...answer({ ...schema, example: { a: 2 } }) } }, "/error": { post: { ...body({}), responses: { 201: { description: "OK" }, 409: { description: "No", content: { "application/json": { schema } } } } } }, "/not": { post: { ...body({}), ...answer({ ...schema, not: { required: ["a"], properties: { a: { const: 7 } } } }) } } }));
    const ask = (url: string) => call("POST", url, post, '{"a":7,"message":"mine"}');
    assert.deepEqual([ask("/example").json, ask("/schema").json], [{ a: 1 }, { a: 2 }]);
    assert.notEqual(ask("/error?__code=409").json.message, "mine");
    assert.deepEqual([ask("/not").status, ask("/not").json.a === 7], [201, false]);
  });
});
