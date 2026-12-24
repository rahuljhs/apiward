import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "../../engine/src/project/semver.ts";
import { check, closest, compileSchema, diffApis, fromValue, Schemas, isClearTypo, MemoryHost, parseJson } from "@apiward/engine";
import { findPrefixes, openapiPack, upgradeOpenApi } from "@apiward/format-openapi";
import { endlessCircles } from "../../format-openapi/src/kong/circular.ts";
import { normalizeTemplate } from "../../format-openapi/src/diff/catalog.ts";
import { packs } from "../src/runner.ts";
import { openSession, parseMarkdown, readPage } from "@apiward/docs";
import { namesOf, sameOperation } from "../../docs/src/apis.ts";
import { textFor } from "../../engine/src/schema/pattern.ts";

/** Text built to make regular expressions backtrack. Each is read in about the time it takes to read it (code scanning alerts). */
const MB = 1_000_000;
const quick = <T>(what: string, run: () => T, most = 1000): T => {
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  assert.ok(ms < most, `${what}: ${ms.toFixed(0)} ms`);
  return result;
};

const TOO_MUCH = "can't be checked, as it would take too long: its schemas refer to each other too often";

describe("text made to be slow", () => {
  it("is recognised (or not) at once by every format", () => {
    for (const text of ['""'.repeat(MB / 2), '"""'.repeat(MB / 3), "#\n".repeat(MB / 2), " ".repeat(MB), "{".repeat(MB)])
      for (const pack of packs) quick(`${pack.id} ${JSON.stringify(text.slice(0, 6))}…`, () => pack.detect(`mem:///${"?".repeat(MB)}`, text));
  });

  it("thousands of Kong plugins for thousands of routes", async () => {
    const many = 5000;
    const header = { name: "X", in: "header", required: true, schema: { enum: Array.from({ length: 1000 }, (_, i) => String(i)) } };
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/p${i}`, { get: { responses: { 200: { description: "OK" } }, ...(i < 5 ? { parameters: [header, { ...header, name: "Y" }, { ...header, name: "Z" }] } : {}) } }]));
    const api = { openapi: "3.0.3", info: { title: "A", version: "1" }, servers: [{ url: "https://a.internal" }], security: [{ k: [] }], paths };
    const plugins = Array.from({ length: many }, (_, i) => ({ name: `key-auth-${i}`, route: `a_p${i % 2 === 0 ? i : `${i}x`}_get${i % 7 === 0 ? "_0" : ""}` }));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api), "mem:///k.json": JSON.stringify({ plugins }) });
    const time = async (companions: string[]) => {
      const start = performance.now();
      await check([{ id: "a", entry: "mem:///a.json", companions }], { host, packs, optional: ["kong"] });
      return performance.now() - start;
    };
    const without = await time([]);
    const ms = (await time(["mem:///k.json"])) - without;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms more than without the file (${without.toFixed(0)} ms)`);
  });

  it("a path that thousands of others refer to, with thousands of headers and Kong plugins", async () => {
    const many = 4000;
    const each = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const kong = async (item: object, plugins?: object[]) => {
      const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, servers: [{ url: "https://a.internal" }], security: [{ k: [] }], paths: Object.fromEntries(each((i) => [`/p${i}`, { $ref: "#/components/pathItems/x" }])), components: { pathItems: { x: item } } };
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api), "mem:///k.json": JSON.stringify({ plugins }) });
      const time = async (overrides?: Map<string, "off">) => {
        const start = performance.now();
        await check([{ id: "a", entry: "mem:///a.json", ...(plugins !== undefined ? { companions: ["mem:///k.json"] } : {}) }], { host, packs, optional: ["kong"], ...(overrides ? { overrides } : {}) });
        return performance.now() - start;
      };
      const off = new Map(["security-enforced", "plugin-scope", "plugin-twice", "plugin-file-unchecked"].map((r) => [`kong/${r}`, "off"] as const));
      await time(off);
      const ms = (await time()) - (await time(off));
      assert.ok(ms < 500, `${ms.toFixed(0)} ms`);
    };
    const get = { operationId: "x", responses: { 200: { description: "OK" } } };
    await kong({ parameters: [{ name: "X", in: "header", required: true, schema: { enum: each(String) } }], get }, [{ name: "key-auth", route: "a_x" }, ...each((i) => ({ name: "key-auth", route: `a_x_${i}` }))]);
    await kong({ parameters: each((i) => ({ name: `X${i}`, in: "header" })), get });
    const enums = each((i) => ({ name: `X${i}`, in: "header", required: true, schema: { enum: ["a"] } }));
    await kong({ parameters: enums, get: { parameters: enums, responses: get.responses } }, []);
    await kong({ get: { ...get, operationId: "a".repeat(400_000) } }, []);
    await kong({ "x-kong-name": "a".repeat(400_000), get: { responses: get.responses } }, []);
    await kong({ ...Object.fromEntries(each((i) => [`x-kong-plugin-auth-${i}`, { enabled: false }])), get });
  });

  it("a path with thousands of parameters that thousands of others refer to", async () => {
    const each = <T>(make: (i: number) => T) => Array.from({ length: 8000 }, (_, i) => make(i));
    const item = { parameters: each((i) => ({ name: `X${i}`, in: "header", schema: {} })), get: { responses: { 200: { description: "OK" } } } };
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(each((i) => [`/p${i}`, { $ref: "#/components/pathItems/x" }])), components: { pathItems: { x: item } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api) });
    const start = performance.now();
    await check([{ id: "a", entry: "mem:///a.json" }], { host, packs });
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${ms.toFixed(0)} ms`);
  });

  it("names with one letter that differs", () => {
    const long = "a".repeat(MB);
    quick("closest", () => assert.deepEqual(closest(`${long}b`, [`${long}c`]), [`${long}c`]));
    quick("typo", () => assert.ok(isClearTypo(`x${long}`, long)));
  });

  it("paths, ranges and base paths too", () => {
    quick("template", () => normalizeTemplate("{".repeat(MB)));
    quick("prefixes", () => findPrefixes([`/${"{".repeat(MB)}`], ["/a"]));
    quick("range", () => parseRange(`${" ".repeat(MB)}x`));
    for (const text of ['"\\'.repeat(MB / 2), '"'.repeat(MB), `${'"""'.repeat(MB / 3)}${"#".repeat(MB)}`])
      for (const pack of packs) quick(`${pack.id} file role`, () => pack.fileRole?.(text));
  });

  it("schemas that refer to each other in thousands of ways, for Kong", () => {
    const ref = (name: string | number) => ({ $ref: `#/components/schemas/S${name}` });
    const each = (n: number, make: (i: number) => object) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, make(i)]));
    const nest = (depth: number, inside: object) => Array.from({ length: depth }).reduce<object>((o) => ({ not: o }), inside);
    const many = 20_000;
    const next = (i: number) => ref((i + 1) % many);
    const wide = 130_000;
    const shapes: Record<string, [schemas: object, circles: number | "many", tangled?: true]> = {
      "each refers to itself, and needs the next": [each(many, (i) => ({ required: i === many - 1 ? [] : ["next"], properties: { self: ref(i), next: next(i) } })), 0],
      "all in one circle": [each(many, (i) => ({ required: ["next"], properties: { self: ref(i), next: next(i) } })), "many"],
      "each needs itself and the next": [each(many, (i) => ({ required: ["self", "next"], properties: { self: ref(i), next: next(i) } })), "many"],
      "each has the next as a choice": [each(many, (i) => ({ required: ["next"], properties: { next: { oneOf: [next(i), ref(i)] } } })), 0],
      "a chain of choices, each deep inside": [each(200, (i) => nest(200, { oneOf: [ref((i + 1) % 200)] })), 0],
      "one with very many references": [{ S0: { properties: each(wide, () => ref(1)) }, S1: { properties: { a: ref(0) } } }, 0],
      "one that very many need": [{ ...each(wide, () => ({ required: ["a"], properties: { a: ref("A") } })), SA: { required: ["a"], properties: { a: ref("A") } } }, 1],
      "references to each level of one": [{ SA: nest(400, { properties: each(many, () => ref("B")) }), SB: { properties: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`p${i}`, ref(`A${"/not".repeat(i)}`)])) } }, 0, true],
      "references to each level of one choice": [{ SA: nest(400, { oneOf: Array.from({ length: many }, () => ref("B")) }), SB: { properties: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`p${i}`, ref(`A${"/not".repeat(i)}`)])) } }, 0, true],
      "a hub that all need, and that needs all": [{ SHub: { required: Array.from({ length: many }, (_, i) => `S${i}`), properties: each(many, ref) }, ...each(many, (i) => ({ required: ["hub"], properties: { self: ref(i), hub: ref("Hub") } })) }, "many"],
    };
    for (const [what, [schemas, circles, tangled]] of Object.entries(shapes)) {
      const { doc } = parseJson(JSON.stringify({ components: { schemas } }), "mem:///a.json");
      quick(what, () => {
        const found = endlessCircles(doc!.root);
        if (circles === "many") assert.ok(found.circles.length > 1000, what);
        else assert.equal(found.circles.length, circles, what);
        assert.equal(found.tangled, tangled === true, what);
      });
    }
  });

  it("chains of thousands of references", async () => {
    const many = 10_000;
    const ref = (i: number) => ({ $ref: `#/components/schemas/S${i}` });
    const chain = (n: number, link: (next: object) => object, last: string) => {
      const schemas = Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, i < n - 1 ? link(ref(i + 1)) : { type: last }]));
      const text = JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: ref(0) } } } } } } }, components: { schemas } });
      return new MemoryHost({ "mem:///a.json": text });
    };
    const links: Record<string, (next: object) => object> = {
      "a reference": (next) => next,
      "a property": (next) => ({ type: "object", properties: { next } }),
      items: (next) => ({ type: "array", items: next }),
      allOf: (next) => ({ allOf: [next] }),
    };
    for (const [what, link] of Object.entries(links)) {
      const before = chain(many, link, "string");
      const start = performance.now();
      const { apis } = await check([{ id: "a", entry: "mem:///a.json" }], { host: before, packs, recommended: true, optional: ["kong"] });
      assert.deepEqual(apis[0]?.toolErrors, [], what);
      const checked = performance.now();
      const [b, a] = [await openapiPack.assemble("mem:///a.json", before), await openapiPack.assemble("mem:///a.json", chain(many, link, "integer"))];
      const { changes, toolErrors } = diffApis(b, a, openapiPack);
      // Every change is found, or it is an error: never a result that misses one
      if (what === "allOf") assert.match(toolErrors.join(), /more than 2000 parts/);
      else assert.equal(changes.length, 1, what);
      const compared = performance.now();
      const { files } = await upgradeOpenApi("mem:///a.json", before, "3.2");
      assert.equal(files.length, 1, what);
      const times = [checked - start, compared - checked, performance.now() - compared];
      assert.ok(times.every((ms) => ms < 5000), `${what}: ${times.map((ms) => ms.toFixed(0)).join(", ")} ms`);
    }
  });

  it("security, servers, callbacks and anchors that thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const api = (n: number, operation: (i: number) => object, rest: object = {}) =>
      JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...rest, paths: Object.fromEntries(each(n, (i) => [`/p${i}`, { post: { responses: { 200: { description: "OK" } }, ...operation(i) } }])) });
    const scopes = (prefix: string) => ({ security: each(20_000, (i) => ({ o: [`${prefix}${i}`] })) });
    const servers = (n: number, prefix: string) => ({ servers: each(n, (i) => ({ url: `https://${prefix}${i}.example` })) });
    const callback = (n: number, type: string) => ({ components: { callbacks: { c: Object.fromEntries(each(n, (i) => [`{$request.query.u${i}}`, { post: { requestBody: { content: { "application/json": { schema: { type } } } } } }])) } } });
    const answers = (n: number, type: string) => ({ components: { callbacks: { c: { "{$request.query.u}": { post: { responses: Object.fromEntries(each(n, (i) => [`x${i}`, { description: "", content: { a: { schema: { type } } } }])) } } } } } });
    const leadsTo = (schema: object) => ({ requestBody: { content: { "application/json": { schema } } } });
    const shares = (i: number, more: object) => leadsTo({ type: "object", title: String(i), ...more, allOf: [{ $ref: "#/components/schemas/U" }] });
    const union = (key: string, variant: object) => ({ components: { schemas: { U: { [key]: each(20_000, () => variant) } } } });
    const titled = (type: string) => ({ components: { schemas: { U: { oneOf: each(3000, (i) => ({ title: "T", type, maxLength: i })) } } } });
    const statuses = (prefix: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, webhooks: { w: { post: { responses: Object.fromEntries(each(40_000, (i) => [`${prefix}${i}XX`, { description: "" }])) } } } });
    const madeUp = { type: each(20_000, (i) => `t${i}`) };
    const deep = (type: string) => api(1, () => leadsTo(each(200, () => 0).reduce<object>((variant) => ({ oneOf: [variant, { type: "boolean" }] }), { type, description: "x".repeat(2_000_000) })));
    const twoUnions = (title: string) => api(400, (i) => leadsTo({ title: title + String(i), allOf: [{ $ref: "#/components/schemas/U" }] }), { components: { schemas: { U: { allOf: [{ oneOf: [{ properties: Object.fromEntries(each(30_000, (i) => [`p${i}`, { type: "string" }])) }, { type: "string" }] }, { anyOf: [{ type: "object" }, { type: "string" }] }] } } } });
    const equal = (type: string) => api(1, () => leadsTo({ type: ["string", "integer"], oneOf: each(2000, () => ({ title: "T", type, description: "x".repeat(5000) })) }));
    const called = () => ({ callbacks: { c: { $ref: "#/components/callbacks/c" } } });
    const dynamic = (type: string) => ({ components: { schemas: Object.fromEntries(each(5000, (i) => [`S${i}`, { $dynamicAnchor: "n", type, title: String(i) }])) } });
    const leads = (i: number) => ({ requestBody: { content: { "application/json": { schema: { $dynamicRef: "#n", title: String(i) } } } } });
    const variables = (n: number) => ({ servers: [{ url: "https://{v}.example", variables: { v: { default: "a", enum: each(n, (i) => `e${i}`) } } }] });
    const many = (type: string) => api(1, () => ({ requestBody: { content: { "application/json": { schema: { $ref: "#b1" } } } } }), { components: { schemas: { S: each(900, () => 0).reduce<object>((not) => ({ not }), { $defs: Object.fromEntries(each(30_000, (i) => [`d${i}`, { $anchor: `b${i}`, type }])) }) } } });
    const long = { servers: [{ url: `https://a.example/${"a".repeat(9900)}{v}`, variables: { v: { default: "a", enum: each(300_000, String) } } }] };
    const manyPlaces = (type: string) => api(1, () => ({ requestBody: { content: { "application/json": { schema: { $dynamicRef: "#n" } } } } }), { components: { schemas: { ...Object.fromEntries(each(150_000, (i) => [`S${i}`, { $dynamicAnchor: "n" }])), S0: { $dynamicAnchor: "n", type } } } });
    const cases: Record<string, [before: string, after: string, error?: RegExp]> = {
      "alternatives under security": [api(1, () => ({}), scopes("a")), api(1, () => ({}), scopes("b")), /too many alternatives under security/],
      "the same alternatives": [api(5000, () => ({}), scopes("a")), api(5000, () => ({}), scopes("a"))],
      "other alternatives for thousands": [api(5000, () => ({}), scopes("a")), api(5000, () => ({}), { security: [{ o: [] }] }), /too many alternatives under security/],
      servers: [api(5000, () => ({}), servers(5000, "a")), api(5000, () => servers(1, "b"), servers(5000, "a")), /too many servers/],
      "a callback without changes": [api(5000, called, callback(5000, "string")), api(5000, called, callback(5000, "string"))],
      "a callback with changes": [api(5000, called, callback(5000, "string")), api(5000, called, callback(5000, "integer")), /too many callbacks/],
      "answers to a callback with changes": [api(5000, called, answers(5000, "string")), api(5000, called, answers(5000, "integer")), /too many callbacks/],
      "statuses of receivers that all look like a range": [statuses("a"), statuses("b")],
      "a oneOf of very many types": [api(1, () => leadsTo({ type: "object" })), api(1, () => leadsTo({ type: "object", allOf: [{ oneOf: each(40_000, (i) => ({ type: `t${i}` })) }] }))],
      "one variant with very many types, again and again": [api(1, () => leadsTo({ type: "string" })), api(1, () => leadsTo({ oneOf: [{ type: "string" }, ...each(20_000, () => ({ $ref: "#/components/schemas/M" }))] }), { components: { schemas: { M: { type: ["string", ...each(20_000, (i) => `t${i}`)] } } } })],
      "made-up types that thousands of operations share": [api(5000, (i) => shares(i, {}), { components: { schemas: { U: madeUp } } }), api(5000, (i) => shares(i, { minProperties: 1 }), { components: { schemas: { U: madeUp } } })],
      "values that thousands of operations share": [api(5000, (i) => shares(i, {}), { components: { schemas: { U: { enum: madeUp.type } } } }), api(5000, (i) => shares(i, { minProperties: 1 }), { components: { schemas: { U: { enum: madeUp.type } } } }), /too many different variants/],
      "a oneOf in a oneOf in a oneOf, around a long text": [deep("string"), deep("integer")],
      "two unions that hundreds of operations share, with a long variant": [twoUnions("A"), twoUnions("B")],
      "the same, and one property of it changes": [twoUnions("A"), twoUnions("B").replace('"p7":{"type":"string"}', '"p7":{"type":"integer"}')],
      "thousands of equal long variants": [equal("string"), equal("integer")],
      "a oneOf that thousands of operations share": [api(2000, (i) => shares(i, {}), union("oneOf", { type: "string" })), api(2000, (i) => shares(i, { minProperties: 1 }), union("oneOf", { type: "integer" })), /too many different variants/],
      "a oneOf with very many other variants": [api(1, (i) => shares(i, {}), titled("string")), api(1, (i) => shares(i, {}), titled("integer")), /too many different variants/],
      "a new anyOf that thousands of operations share": [api(2000, (i) => leadsTo({ type: "object", title: String(i) })), api(2000, (i) => shares(i, {}), union("anyOf", { required: ["a"] })), /too many different variants/],
      "dynamic anchors": [api(5000, leads, dynamic("string")), api(5000, leads, dynamic("integer")), /too many/],
      "server variables": [api(1, () => ({}), variables(100_000)), api(1, () => ({}), variables(100_000))],
      "server variables that repeat a long text": [api(1, () => ({}), { servers: [{ url: "{v}".repeat(20_000), variables: { v: { default: "x".repeat(100_000) } } }] }), api(1, () => ({}))],
      "server variables with too many values": [api(1, () => ({}), { servers: [{ url: `https://{v}.example/${"{w}".repeat(5000)}`, variables: { v: { default: "a", enum: each(5000, String) } } }] }), api(1, () => ({})), /too many servers/],
      "server variables in a long address": [api(1, () => ({}), long), api(1, () => ({})), /too many servers/],
      "a server with very many variables": [api(1, () => ({}), { servers: [{ url: each(100_000, (i) => `{a${i}}`).join("") }] }), api(1, () => ({}), servers(1, "b"))],
      "a server with very many variables to fit in": [api(1, () => ({}), { servers: [{ url: `https://${"a".repeat(9000)}` }] }), api(1, () => ({}), { servers: [{ url: each(5000, (i) => `{a${i}}`).join("a") }] }), /too many servers/],
      "many values that thousands of operations share": [api(5000, () => ({}), variables(100_000)), api(5000, () => servers(1, "b"), variables(100_000)), /too many servers/],
      "one dynamic anchor for very many": [manyPlaces("string"), manyPlaces("integer")],
      "many anchors deep inside": [many("string"), many("integer")],
      "an anchor deep inside": [api(1, () => ({ requestBody: { content: { "application/json": { schema: { $ref: "#n" } } } } }), { components: { schemas: { S: each(900, () => 0).reduce<object>((not) => ({ not }), { $anchor: "n" }) } } }), api(1, () => ({}))],
    };
    for (const [what, [before, after, error]] of Object.entries(cases)) {
      const host = new MemoryHost({ "mem:///a.json": before, "mem:///b.json": after });
      const start = performance.now();
      const { toolErrors } = diffApis(await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host), openapiPack);
      const ms = performance.now() - start;
      if (process.env["SHOW"]) console.log(what, Math.round(ms), toolErrors.join());
      if (error === undefined) assert.deepEqual(toolErrors, [], what);
      else assert.match(toolErrors.join(), error, what);
      assert.ok(ms < 10_000, `${what}: ${ms.toFixed(0)} ms`);
    }
  });

  it("thousands of references that are relative to an $id", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const props = (n: number, make: (i: number) => object) => Object.fromEntries(each(n, (i) => [`p${i}`, make(i)]));
    const long = `https://x.example/${"a/".repeat(900)}`;
    const shapes: Record<string, (type: string) => object> = {
      "below a long one": (type) => ({ S: { $id: long, properties: props(20_000, () => ({ $ref: "t" })) }, T: { $id: `${long}t`, type } }),
      "each with its own": (type) => props(5000, (i) => ({ $id: `https://x.example/${i}`, type: "object", properties: { next: { $ref: String((i + 1) % 5000) }, self: { $ref: "#" }, v: { type } } })),
      "to one that is deep": (type) => ({ S: each(400, () => 0).reduce<object>((x, _, i) => ({ $id: `https://x.example/${i}`, type: "object", properties: { x } }), { $id: "https://x.example/deep", type }), T: { $id: "https://x.example/t", properties: props(10_000, () => ({ $ref: "deep" })) } }),
      "to files that don't exist": () => ({ S: { $id: "x/", properties: props(5000, (i) => ({ $ref: `gone${i}.json` })) } }),
    };
    for (const [what, make] of Object.entries(shapes)) {
      const names = Object.keys(make("string")).slice(0, 50);
      const text = (type: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(names.map((n) => [`/${n}`, { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: `#/components/schemas/${n}` }, example: {} } } } } } }])), components: { schemas: make(type) } });
      const host = new MemoryHost({ "mem:///a.json": text("string"), "mem:///b.json": text("integer") });
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], root: "mem:///" });
      const checked = performance.now();
      assert.ok(!issues.some((i) => i.ruleId === "apiward/rule-crashed"), what);
      const [before, after] = [await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host)];
      diffApis(before, after, openapiPack);
      const compared = performance.now();
      const mock = openapiPack.mock!(before, "3.1.0", { seed: 1, invalidStatus: 422 });
      const found = mock.find("GET", `/${names[0]}`);
      assert.ok(found !== undefined && "answer" in found);
      found.answer({ path: `/${names[0]}`, query: "", headers: {}, body: "" });
      const answered = performance.now();
      if (process.env["SHOW"]) console.log("$id", what, Math.round(checked - start), Math.round(compared - checked), Math.round(answered - compared));
      // Tighter than the others: each part takes less than 0.3 s on a Mac, and one that got ten times slower should show
      for (const [part, ms] of [["check", checked - start], ["diff", compared - checked], ["mock", answered - compared]] as const) assert.ok(ms < 2_000, `${what}, ${part}: ${ms.toFixed(0)} ms`);
    }
  });

  it("schemas that are deep below thousands of $ids", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const shapes: Record<string, object> = {
      deep: each(900, () => 0).reduce<object>((not) => ({ $id: `${"a".repeat(50)}/`, $dynamicRef: "t#n", not }), {}),
      "a long one": { $id: "a".repeat(1_000_000), properties: Object.fromEntries(each(5000, (i) => [`p${i}`, { $dynamicRef: "t#n" }])) },
    };
    for (const [what, S] of Object.entries(shapes)) {
      const text = JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: {}, components: { schemas: { S } } });
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": text }), packs: [openapiPack], root: "mem:///" });
      const ms = performance.now() - start;
      if (process.env["SHOW"]) console.log("$id", what, Math.round(ms));
      assert.ok(issues.some((i) => i.ruleId === "apiward/remote-ref-unchecked"), what);
      assert.ok(ms < 10_000, `${what}: ${ms.toFixed(0)} ms`);
    }
  });

  it("small descriptions whose schemas share others, or are a circle", async () => {
    const ref = (name: string | number) => ({ $ref: `#/components/schemas/S${name}` });
    const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const layers = (n: number, make: (next: object[]) => object, last: object) => Object.fromEntries(times(n, (i) => [`S${i}`, i < n - 1 ? make(times(20, () => ref(i + 1))) : last]));
    const discriminator = { propertyName: "t" };
    const shapes: Record<string, [schemas: object, after?: object, error?: RegExp, operations?: number]> = {
      "shared variants": [layers(12, (oneOf) => ({ oneOf }), { type: "string" })],
      "shared variants, nullable": [{ ...layers(12, (oneOf) => ({ oneOf }), { type: "string" }), SN: { nullable: true, oneOf: [ref(0), ref(1)] } }],
      "shared members": [{ ...layers(12, (allOf) => ({ allOf }), { type: "object" }), SN: { nullable: true, anyOf: [ref(0)] } }],
      "a discriminator that isn't required": [{ S0: { discriminator, allOf: times(20, () => ref(0)) } }],
      "discriminators all the way": [Object.fromEntries(times(300, (i) => [`S${i}`, { discriminator: { propertyName: `t${i % 100}` }, allOf: [ref((i + 1) % 300)] }]))],
      "an array of itself": [{ S0: { type: "array", items: ref(0) } }],
      "members that all differ": [
        { S0: { allOf: times(1900, (i) => ({ properties: { p: { type: "string", maxLength: i } }, not: { maxLength: i } })) } },
        { S0: { allOf: times(1900, (i) => ({ properties: { p: { type: "string", maxLength: i + 5000 } }, not: { maxLength: i + 5000 } })) } },
        /too many different variants or allOf members/,
      ],
      "a form of thousands of operations": [{ ...Object.fromEntries(times(900, (i) => [`S${i}`, i < 899 ? { allOf: [ref(i + 1)] } : { type: "object", properties: Object.fromEntries(times(5, (k) => [`p${k}`, ref(1)])) }])) }, undefined, undefined, 4000],
      "a long chain that thousands share": [{ ...Object.fromEntries(times(900, (i) => [`S${i}`, i < 899 ? { allOf: [ref(i + 1)] } : { type: "string" }])), SAll: { properties: Object.fromEntries(times(5000, (i) => [`p${i}`, { allOf: [ref(0)] }])) } }, undefined, /too many parts/],
    };
    for (const [what, [schemas, after, error, operations = 1]] of Object.entries(shapes)) {
      const host = (schemas: object) => {
        const names = Object.keys(schemas).filter((n) => ["S0", "SN", "SAll"].includes(n));
        const parameters = names.map((n) => ({ name: n, in: "query", schema: { $ref: `#/components/schemas/${n}` } }));
        const content = { "multipart/form-data": { schema: ref(0), encoding: { x: { contentType: "text/plain" } } } };
        return new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, paths: Object.fromEntries(times(operations, (i) => [`/a${i}`, { post: { parameters, requestBody: { content }, responses: { 200: { description: "OK" } } } }])), components: { schemas } }) });
      };
      const start = performance.now();
      const { apis } = await check([{ id: "a", entry: "mem:///a.json" }], { host: host(schemas), packs, optional: ["kong"] });
      assert.deepEqual(apis[0]?.toolErrors, [], what);
      const checked = performance.now();
      const { toolErrors } = diffApis(await openapiPack.assemble("mem:///a.json", host(schemas)), await openapiPack.assemble("mem:///a.json", host(after ?? schemas)), openapiPack);
      if (error === undefined) assert.deepEqual(toolErrors, [], what);
      else assert.match(toolErrors.join(), error, what);
      const compared = performance.now();
      await upgradeOpenApi("mem:///a.json", host(schemas), "3.1");
      const ms = [checked - start, compared - checked, performance.now() - compared];
      if (process.env["SHOW"]) console.log(what, ms.map(Math.round));
      assert.ok(ms.every((x) => x < 60_000), `${what}: ${ms.map((x) => x.toFixed(0)).join(", ")} ms`);
    }
  });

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

  it("thousands of paths that share a path item with thousands of operations, for apiward:agents", async () => {
    const many = 5000;
    const each = (make: (i: number) => [string, object]) => Object.fromEntries(Array.from({ length: many }, (_, i) => make(i)));
    const api = { openapi: "3.2.0", info: { title: "A", version: "1" }, paths: each((i) => [`/p${i}`, { $ref: "#/components/pathItems/x" }]), components: { pathItems: { x: { additionalOperations: each((i) => [`M${i}`, { operationId: `a.${i}`, responses: {} }]) } } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api) });
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId.startsWith("agents/")).length };
    };
    const without = await time([]);
    const { ms, found } = await time(["agents"]);
    assert.ok(found > 0);
    assert.ok(ms - without.ms < 1000, `${(ms - without.ms).toFixed(0)} ms more than without the pack`);
  });

  it("schemas that refer to the next one twice", () => {
    const N = 60;
    type Level = (next: object, i: number) => object;
    const chain = (level: Level, end: object) => ({ $ref: "#/$defs/A0", $defs: Object.fromEntries([...Array.from({ length: N }, (_, i) => [`A${i}`, level({ $ref: `#/$defs/A${i + 1}` }, i)]), [`A${N}`, end]]) });
    const text = { type: "string" };
    const bad = { type: "string", pattern: "(" };
    const cases: [string, Level, object, unknown][] = [
      ["allOf", (n) => ({ allOf: [n, n] }), text, "x"],
      ["allOf, wrong", (n) => ({ allOf: [n, n] }), text, 1],
      ["allOf with other surroundings", (n, i) => ({ allOf: [{ allOf: [n], title: `a${i}` }, { allOf: [n], title: `b${i}` }] }), text, "x"],
      ["anyOf, wrong", (n) => ({ anyOf: [n, n] }), text, 1],
      ["anyOf with a guess", (n) => ({ anyOf: [n, n] }), bad, "x"],
      ["oneOf", (n) => ({ oneOf: [n, n] }), text, "x"],
      ["not", (n) => ({ not: { anyOf: [n, n] } }), text, "x"],
      ["if with a guess", (n) => ({ if: { pattern: "(" }, then: n, else: n }), text, "x"],
      ["if with a guess, wrong", (n) => ({ if: { properties: { a: bad } }, then: n, else: n }), text, 1],
      ["properties that are evaluated", (n) => ({ allOf: [n, n], unevaluatedProperties: false }), { properties: { a: {} } }, { a: 1 }],
    ];
    const options = { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true } as const;
    const effort = () => ({ left: 20_000_000, each: 20_000_000 });
    for (const [what, level, end, value] of cases) {
      const compiled = compileSchema(chain(level, end), { ...options, effort: { left: 40_000_000, each: 20_000_000 } });
      const errors = quick(what, () => compiled.validate(fromValue(value)), 4000);
      assert.deepEqual(errors.map((e) => e.message), [what === "if with a guess, wrong" ? "must be string (got integer)" : TOO_MUCH], what); // there "then" is enough
      assert.equal(quick(what, () => compiled.isValid(fromValue(value)), 4000), false, what);
    }
    for (const [what, end, value] of [
      ["a large value", { items: text }, Array.from({ length: 5000 }, (_, i) => i)],
      ["a large schema", { allOf: Array.from({ length: 10_000 }, () => text) }, "x"],
      ["a long name", { propertyNames: { minLength: 1 } }, { ["k".repeat(1_000_000)]: 1 }],
    ] as const) {
      const large = compileSchema(chain((n) => ({ allOf: [n, n] }), end), { ...options, effort: effort() });
      assert.deepEqual(quick(what, () => large.validate(fromValue(value)), 4000).map((e) => e.message), [TOO_MUCH], what);
    }
    const loop = compileSchema({ $ref: "#/$defs/A", $defs: { A: { allOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/A" }] } } }, options);
    assert.ok(quick("loop", () => loop.validate(fromValue("x"))).length > 0);
  });

  it("many errors in a deep value", () => {
    const Node = { properties: { c: { $ref: "#/$defs/Node" }, v: { type: "array", items: { type: "string" } } } };
    let deep: object = { v: Array.from({ length: 5000 }, (_, i) => i) };
    for (let i = 0; i < 400; i++) deep = { c: deep };
    const tree = compileSchema({ type: "array", items: { $ref: "#/$defs/Node" }, $defs: { Node } }, { dialect: "2020-12", baseUri: "mem:///s" });
    assert.equal(quick("deep", () => tree.validate(fromValue([...Array.from({ length: 6000 }, () => ({})), deep]))).length, 5000);
  });

  it("many examples of schemas that refer to the next one twice, and aliases inside each other", async () => {
    const levels = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`A${i}`, i === 40 ? { type: "string" } : { allOf: [{ $ref: `#/components/schemas/A${i + 1}` }, { $ref: `#/components/schemas/A${i + 1}` }] }]));
    const examples = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`e${i}`, { value: "x" }]));
    const api = (schemas: object, media: object) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": media } } } } } }, components: { schemas } });
    const P = { properties: { x: { $ref: "#/components/schemas/T" } } };
    const Q = { properties: { y: { $ref: "#/components/schemas/T" } } };
    const aliases = ["l0: &l0 {}", ...Array.from({ length: 15 }, (_, i) => `l${i + 1}: &l${i + 1} { x: *l${i}, y: *l${i} }`)].map((l) => `  ${l}\n`).join("");
    const nested = api({ T: { allOf: [P, Q, P, Q] } }, { schema: { $ref: "#/components/schemas/T" }, example: "HERE" });
    const yaml = Object.entries(nested).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join("").replace('"HERE"', "*l15");
    const big = { schema: { $ref: "#/components/schemas/A0" }, examples: { e: { $ref: "#/components/examples/Big" } } };
    const shared = { ...api({ ...levels, A40: { items: { type: "string" } } }, {}), paths: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p${i}`, { get: { responses: { 200: { description: "OK", content: { "application/json": big } } } } }])) };
    for (const [what, text] of [
      ["examples", JSON.stringify(api(levels, { schema: { $ref: "#/components/schemas/A0" }, examples }))],
      ["a large example that many share", JSON.stringify({ ...shared, components: { ...shared.components, examples: { Big: { value: Array.from({ length: 100_000 }, (_, i) => i) } } } })],
      ["aliases", `x-levels:\n${aliases}${yaml}`],
    ] as const) {
      const host = new MemoryHost({ "mem:///a.yaml": text });
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.yaml" }], { host, packs });
      const ms = performance.now() - start;
      assert.ok(issues.some((i) => i.ruleId === "oas3.1/examples-valid" && i.message.endsWith(` ${TOO_MUCH}`) && !i.message.includes("doesn't match")), `${what}: ${issues.slice(0, 3).map((i) => `${i.ruleId} ${i.message}`).join("; ")}`);
      assert.ok(ms < 30_000, `${what}: ${ms.toFixed(0)} ms`); // at most 200 million steps
      if (process.env["SHOW"]) console.log(what, ms);
    }
  });

  it("data for schemas that refer to the next one twice", () => {
    for (const [key, examples] of [["allOf", false], ["anyOf", false], ["oneOf", false], ["allOf", true], ["anyOf", true]] as const) {
      const root = { A40: { type: "string" }, ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`A${i}`, { [key]: [{ $ref: `#/A${i + 1}` }, { $ref: `#/A${i + 1}` }], ...(examples ? { examples: Array.from({ length: 10 }, (_, i) => i) } : {}) }])) } as Record<string, unknown>;
      const schemas = new Schemas({ dialect: "2020-12", retrieve: () => root, resolve: (uri, ref) => ({ uri, pointer: ref.slice(2).split("/"), value: root[ref.slice(2)] }) });
      const start = performance.now();
      schemas.generate({ uri: "mem:///s", pointer: ["A0"], value: root["A0"] }, {} as never);
      assert.ok(performance.now() - start < 5000, `${key}: ${(performance.now() - start).toFixed(0)} ms`);
    }
  });

  it("conditions inside each other, with a pattern that can't be read", () => {
    let schema: object = { required: ["b"] };
    for (let i = 0; i < 200; i++) schema = { if: { properties: { a: { pattern: "(" } } }, then: schema, else: false };
    const compiled = compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true });
    assert.equal(quick("invalid", () => compiled.validate(fromValue({ a: "x" }))).length > 0, true);
    assert.equal(quick("valid", () => compiled.validate(fromValue({ a: "x", b: 1 }))).length, 0);
  });
});
