import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { packs } from "../src/runner.ts";
import { openSession, parseMarkdown, readPage } from "@apiward/docs";
import { namesOf, sameOperation } from "../../docs/src/apis.ts";
import { textFor } from "../../engine/src/schema/pattern.ts";
import { MB, quick } from "./slow-input.ts";

describe("text made to be slow: mocks, requests and the documentation", () => {
  it("patterns to make text for", () => {
    for (const pattern of ["(".repeat(500), "(a*)*".repeat(100), "((a{999}){999}){999}", "(){999999}", "[".repeat(500), "a|".repeat(250), "[\\u0000-\\uffff]{9999}", "(?<".repeat(160)]) quick(pattern.slice(0, 20), () => textFor(pattern, () => 0.99, 1000));
  });

  it("mocks of APIs made to be slow", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const schemas: Record<string, object> = {
      branches: { type: "object", required: ["a", "b", "c"], properties: { a: { $ref: "#/components/schemas/branches" }, b: { $ref: "#/components/schemas/branches" }, c: { $ref: "#/components/schemas/branches" } } },
      optional: { type: "object", properties: Object.fromEntries(each(30, (i) => [`p${i}`, { $ref: `#/components/schemas/wide${i % 3}` }])) },
      ...Object.fromEntries(each(3, (k) => [`wide${k}`, { type: "object", properties: Object.fromEntries(each(30, (i) => [`p${i}`, { $ref: `#/components/schemas/wide${(k + 1) % 3}` }])) }])),
      circle: { allOf: [{ $ref: "#/components/schemas/circle2" }] },
      circle2: { allOf: [{ $ref: "#/components/schemas/circle" }] },
      all: { allOf: each(5000, (i) => ({ type: "object", properties: { [`p${i}`]: { type: "string" } } })) },
      doubled: { oneOf: each(2000, (i) => ({ type: "integer", minimum: i, maximum: i - 1 })) },
      large: { type: "array", minItems: 1_000_000_000, items: {} },
      long: { type: "string", minLength: 1_000_000_000 },
      unique: { type: "array", minItems: 1000, uniqueItems: true, items: { enum: each(100, String) } },
    };
    const paths = {
      ...Object.fromEntries(Object.keys(schemas).map((name) => [`/s/${name}`, { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } } } } } }])),
      ...Object.fromEntries(each(5000, (i) => [`/r${"/{a}-{b}".repeat(5)}/${i}`, { get: { responses: { 200: { description: "OK" } } } }])),
    };
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify(api) }));
    const mock = openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422 });
    const ask = (path: string, headers: Record<string, string> = {}, query = "") => {
      const found = mock.find("GET", path);
      if (found !== undefined && "answer" in found) found.answer({ path, query, headers, body: "" });
    };
    for (const name of Object.keys(schemas)) quick(name, () => ask(`/s/${name}`));
    quick("a long path", () => ask(`/r${`/${"-".repeat(3000)}`.repeat(5)}/x`));
    quick("long headers and query", () => ask("/s/long", { accept: "a/b;q=1,".repeat(2000), prefer: "code=;,".repeat(2000), cookie: ";=".repeat(8000) }, "&=%".repeat(5000)));
  });

  it("a mock's answer that says how long to wait in thousands of ways", async () => {
    const names = Array.from({ length: 10_000 }, (_, i) => `retry${"_".repeat((i % 50) + 1)}after${"-".repeat(Math.floor(i / 50))}`);
    const schema = { type: "object", required: names, properties: Object.fromEntries(names.map((name) => [name, { type: "integer" }])) };
    const busy = { description: "Busy", headers: { "Retry-After": { schema: { type: "integer" }, example: 30 } }, content: { "application/json": { schema } } };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 429: busy } } } } }) }));
    const found = openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422 }).find("GET", "/a");
    assert.ok(found !== undefined && "answer" in found);
    const { status, body } = quick("the answer", () => found.answer({ path: "/a", query: "", headers: { prefer: "code=429" }, body: "" }));
    assert.equal(status, 429);
    assert.deepEqual(new Set(Object.values(JSON.parse(body))), new Set([30]));
  });

  it("requests to fill in for operations made to be slow", async () => {
    const n = 10_000;
    const names = Array.from({ length: n }, (_, i) => `p${i}`);
    const OK = { responses: { 200: { description: "OK" } } };
    const query = names.map((name) => ({ name, in: "query", required: true, schema: { type: "integer" } }));
    const deep = names.map((name) => ({ name, in: "query", required: true, style: "deepObject", schema: { type: "object", required: ["a"], properties: { a: { type: "integer" } } } }));
    const form = { type: "object", required: names, properties: Object.fromEntries(names.map((name) => [name, { type: "integer" }])) };
    const targets = Object.fromEntries(names.slice(0, 500).map((t) => [`/t#${t}`, { post: { ...OK, parameters: [{ name: "x-t", in: "header", required: true, schema: { enum: [t] } }], requestBody: { content: { "application/json": { schema: { type: "array", items: { type: "integer" } } } } } } }]));
    const paths = { [names.map((name) => `/{${name}}`).join("")]: { get: OK }, "/q": { get: { ...OK, parameters: query } }, "/d": { get: { ...OK, parameters: deep } }, "/f": { post: { ...OK, requestBody: { content: { "application/x-www-form-urlencoded": { schema: form } } } } }, "/{{{": { get: OK }, [`/${"{".repeat(100_000)}`]: { get: OK }, ...targets };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths }) }));
    const mock = openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422 });
    for (const op of mock.operations.slice(0, 6)) {
      // Each step on its own: CI is several times slower than most computers
      const name = `${op.method} ${op.path.slice(0, 20)}`;
      const { fields, bodies } = quick(`${name}: form`, () => op.form());
      // Generated data has a limit, and this form is over it
      const body = op.path === "/f" ? { type: "application/x-www-form-urlencoded", value: names.map((n) => `${n}=1`).join("&") } : bodies[0];
      const request = quick(`${name}: request`, () => op.request(fields, body));
      quick(`${name}: answer`, () => {
        const found = mock.find(op.method, request.path);
        if (found === undefined || !("answer" in found)) return;
        const { status, reason, issues } = found.answer(request);
        assert.equal(status, 200, `${name}: ${reason?.slice(0, 200)} ${issues?.[0]?.message}`);
      });
    }
    const body = JSON.stringify(Array.from({ length: 200_000 }, (_, i) => i));
    quick("many operations at one path", () => {
      const found = mock.find("POST", "/t");
      assert.ok(found !== undefined && "answer" in found);
      assert.equal(found.answer({ path: "/t", query: "", headers: { "x-t": "p499", "content-type": "application/json" }, body }).status, 200);
    });
  });

  it("requests that a mock has to compare with its contract", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas: Record<string, object> = {
      // Each level has all of them again
      mesh: { anyOf: each(300, (i) => ref(`mesh${i}`)) },
      ...Object.fromEntries(each(300, (i) => [`mesh${i}`, { type: "object", properties: { a: ref("mesh"), [`b${i}`]: { type: "string" } } }])),
      all: { anyOf: each(4000, (i) => ref(`all${i}`)) },
      ...Object.fromEntries(each(4000, (i) => [`all${i}`, { allOf: [ref("all")], properties: { a: { allOf: [ref("all")], title: String(i) } } }])),
      circle: { allOf: [ref("circle")], properties: { a: ref("circle") } },
      wide: { type: "object", properties: Object.fromEntries(each(20_000, (i) => [`property${i}`, { type: "string" }])) },
      lists: { type: "array", items: { anyOf: each(200, (i) => ({ type: "object", required: ["a"], properties: { a: { type: "string", minLength: i % 3 } } })) } },
      parts: { anyOf: each(2000, (i) => ({ type: "array", items: { type: "object", properties: { [`a${i}`]: {} } } })) },
      rows: { type: "array", items: { oneOf: each(3, () => ({ type: "object", properties: Object.fromEntries(each(20_000, (i) => [`p${i}`, { type: "string" }])) })) } },
      choice: { oneOf: each(50, (i) => ({ type: "object", required: ["kind", "list"], properties: { kind: { const: i }, list: { type: "array", items: { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } } } } } })) },
    };
    const problem = { description: "Wrong", content: { "application/json": { schema: { type: "object", properties: { message: { type: "string", maxLength: 3 }, detail: { enum: ["a"] } }, additionalProperties: false } } } };
    const responses = (name: string) => ({ 200: { description: "OK", content: { "application/json": { schema: ref(name) } } }, 400: problem });
    const names = each(5000, (i) => `parameter${i}`);
    const paths = {
      ...Object.fromEntries(Object.keys(schemas).filter((n) => !/\d/.test(n)).map((name) => [`/${name}`, { post: { requestBody: { content: { "application/json": { schema: ["choice", "lists", "rows"].includes(name) ? {} : ref(name) } } }, responses: responses(name) } }])),
      "/query": { get: { parameters: names.map((name) => ({ name, in: "query", schema: { type: "string" } })), responses: responses("wide") } },
    };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) }));
    for (const strict of [false, true]) {
      const mock = openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422, strict });
      const ask = (method: string, path: string, query: string, body: string) => {
        const found = mock.find(method, path);
        assert.ok(found !== undefined && "answer" in found);
        return quick(`${path}, strict: ${strict}`, () => found.answer({ path, query, headers: { "content-type": "application/json" }, body }), 5000);
      };
      const deep = (n: number) => `${'{"a":'.repeat(n)}{"zz":1}${"}".repeat(n)}`;
      ask("POST", "/mesh", "", deep(400));
      ask("POST", "/all", "", deep(20));
      ask("POST", "/circle", "", deep(400));
      ask("POST", "/wide", "", JSON.stringify(Object.fromEntries(each(20_000, (i) => [`propertx${i}`, "a"]))));
      ask("POST", "/lists", "", JSON.stringify(each(50_000, () => ({ a: "abc" }))));
      ask("POST", "/parts", "", JSON.stringify(each(300_000, () => ({}))));
      ask("POST", "/rows", "", JSON.stringify(each(1000, () => ({ p0: "a" }))));
      ask("POST", "/choice", "", JSON.stringify({ kind: 49, list: each(1000, (i) => ({ a: i, b: i })) }));
      ask("GET", "/query", each(5000, (i) => `parametre${i}=1`).join("&"), "");
      ask("GET", "/query", "a[".repeat(50_000), "");
    }
  });

  it("Markdown for the documentation", () => {
    for (const part of ["*a ", "**a ", "_a ", "`a ``", "[a](", "[", "![", "](", "<br", "http://", "- ", "> ", "|a", "\\", "a|b\n|-|\n", "- a\n\n", "1. a\n  ", "```\n", "* * ", "___ x", "[*_`", " ", "\n", "#"]) quick(`Markdown ${JSON.stringify(part)}`, () => parseMarkdown(part.repeat(MB / 4 / part.length)));
    for (const part of ["![a](b ", "![](", "[a](#b)", "---\n", "title: \"", "# "]) quick(`a page ${JSON.stringify(part)}`, () => {
      const long = part.repeat(MB / 4 / part.length);
      readPage("a.md", `---\n${long}`, "https://a.test/a.md");
      readPage("a.md", `---\ntitle: "${long}\n---\n${long}`, "https://a.test/a.md");
    });
  });

  it("servers whose variables stand for each other", async () => {
    const variables = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`v${i}`, { default: `{v${i + 1}}{v${i + 1}}` }]));
    const servers = [{ url: "{v0}", variables }, { url: "{a}".repeat(MB / 10), variables: { a: { default: "b".repeat(MB) } } }, { url: "{".repeat(MB) }];
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, servers, paths: {} }) }));
    const urls = quick("docs", () => openapiPack.docs!(graph, "3.1.0").overview().servers.map((s) => s.url));
    assert.equal(urls[0], "{v1}{v1}");
    assert.ok(urls.every((u) => u.length <= 2000));
    quick("mock", () => openapiPack.mock!(graph, "3.1.0", { seed: 1, invalidStatus: 422 }).bases);
  });

  it("a collection of an operation with a long path and many parameters", async () => {
    const parameter = (name: string, where: string) => ({ name, in: where, required: true, schema: { type: "string" }, example: "x" });
    const many = Array.from({ length: 20_000 }, (_, i) => `a${i}`);
    const responses = { 200: { description: "OK" } };
    const paths = {
      [`/${many.map((n) => `{${n}}`).join("/")}`]: { get: { summary: "Same", parameters: many.map((n) => parameter(n, "path")), responses } },
      [`/b${"/{a}".repeat(20_000)}`]: { get: { summary: "Same", parameters: [parameter("a", "path"), ...many.slice(0, 4000).map((n) => parameter(n, "query"))], responses } },
    };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths }) }));
    const session = openSession([{ id: "a", pack: openapiPack, graph }], (uri) => uri);
    session.docs();
    for (const kind of ["postman", "bruno"] as const) assert.deepEqual(quick(kind, () => session.collection("a", kind))?.skipped, []);
  });

  it("a collection with credentials whose names become the same", async () => {
    const m = 5000;
    const keys = [...Array.from({ length: m }, (_, i) => `a__${m + i}`), ...Array.from({ length: m }, (_, i) => `a${String.fromCodePoint(0x4e00 + i)}`)];
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, components: { securitySchemes: Object.fromEntries(keys.map((name, i) => [`k${i}`, { type: "apiKey", in: "header", name }])) }, paths: { "/a": { get: { security: [Object.fromEntries(keys.map((_, i) => [`k${i}`, []]))], responses: {} } } } };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify(api) }));
    const session = openSession([{ id: "a", pack: openapiPack, graph }], (uri) => uri);
    session.docs();
    const file = quick("postman", () => session.collection("a", "postman"))!;
    assert.equal(new Set((JSON.parse(file.text) as { variable: { key: string }[] }).variable.map((v) => v.key)).size, 2 * m + 1);
  });

  it("a collection of many operations that share a long example", async () => {
    const paths = Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`/a${i}`, { post: { requestBody: { $ref: "#/components/requestBodies/b" }, responses: {} } }]));
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, components: { requestBodies: { b: { content: { "application/json": { example: "x".repeat(MB) } } } } }, paths };
    const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify(api) }));
    const session = openSession([{ id: "a", pack: openapiPack, graph }], (uri) => uri);
    session.docs();
    const file = quick("bruno", () => session.collection("a", "bruno"))!;
    assert.ok(file.skipped.length > 700 && file.skipped.length < 800);
    assert.ok(file.text.length < 25 * MB);
  });

  it("an operation of another version, with a long number in its path", () => {
    const path = `/v${"1".repeat(MB)}!`;
    assert.equal(quick("same", () => sameOperation([{ method: "GET", path }], "GET /v2/a")), undefined);
    assert.equal(quick("names", () => namesOf([path, `${path}a`])).length, 2);
  });

  it("patterns that can be met in very many ways, in examples and requests", async () => {
    const text = `${"a".repeat(5000)}!`;
    const schema = { type: "string", pattern: "^(a+)+$" };
    const paths = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`/a${i}`, { get: { parameters: [{ name: "q", in: "query", schema, example: text }], responses: { 200: { description: "OK" } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths }) });
    const start = performance.now();
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs });
    const ms = performance.now() - start;
    assert.equal(issues.filter((i) => /must match pattern/.test(i.message)).length, 300);
    assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
    const mock = openapiPack.mock?.(await openapiPack.assemble("mem:///a.json", host), "3.1.0", { seed: 1, invalidStatus: 422 });
    const operation = mock?.find("GET", "/a1");
    assert.ok(operation !== undefined && "answer" in operation);
    assert.equal(quick("a request", () => operation.answer({ path: "/a1", query: `q=${text}`, headers: {}, body: "" })).status, 422);
  });
});
