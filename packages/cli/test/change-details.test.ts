/** `details` of a change: the old and the new value, for programs. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { detailsOf, diffApis, MemoryHost, type Change, type ChangeCatalog, type DiffOptions, type FormatPack } from "@apiward/engine";
import { GRAPHQL_CHANGE_KINDS, graphqlPack } from "@apiward/format-graphql";
import { OPENAPI_CHANGE_KINDS, openapiPack } from "@apiward/format-openapi";

type Json = any;
/** What a reader of the JSON gets. */
const written = (value: unknown): Json => JSON.parse(JSON.stringify(value));

async function compare(before: string, after: string, options?: DiffOptions): Promise<Change[]> {
  const host = new MemoryHost({ "mem:///a.yaml": before, "mem:///b.yaml": after });
  const result = diffApis(await openapiPack.assemble("mem:///a.yaml", host), await openapiPack.assemble("mem:///b.yaml", host), openapiPack, options);
  assert.deepEqual(result.toolErrors, []);
  return written(result.changes);
}
const api = (operation: Json, more: Json = {}) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { post: { responses: { 204: { description: "OK" } }, ...operation } } }, ...more });
const param = (p: Json) => api({ parameters: [{ name: "p", in: "query", ...p }] });
const brief = (changes: readonly Change[]) => changes.map((c) => [c.kind, c.details]);

/** Every kind and field that any test here has seen, to compare with those that are declared. */
const seen = new Set<string>();
const note = (changes: readonly Change[]) => {
  for (const c of changes) if (c.details !== undefined) seen.add(`${c.kind} ${c.details.field}`);
  return brief(changes);
};
const schemas = async (before: Json, after: Json) => note(await compare(param({ schema: before }), param({ schema: after })));
const operations = async (before: Json, after: Json, more?: Json) => note(await compare(api(before, more), api(after, more)));

async function graphql(before: string, after: string) {
  const host = new MemoryHost({ "mem:///a.graphql": before, "mem:///b.graphql": after });
  const assemble = (uri: string) => graphqlPack.assembleFiles!([uri], host);
  return note(written(diffApis(await assemble("mem:///a.graphql"), await assemble("mem:///b.graphql"), graphqlPack).changes));
}

describe("the old and new value of a change", () => {
  it("limits, as numbers, and without a side that isn't set", async () => {
    const limits: [string, string, Json?][] = [
      ["maximum", "integer"], ["exclusiveMaximum", "integer"], ["maxLength", "string"], ["maxItems", "array"], ["maxProperties", "object"], ["maxContains", "array", { contains: { type: "string" } }],
      ["minimum", "integer"], ["exclusiveMinimum", "integer"], ["minLength", "string"], ["minItems", "array"], ["minProperties", "object"], ["minContains", "array", { contains: { type: "string" } }],
    ];
    for (const [field, type, more] of limits) {
      const [strict, loose] = field.toLowerCase().includes("max") ? [5, 10] : [10, 5];
      const at = (value?: number) => ({ type, ...more, ...(value !== undefined ? { [field]: value } : {}) });
      assert.deepEqual(await schemas(at(loose), at(strict)), [["constraint-tightened", { field, before: loose, after: strict }]]);
      assert.deepEqual(await schemas(at(strict), at(loose)), [["constraint-loosened", { field, before: strict, after: loose }]]);
      assert.deepEqual(await schemas(at(), at(strict)), [["constraint-tightened", { field, after: strict }]]);
      assert.deepEqual(await schemas(at(strict), at()), [["constraint-loosened", { field, before: strict }]]);
    }
    assert.deepEqual(await schemas({ type: "string", minLength: 0 }, { type: "string", minLength: 2 }), [["constraint-tightened", { field: "minLength", before: 0, after: 2 }]]);
    assert.deepEqual(await schemas({ type: "number", maximum: 1.5 }, { type: "number", maximum: 0.25 }), [["constraint-tightened", { field: "maximum", before: 1.5, after: 0.25 }]]);
  });

  it("multipleOf, uniqueItems and the limits of 3.0 that are true or false", async () => {
    const at = (multipleOf?: number) => ({ type: "integer", ...(multipleOf !== undefined ? { multipleOf } : {}) });
    assert.deepEqual(await schemas(at(2), at(4)), [["constraint-tightened", { field: "multipleOf", before: 2, after: 4 }]]);
    assert.deepEqual(await schemas(at(4), at()), [["constraint-loosened", { field: "multipleOf", before: 4 }]]);
    assert.deepEqual(await schemas(at(2), at(3)), [["constraint-changed", { field: "multipleOf", before: 2, after: 3 }]]);
    assert.deepEqual(await schemas({ type: "array" }, { type: "array", uniqueItems: true }), [["constraint-tightened", { field: "uniqueItems", after: true }]]);
    assert.deepEqual(await schemas({ type: "array", uniqueItems: true }, { type: "array", uniqueItems: false }), [["constraint-loosened", { field: "uniqueItems", before: true, after: false }]]);
    const old = (exclusiveMaximum: boolean) => param({ schema: { type: "integer", maximum: 5, exclusiveMaximum } }).replace("3.1.0", "3.0.3");
    assert.deepEqual(brief(await compare(old(false), old(true))), [["constraint-tightened", { field: "exclusiveMaximum", before: false, after: true }]]);
    assert.deepEqual(brief(await compare(old(true), old(false))), [["constraint-loosened", { field: "exclusiveMaximum", before: true, after: false }]]);
  });

  it("pattern, format and default", async () => {
    const text = (more: Json) => ({ type: "string", ...more });
    assert.deepEqual(await schemas(text({}), text({ pattern: "^a" })), [["pattern-added", { field: "pattern", after: "^a" }]]);
    assert.deepEqual(await schemas(text({ pattern: "^a" }), text({ pattern: "^b" })), [["pattern-changed", { field: "pattern", before: "^a", after: "^b" }]]);
    assert.deepEqual(await schemas(text({ pattern: "^a" }), text({})), [["pattern-removed", { field: "pattern", before: "^a" }]]);
    assert.deepEqual(await schemas(text({}), text({ format: "date" })), [["format-added", { field: "format", after: "date" }]]);
    assert.deepEqual(await schemas(text({ format: "date" }), text({ format: "uuid" })), [["format-changed", { field: "format", before: "date", after: "uuid" }]]);
    assert.deepEqual(await schemas(text({ format: "date" }), text({})), [["format-removed", { field: "format", before: "date" }]]);
    const number = (format?: string) => ({ type: "integer", ...(format !== undefined ? { format } : {}) });
    assert.deepEqual(await schemas(number("int32"), number("int64")), [["number-format-widened", { field: "format", before: "int32", after: "int64" }]]);
    assert.deepEqual(await schemas(number("int64"), number("int32")), [["number-format-narrowed", { field: "format", before: "int64", after: "int32" }]]);
    assert.deepEqual(await schemas(number(), number("int64")), [["number-format-described", { field: "format", after: "int64" }]]);
    for (const [before, after] of [[1, 2], [null, "a"], [{ a: [1] }, { a: [] }], [false, 0]]) assert.deepEqual(await schemas({ default: before }, { default: after }), [["default-changed", { field: "default", before, after }]]);
    // null is a value, and no default is none
    assert.deepEqual(await schemas({}, { default: null }), [["default-changed", { field: "default", after: null }]]);
  });

  it("enums: the one value, or the whole list", async () => {
    assert.deepEqual(await schemas({ enum: ["a", 1, null] }, { enum: ["a", { b: 1 }] }), [
      ["enum-value-removed", { field: "enum", before: 1 }],
      ["enum-value-removed", { field: "enum", before: null }],
      ["enum-value-added", { field: "enum", after: { b: 1 } }],
    ]);
    assert.deepEqual(await schemas({ type: "string" }, { type: "string", enum: ["a", "b"] }), [["enum-added", { field: "enum", after: ["a", "b"] }]]);
    assert.deepEqual(await schemas({ type: "string", const: "a" }, { type: "string" }), [["enum-removed", { field: "enum", before: ["a"] }]]);
    assert.deepEqual(await schemas({ "x-extensible-enum": ["a", "b"] }, { "x-extensible-enum": ["a"] }), [["enum-value-removed", { field: "x-extensible-enum", before: "b" }]]);
  });

  it("how parameters and form fields are written", async () => {
    const list = { schema: { type: "array", items: { type: "string" } } };
    const style = async (before: Json, after: Json) => note(await compare(param(before), param(after)));
    assert.deepEqual(await style(list, { ...list, explode: false }), [["request-parameter-style-changed", { field: "serialization", before: { style: "form", explode: true }, after: { style: "form", explode: false } }]]);
    assert.deepEqual(await style(list, { content: { "application/json": list } }), [["request-parameter-style-changed", { field: "serialization", before: { style: "form", explode: true }, after: { contentType: "application/json" } }]]);
    assert.deepEqual(await style({ schema: { type: "string" }, allowReserved: true }, { schema: { type: "string" } }), [["request-parameter-encoding-changed", { field: "allowReserved", before: true }]]);
    const form = (encoding: Json) => ({ requestBody: { content: { "application/x-www-form-urlencoded": { schema: { type: "object", properties: { f: list.schema } }, encoding: { f: encoding } } } } });
    assert.deepEqual(await operations(form({ style: "form" }), form({ style: "pipeDelimited", explode: false })), [["form-field-style-changed", { field: "serialization", before: { style: "form", explode: true }, after: { style: "pipeDelimited", explode: false } }]]);
    // Swagger 2.0 has other words for it
    const swagger = (collectionFormat: string) => JSON.stringify({ swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { parameters: [{ name: "p", in: "query", type: "array", items: { type: "string" }, collectionFormat }], responses: { 204: { description: "OK" } } } } } });
    assert.deepEqual(brief(await compare(swagger("multi"), swagger("tsv"))), [["request-parameter-style-changed", { field: "serialization", before: { style: "form", explode: true }, after: { style: "tabDelimited", explode: false } }]]);
  });

  it("statuses and media types", async () => {
    const statuses = (...keys: string[]) => ({ responses: Object.fromEntries(keys.map((k) => [k, { description: "OK" }])) });
    assert.deepEqual(await operations(statuses("200", "204"), statuses("204", "default", "4XX")), [
      ["response-success-status-removed", { field: "status", before: "200" }],
      ["response-status-added", { field: "status", after: "4XX" }],
      ["response-status-added", { field: "status", after: "default" }],
    ]);
    assert.deepEqual(await operations(statuses("204", "404"), statuses("204")), [["response-status-removed", { field: "status", before: "404" }]]);
    const hook = (...keys: string[]) => ({ webhooks: { w: { post: statuses(...keys) } } });
    assert.deepEqual(note(await compare(api({}, hook("200", "202")), api({}, hook("200", "201")))), [
      ["receiver-status-removed", { field: "status", before: "202" }],
      ["receiver-status-added", { field: "status", after: "201" }],
    ]);
    const types = (...names: string[]) => ({ requestBody: { content: Object.fromEntries(names.map((n) => [n, {}])) } });
    assert.deepEqual(await operations(types("application/json", "text/plain; charset=utf-8"), types("application/xml", "text/plain")), [
      ["media-type-removed", { field: "mediaType", before: "application/json" }],
      ["media-type-parameters-changed", { field: "mediaType", before: "text/plain; charset=utf-8", after: "text/plain" }],
      ["media-type-added", { field: "mediaType", after: "application/xml" }],
    ]);
  });

  it("GraphQL: defaults and enum values", async () => {
    const schema = (value: string, color: string) => `type Query { a(p: Color${value}, i: In): Int }\nenum Color { RED ${color} }\ninput In { x: [Int]${value === "" ? "" : " = [1, null]"} }`;
    assert.deepEqual(new Set(await graphql(schema("", "BLUE"), schema(" = RED", "GREEN"))), new Set([
      ["default-value-changed", { field: "default", after: "RED" }],
      ["default-value-changed", { field: "default", after: [1, null] }],
      ["enum-value-removed", { field: "enum", before: "BLUE" }],
      ["enum-value-added", { field: "enum", after: "GREEN" }],
    ]));
    const value = (v: string) => `type Query { a(p: Int${v}): Int }`;
    assert.deepEqual(await graphql(value(" = 1"), value(" = 2")), [["default-value-changed", { field: "default", before: 1, after: 2 }]]);
    assert.deepEqual(await graphql(value(" = 1"), value(" = null")), [["default-value-changed", { field: "default", before: 1, after: null }]]);
  });

  it("none where there is no single value, or it can't be given as it is", async () => {
    const without = async (before: Json, after: Json, kind: string) => assert.deepEqual(await schemas(before, after), [[kind, undefined]]);
    await without({ type: "string", allOf: [{ pattern: "a" }, { pattern: "b" }] }, { type: "string", pattern: "a" }, "pattern-changed");
    await without({ type: "integer", allOf: [{ multipleOf: 2 }, { multipleOf: 3 }] }, { type: "integer", multipleOf: 4 }, "constraint-tightened");
    await without({ default: "a" }, { default: "a".repeat(10_001) }, "default-changed");
    await without({ enum: ["a"] }, { enum: ["a", "b".repeat(10_001)] }, "enum-value-added");
    await without({ type: "integer" }, { type: "integer", maximum: 2 ** 60 }, "constraint-tightened");
    const deep = (n: number): Json => (n === 0 ? [] : [deep(n - 1)]);
    await without({}, { default: deep(10) }, "default-changed");
    assert.deepEqual(await schemas({}, { default: deep(9) }), [["default-changed", { field: "default", after: deep(9) }]]);
    const yaml = (value: string) => `openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: { /a: { get: { parameters: [{ name: p, in: query, schema: { default: ${value} } }], responses: { "204": { description: OK } } } } }\n`;
    assert.deepEqual(brief(await compare(yaml("1"), yaml(".inf"))), [["default-changed", undefined]]);
    // JSON has null for it, which would be a wrong value
    const allowed = (values: string) => yaml(`1, enum: [${values}]`);
    assert.deepEqual(brief(await compare(allowed("1, .inf"), allowed("1"))), [["enum-value-removed", undefined]]);
    assert.deepEqual(brief(await compare(allowed("1"), allowed("1, [1e400]"))), [["enum-value-added", undefined]]);
    assert.deepEqual(brief(await compare(allowed("1, null"), allowed("1"))), [["enum-value-removed", { field: "enum", before: null }]]);
  });

  it("don't change how a shared schema is reported and accepted", async () => {
    const both = (maxLength: number) => {
      const content = { "application/json": { schema: { $ref: "#/components/schemas/S" } } };
      return JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(["/a", "/b"].map((p) => [p, { post: { requestBody: { content }, responses: { 204: { description: "OK" } } } }])), components: { schemas: { S: { type: "string", maxLength } } } });
    };
    const [change, ...others] = await compare(both(9), both(5));
    assert.deepEqual([others.length, change?.usedBy, change?.details], [0, ["POST /a", "POST /b"], { field: "maxLength", before: 9, after: 5 }]);
    const apart = await compare(both(9), both(5), { acknowledgements: [{ kind: "constraint-tightened", subject: "POST /a request application/json", reason: "x" }] });
    assert.deepEqual(apart.map((c) => [c.fails, c.details]), [[false, change?.details], [true, change?.details]]);
  });
});

describe("details in the engine", () => {
  const host = new MemoryHost({ "mem:///a.json": api({}) });
  /** The changes that a pack finds, as they are reported. */
  const report = async (found: ReturnType<ChangeCatalog["diff"]>) => {
    const graph = await openapiPack.assemble("mem:///a.json", host);
    const pack: FormatPack = { ...openapiPack, diff: { kinds: [{ id: "k", description: "", classify: "safe", why: "", details: ["f"] }], diff: () => found } };
    return diffApis(graph, graph, pack).changes;
  };
  const change = { kind: "k", direction: "none", message: "m", subject: "s" } as const;

  it("are only reported for the fields that a kind declares", async () => {
    assert.deepEqual((await report([{ ...change, ...detailsOf("f", 1, 2) }, { ...change, ...detailsOf("g", 1, 2) }])).map((c) => c.details), [{ field: "f", before: 1, after: 2 }, undefined]);
  });

  it("are left out when places with one change have different ones", async () => {
    const shared = { message: "m", subject: "schema", group: "g" };
    const places = (...values: number[]) => values.map((v, i) => ({ ...change, subject: `s${i}`, shared, ...detailsOf("f", 0, v) }));
    assert.deepEqual((await report(places(1, 1))).map((c) => c.details), [{ field: "f", before: 0, after: 1 }]);
    assert.deepEqual((await report(places(1, 2))).map((c) => c.details), [undefined]);
  });
});

describe("the documentation of details", () => {
  const docs = readFileSync(new URL("../../../docs/breaking-changes.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const section = /\n## Old and new values for scripts\n(.*?)\n## /s.exec(docs)?.[1] ?? "";
  const declared = [...OPENAPI_CHANGE_KINDS, ...GRAPHQL_CHANGE_KINDS].flatMap((k) => (k.details ?? []).map((field) => `${k.id} ${field}`));

  it("lists the kinds and fields that the code declares", () => {
    const rows = section.split("\n").filter((l) => /^\| `/.test(l));
    const names = (cell: string | undefined) => [...(cell ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
    const listed = rows.flatMap((row) => {
      const [, fields, kinds] = row.split("|");
      return names(kinds).flatMap((kind) => names(fields).map((field) => `${kind} ${field}`));
    });
    assert.deepEqual([...new Set(listed)].sort(), [...new Set(declared)].sort());
  });

  it("and each of them is really there", () => assert.deepEqual([...seen].sort(), [...new Set(declared)].sort()));

  it("has an example that the command gives", () => {
    const example = JSON.parse(/```json\n(.*?)```/s.exec(section)?.[1] ?? "") as Json;
    const dir = mkdtempSync(join(tmpdir(), "apiward-details-"));
    try {
      const books = (maximum: number) => JSON.stringify({ openapi: "3.1.0", info: { title: "Books", version: "1" }, paths: { "/books": { get: { parameters: [{ name: "limit", in: "query", schema: { type: "integer", maximum } }], responses: { 200: { description: "OK" } } } } } });
      writeFileSync(join(dir, "a.json"), books(100));
      writeFileSync(join(dir, "b.json"), books(50));
      const r = spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "diff", "a.json", "b.json", "--format", "json"], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 2, r.stderr);
      const { kind, message, details } = (JSON.parse(r.stdout) as Json).apis[0].result.changes[0];
      assert.deepEqual({ kind, message, details }, example);
      if (process.env["SHOW"]) console.log(r.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});
