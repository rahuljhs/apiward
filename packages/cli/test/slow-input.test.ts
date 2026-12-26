import { graphqlPack } from "@apiward/format-graphql";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "../../engine/src/project/semver.ts";
import { builtInIds, unusedRules, check, closest, compileRules, compileSchema, diffApis, fromValue, isClearTypo, MemoryHost, parseJson, Tracer } from "@apiward/engine";
import { findPrefixes, openapiPack, upgradeOpenApi } from "@apiward/format-openapi";
import { endlessCircles } from "../../format-openapi/src/kong/circular.ts";
import { normalizeTemplate } from "../../format-openapi/src/diff/catalog.ts";
import { packs } from "../src/runner.ts";
import { openSession, parseMarkdown, readPage } from "@apiward/docs";
import { namesOf, sameOperation } from "../../docs/src/apis.ts";
import { readRecording } from "../src/verify/recorded.ts";
import { loadTrafficApi, sortTraffic, type TrafficApi } from "../src/verify/apis.ts";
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

  it("changed values that are huge or deep, in a schema that thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const deep = (n: number, inside: unknown) => each(n, () => 0).reduce<unknown>((x) => [x], inside);
    // In a shared parameter, a change is reported for each operation
    const api = (n: number, schema: object) =>
      JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(each(n, (i) => [`/p${i}`, { get: { parameters: [{ $ref: "#/components/parameters/P" }], responses: { 200: { description: "OK" } } } }])), components: { parameters: { P: { name: "p", in: "query", schema } } } });
    const shapes: Record<string, [operations: number, make: (x: string) => object, withDetails: boolean]> = {
      "a default just below the limit": [5000, (x) => ({ default: x.repeat(4900) }), true],
      "a huge default": [200, (x) => ({ default: Object.fromEntries(each(50_000, (i) => [`${x}${i}`, i])) }), false],
      "a deep default": [5000, (x) => ({ default: deep(400, x) }), false],
      "a huge pattern": [1000, (x) => ({ pattern: x.repeat(500_000) }), false],
      "a long enum with all values changed": [20, (x) => ({ enum: each(10_000, (i) => `${x}${i}`) }), true],
      "an enum of huge values": [1000, (x) => ({ enum: each(5, (i) => `${x}${i}`.repeat(50_000)) }), false],
    };
    for (const [what, [n, make, withDetails]] of Object.entries(shapes)) {
      const host = new MemoryHost({ "mem:///a.json": api(n, make("a")), "mem:///b.json": api(n, make("b")) });
      const [before, after] = [await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host)];
      const start = performance.now();
      const { changes, toolErrors } = quick(what, () => diffApis(before, after, openapiPack), 5000);
      if (process.env["SHOW"]) console.log(what, Math.round(performance.now() - start));
      assert.deepEqual(toolErrors, [], what);
      assert.ok(changes.length >= n, what);
      const details = changes.flatMap((c) => c.details ?? []);
      assert.equal(details.length > 0, withDetails, what);
      const size = details.reduce((sum, d) => sum + [d.before, d.after].reduce<number>((n, v) => n + (JSON.stringify(v)?.length ?? 0), 0), 0);
      assert.ok(size <= 2 * MB, `${what}: ${size} characters`);
      // The first changes are the ones that keep theirs
      assert.ok(changes.slice(0, details.length).every((c) => c.details !== undefined), what);
    }
  });

  it("traces through long chains, dense circles, and what thousands of operations share", async () => {
    const each = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const map = (n: number, name: string, make: (i: number) => unknown) => Object.fromEntries(each(n, (i) => [`${name}${i}`, make(i)]));
    const ref = (i: number, part = "") => ({ $ref: `#/components/schemas/S${i}${part}` });
    const answer = (schema: object) => ({ responses: { 200: { description: "OK", content: { "application/json": { schema } } } } });
    const paths = (n: number, schema: (i: number) => object) => map(n, "/p", (i) => ({ get: answer(schema(i)) }));
    const schemas = (n: number, make: (i: number) => object) => ({ schemas: map(n, "S", (i) => ({ maxLength: "x", ...make(i) })) });
    const deep = (n: number): object => each(n, () => 0).reduce<object>((x) => ({ items: x }), { $ref: "#/components/schemas/S0" });
    const shapes: Record<string, [paths: object, components: object, changes?: false]> = {
      "thousands of references to one schema": [paths(10_000, () => ({ anyOf: each(10, () => ref(0)) })), schemas(1, () => ({}))],
      "a long chain": [paths(100, () => ref(0)), schemas(20_000, (i) => (i < 19_999 ? { items: ref(i + 1) } : {}))],
      "a long circle that all operations enter elsewhere": [paths(10_000, (i) => ref(i)), schemas(10_000, (i) => ({ items: ref((i + 1) % 10_000) }))],
      "a dense circle": [paths(5000, (i) => ref(i % 400)), schemas(400, () => ({ anyOf: each(400, (i) => ref(i)) }))],
      "definitions inside each other": [paths(500, (i) => ref(0, "/items".repeat(i))), schemas(1, () => deep(900))],
      "deep references": [paths(1, () => ref(0)), schemas(1, () => each(900, () => 0).reduce<object>((x) => ({ items: x }), { anyOf: each(20_000, () => ref(0)) })), false],
      "a parameter that thousands of operations have, and that leads to thousands of schemas": [
        map(3000, "/p", () => ({ get: { ...answer({}), parameters: [{ $ref: "#/components/parameters/P" }] } })),
        { parameters: { P: { name: "p", in: "query", schema: { maxLength: "x", properties: map(2000, "q", (i) => ref(i)) } } }, ...schemas(2000, () => ({})) },
      ],
      "a path item with thousands of operations for thousands of paths": [map(5000, "/p", () => ({ $ref: "#/components/pathItems/I" })), { pathItems: { I: { additionalOperations: map(5000, "M", () => answer(ref(0))) } }, ...schemas(1, () => ({})) }, false],
      "a chain of path items": [map(3000, "/p", (i) => (i === 0 ? { get: answer(ref(0)) } : { $ref: `#/paths/~1p${i - 1}` })), schemas(1, () => ({}))],
    };
    for (const [what, [paths, components, compared]] of Object.entries(shapes)) {
      const text = JSON.stringify({ openapi: "3.2.0", info: { title: "A", version: "1" }, paths, components });
      const host = new MemoryHost({ "mem:///a.json": text, "mem:///b.json": text.replaceAll('"maxLength":"x"', '"maxLength":5') });
      const [a, b] = [await openapiPack.assemble("mem:///a.json", host), await openapiPack.assemble("mem:///b.json", host)];
      // As `check` does, for a finding in each schema
      const began = performance.now();
      const [size, count] = quick(what, () => {
        const tracer = Tracer.for(a, openapiPack, "3.2.0", (doc) => doc.uri) as Tracer;
        const doc = a.entry as NonNullable<typeof a.entry>;
        const traces = Object.keys((components as { schemas: object }).schemas).flatMap((name) => tracer.trace({ doc, pointer: ["components", "schemas", name, "maxLength"] }) ?? []);
        return [JSON.stringify(traces).length, traces.length];
      }, 5000);
      if (process.env["SHOW"]) console.log(what, Math.round(performance.now() - began), { size, count });
      assert.ok(count > 0, what);
      assert.ok(size < 30 * MB, `${what}: ${size} characters`);
      if (compared === false) continue;
      const [plain, traced] = [false, true].map((trace) => {
        const start = performance.now();
        diffApis(a, b, openapiPack, { trace });
        return performance.now() - start;
      }) as [number, number];
      if (process.env["SHOW"]) console.log(what, { size, count, plain, traced });
      assert.ok(traced < plain * 2 + 5000, `${what}: ${plain.toFixed(0)} ms, and ${traced.toFixed(0)} ms with traces`);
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
      // The slowest ones compare 400,000 pairs before they give up: 2 seconds, and up to 11 on GitHub, where other tests run at the same time
      assert.ok(ms < 20_000, `${what}: ${ms.toFixed(0)} ms`);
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

  it("operations that share bodies with thousands of media types, for apiward:agents", async () => {
    const many = 4000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const list = { type: "array", maxItems: 1, items: { type: "string" } };
    const content = Object.fromEntries(times((i) => [`a${i}/json`, { schema: list }]));
    const three = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(times((i) => [`/a${i}`, { get: { responses: { 200: { $ref: "#/components/responses/R" } } }, post: { requestBody: { $ref: "#/components/requestBodies/B" }, responses: { 201: { description: "" }, 409: { $ref: "#/components/responses/R" } } } }])), components: { responses: { R: { description: "", content } }, requestBodies: { B: { content } } } };
    const two = { swagger: "2.0", info: { title: "A", version: "1" }, produces: times((i) => `a/b${i}`), consumes: times((i) => `a/b${i}`), paths: Object.fromEntries(times((i) => [`/a${i}`, { post: { parameters: [{ $ref: "#/parameters/B" }], responses: { 201: { $ref: "#/responses/R" }, 409: { $ref: "#/responses/R" } } } }])), parameters: { B: { name: "b", in: "body", schema: list } }, responses: { R: { description: "", schema: list } } };
    for (const api of [three, two]) {
      const time = async (optional: string[]) => {
        const start = performance.now();
        await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": JSON.stringify(api) }), packs, optional });
        return performance.now() - start;
      };
      const without = await time([]);
      const more = (await time(["agents"])) - without;
      assert.ok(more < 1000, `${more.toFixed(0)} ms more than without the pack (${without.toFixed(0)} ms)`);
    }
  });

  it("a body with very many fields, inside each other and next to each other, for apiward:agents", async () => {
    const many = 10_000;
    const schemas = Object.fromEntries(Array.from({ length: many }, (_, i) => [`S${i}`, { properties: { "a-b": { $ref: `#/components/schemas/S${(i + 1) % many}` }, c: { $ref: `#/components/schemas/S${(i * 7) % many}` } } }]));
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { put: { requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } } }, responses: {} } } }, components: { schemas } };
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": JSON.stringify(api) }), packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId === "agents/argument-has-simple-name").length };
    };
    const without = await time([]);
    const all = await time(["agents"]);
    assert.equal(all.found, many);
    assert.ok(all.ms - without.ms < 1500, `${(all.ms - without.ms).toFixed(0)} ms more than without the pack (${without.ms.toFixed(0)} ms)`);
  });

  it("examples whose schemas refer to the next one twice, in each place", async () => {
    const levels = 40;
    const ref = (i: number) => ({ $ref: `#/components/schemas/A${i}` });
    const schemas = Object.fromEntries([...Array.from({ length: levels }, (_, i) => [`A${i}`, { allOf: [ref(i + 1), ref(i + 1)] }]), [`A${levels}`, { type: "string" }]]);
    const media = { "application/json": { schema: ref(0), example: "x" } };
    const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/a${i}`, { post: { requestBody: { content: media }, responses: { 200: { description: "OK", content: media } } } }]));
    const other = { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "string" }, example: 1 } } } } } };
    const right = { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "string" }, example: "ok" } } } } } };
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/first": { post: paths["/a0"]?.post }, ...paths, "/other": other, "/right": right }, components: { schemas } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify(api) });
    const start = performance.now();
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs });
    const ms = performance.now() - start;
    const found = issues.filter((i) => i.ruleId.endsWith("/examples-valid"));
    assert.equal(found.filter((i) => /^Example can't be checked completely, because the schema takes too many steps$/.test(i.message)).length, 2002);
    assert.deepEqual(found.filter((i) => !/can't be checked/.test(i.message)).map((i) => i.message), ["Example doesn't match its schema: must be string (got integer)"], "others are still checked after them");
    assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);

    const graph = await openapiPack.assemble("mem:///a.json", host);
    const mock = openapiPack.mock?.(graph, "3.1.0", { seed: 1, invalidStatus: 422 });
    quick("the mock", () => {
      const operation = mock?.find("POST", "/a1");
      assert.ok(operation !== undefined && "answer" in operation);
      const { status, unchecked } = operation.answer({ path: "/a1", query: "", headers: { "content-type": "application/json" }, body: '"x"' });
      assert.deepEqual([status, unchecked?.map((u) => u.split(":", 1)[0])], [200, ["The body", "The answer"]]);
    }, 2000);
    quick("all forms", () => mock?.operations.forEach((o) => o.form()), 5000);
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

  it("operations whose schemas all refer to each other, for the size as tools", async () => {
    const measure = async (many: number) => {
      const ref = (i: number) => ({ $ref: `#/components/schemas/S${i % many}` });
      const schemas = Object.fromEntries(Array.from({ length: many }, (_, i) => [`S${i}`, { properties: { a: ref(i + 1), b: ref(i * 7 + 3) } }]));
      const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { put: { requestBody: { content: { "application/json": { schema: ref(i) } } }, responses: {} } }]));
      const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) }));
      const start = performance.now();
      const found = openapiPack.tools?.(graph, "3.1.0");
      return { found, ms: performance.now() - start };
    };
    assert.equal((await measure(500)).found?.tools.length, 500);
    const { found, ms } = await measure(10_000);
    assert.equal(found, undefined, "too large to measure");
    assert.ok(ms < 5000, `${ms.toFixed(0)} ms`);
  });

  it("references into each level of a deep schema with very many properties, for the size as tools", async () => {
    for (const readOnly of [true, false]) {
      const names = Array.from({ length: 20_000 }, (_, i) => `p${i}`);
      let deep: object = { required: names, properties: Object.fromEntries(names.map((n) => [n, { readOnly }])) };
      const levels = 900;
      for (let i = 0; i < levels; i++) deep = { items: deep };
      const all = Array.from({ length: levels }, (_, i) => ({ $ref: `#/components/schemas/D${"/items".repeat(i)}` }));
      const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { put: { requestBody: { content: { "application/json": { schema: { allOf: all } } } }, responses: {} } } }, components: { schemas: { D: deep } } }) }));
      const start = performance.now();
      assert.equal(openapiPack.tools?.(graph, "3.1.0"), undefined, "too large to measure");
      const ms = performance.now() - start;
      assert.ok(ms < 4000, `${ms.toFixed(0)} ms`);
    }
  });

  it("operations that share very long texts and names, for the size as tools", async () => {
    const long = "x".repeat(1_000_000);
    const many = 20_000;
    const paths = (item: object) => Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, item]));
    const apis = [
      { paths: paths({ get: { $ref: "#/x-op" } }), "x-op": { operationId: long, summary: long, description: long, responses: {} } },
      { paths: paths({ get: { parameters: [{ $ref: "#/components/parameters/P" }], responses: {} } }), components: { parameters: { P: { name: long, in: "query", required: true } } } },
      { paths: paths({ put: { requestBody: { content: { "application/json": { schema: { $ref: `#/components/schemas/S` } } } }, responses: {} } }), components: { schemas: { S: { $ref: `#/components/schemas/${long}` }, [long]: { type: "string" } } } },
    ];
    for (const api of apis) {
      const graph = await openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }) }));
      const start = performance.now();
      openapiPack.tools?.(graph, "3.1.0");
      const ms = performance.now() - start;
      assert.ok(ms < 3000, `${ms.toFixed(0)} ms`);
    }
  });

  it("thousands of operations that share thousands of amounts as parameters, for apiward:agents", async () => {
    const many = 10_000;
    const parameters = Array.from({ length: many }, (_, i) => ({ name: `a${i}_amount`, in: "query", schema: { type: "number" } }));
    const additionalOperations = Object.fromEntries(Array.from({ length: many }, (_, i) => [`M${i}`, { responses: {} }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.2.0", info: { title: "A", version: "1" }, paths: { "/a": { parameters, additionalOperations } } }) });
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId === "agents/money-has-currency").length };
    };
    const without = await time([]);
    const more = await time(["agents"]);
    assert.equal(more.found, many);
    assert.ok(more.ms - without.ms < 2500, `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("thousands of operations that share parameters with many amounts and sizes in them, for apiward:agents", async () => {
    const many = 3000;
    const properties = Object.fromEntries(Array.from({ length: many }, (_, i) => [[`a${i}_amount`, { type: "number" }], [`a${i}_width`, { type: "number" }], [`a${i}_weight`, { type: "number", description: "0 ".repeat(200) }]]).flat());
    const parameters = [{ name: "cursor", in: "query", schema: { type: "string" } }, ...Array.from({ length: 20 }, (_, i) => ({ name: `p${i}`, in: "query", schema: { $ref: "#/components/schemas/S" } }))];
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { get: { parameters, responses: { 200: { description: "OK", content: { "application/json": { schema: { $ref: "#/components/schemas/S" } } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas: { S: { type: "object", properties } } } }) });
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional, overrides: new Map([["agents/list-can-be-narrowed", "info"]]) });
      return { ms: performance.now() - start, found: (rule: string) => issues.filter((i) => i.ruleId === `agents/${rule}`).length };
    };
    const without = await time([]);
    const more = await time(["agents"]);
    assert.deepEqual([more.found("money-has-currency"), more.found("quantity-has-unit")], [many, 2 * many]);
    assert.ok(more.ms - without.ms < 4000, `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("schemas with amounts that all refer to each other, for apiward:agents", async () => {
    const n = 200;
    const ref = (i: number) => ({ $ref: `#/components/schemas/S${i}` });
    const all = Array.from({ length: n }, (_, i) => ref(i));
    const schemas = Object.fromEntries(all.map((_, i) => [`S${i}`, { type: "object", properties: { price: { type: "number", description: "a ".repeat(2000) }, ...Object.fromEntries(all.map((r, k) => [`p${k}`, r])) }, anyOf: all }]));
    const paths = Object.fromEntries(all.map((r, i) => [`/a${i}`, { get: { parameters: [{ name: "cursor", in: "query", schema: { type: "string" } }], responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "array", items: r } } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional });
      return { ms: performance.now() - start, found: (rule: string) => issues.filter((i) => i.ruleId === `agents/${rule}`).length };
    };
    const without = await time([]);
    const more = await time(["agents"]);
    assert.deepEqual([more.found("money-is-exact"), more.found("page-says-more")], [n, n]);
    assert.ok(more.ms - without.ms < 5000, `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("paths that share an answer with thousands of lists, for apiward:agents", async () => {
    const many = 3000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const list = { type: "array", items: { type: "string" } };
    const schemas = { Big: { properties: Object.fromEntries(times((i) => [`x${i}`, list])) }, ...Object.fromEntries(times((i) => [`S${i}`, { allOf: Array.from({ length: 20 }, (_, k) => ({ $ref: `#/components/schemas/S${(i * 20 + k) % many}` })).concat({ $ref: "#/components/schemas/Big" }) }])) };
    const content = Object.fromEntries(times((i) => [`a${i}/json`, { schema: { $ref: `#/components/schemas/S${i}` } }]));
    const own = (i: number) => ({ description: "", content: { "application/json": { schema: { $ref: `#/components/schemas/S${i}` } } } });
    const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(times((i) => [`/n${i}`, { get: { responses: { 200: { $ref: "#/components/responses/R" }, 201: own(i) } } }])), components: { responses: { R: { description: "", content } }, schemas } };
    const time = async (optional: string[]) => {
      const start = performance.now();
      await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": JSON.stringify(api) }), packs, optional });
      return performance.now() - start;
    };
    const without = await time([]);
    const more = (await time(["agents"])) - without;
    // Usually 4 times as long, and 11 times if each path looks at the lists again. GitHub's computers can be half as fast as another
    assert.ok(more < Math.max(2500, 7 * without), `${more.toFixed(0)} ms more than without the pack (${without.toFixed(0)} ms)`);
  });

  it("thousands of operations with very long texts and answers that they share, for apiward:agents", async () => {
    const many = 3000; // more than 10,000 aliases, or a million nodes in them, are refused
    const text = `${"when after once check ".repeat(100)}${"x".repeat(1_000_000)}`;
    const api = (i: number) => `  /a${i}: { get: { description: *t, summary: *t, responses: { "202": *r } } }\n`;
    const yaml = `openapi: 3.1.0\ninfo: { title: A, version: "1" }\nx-t: &t ${JSON.stringify(text)}\nx-r: &r { description: *t, content: { ${Array.from({ length: 50 }, (_, i) => `a${i}/json: { schema: { type: object } }`).join(", ")} } }\npaths:\n${Array.from({ length: many }, (_, i) => api(i)).join("")}`;
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": yaml }), packs, optional });
      return { ms: performance.now() - start, found: (rule: string) => issues.filter((i) => i.ruleId === `agents/${rule}`).length };
    };
    const without = await time([]);
    const more = await time(["agents"]);
    assert.deepEqual([more.found("accepted-says-next"), more.found("description-tells-apart")], [many, 1]);
    assert.ok(more.ms - without.ms < Math.max(3000, 7 * without.ms), `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("thousands of operations that share a 202 with thousands of media types, for apiward:agents", async () => {
    const many = 8000;
    const content = Object.fromEntries(Array.from({ length: many }, (_, i) => [`a${i}/json`, { schema: { type: "object" } }]));
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { post: { responses: { 202: { $ref: "#/components/responses/R" } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { responses: { R: { description: "Accepted", content } } } }) });
    const time = async (optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId === "agents/accepted-says-next").length };
    };
    const without = await time([]);
    const more = await time(["agents"]);
    assert.equal(more.found, many);
    assert.ok(more.ms - without.ms < Math.max(1500, 7 * without.ms), `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("thousands of schemas that share very large ones, for apiward:recommended", async () => {
    const many = 5000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas = {
      Big: { properties: Object.fromEntries(times((i) => [`x${i}`, { type: "string", default: 5, enum: times((k) => k).slice(0, 5) }])), required: times((i) => `y${i}`) },
      Choice: { required: ["z"], oneOf: times((i) => S(`S${i}`)) },
      ...Object.fromEntries(times((i) => [`S${i}`, { allOf: [S("Big"), S("Choice"), { ...S(`S${(i + 1) % many}`) }, { properties: { [`x${i}`]: { required: ["a"] }, n: { allOf: [S(`S${(i * 7) % many}`), S(`S${(i * 11) % many}`)] } } }] }])),
      ...Object.fromEntries(times((i) => [`T${i}`, { allOf: [S("Big"), { properties: { [`x${i}`]: { required: ["a"] }, n: { allOf: [S(`T${(i * 7) % many}`), S(`T${(i * 11 + 1) % many}`)] } } }] }])),
    };
    const paths = Object.fromEntries(times((i) => [`/a${i}`, { get: { responses: { 200: { description: "", content: { "application/json": { schema: { anyOf: [S(`S${i}`), S(`T${i}`)] } } } }, 429: { description: `rate-limit-${"rate-limit-1,1,".repeat(3)}`, content: { "application/json": { schema: S(`T${i}`) } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const time = async (more: object) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, ...more });
      assert.deepEqual(issues.filter((i) => i.message.includes("crashed")), []);
      return performance.now() - start;
    };
    const without = await time({});
    const more = (await time({ recommended: true, optional: ["agents"] })) - without;
    assert.ok(more < Math.max(3000, 7 * without), `${more.toFixed(0)} ms more than without the rules (${without.toFixed(0)} ms)`);
  });

  it("thousands of schemas that share a very long list of required names, for apiward:recommended", async () => {
    const many = 8000;
    const times = <T>(make: (i: number) => T) => Array.from({ length: many }, (_, i) => make(i));
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas = { Big: { required: times((i) => `y${i}`) }, ...Object.fromEntries(times((i) => [`S${i}`, { allOf: [S("Big"), { description: "x" }] }])) };
    const paths = { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { anyOf: times((i) => S(`S${i}`)) } } } } } } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const time = async (recommended: boolean) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, recommended });
      return { ms: performance.now() - start, issues };
    };
    const without = await time(false);
    const more = await time(true);
    assert.ok(more.issues.some((i) => i.message.startsWith("`required` wasn't checked in all schemas")));
    assert.ok(more.ms - without.ms < Math.max(1500, 7 * without.ms), `${without.ms.toFixed(0)} ms, and ${more.ms.toFixed(0)} ms with the rules`);
  });

  it("one waiver with a very long unknown field, in thousands of places", async () => {
    const text = `openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: {}\nx-one: &a { rule: a/b, reason: x, ? ${"n".repeat(100_000)} : 1 }\nx-apiward-waive: [${Array.from({ length: 9000 }, () => "*a").join(", ")}]\n`;
    const { apis } = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": text }), packs });
    const problems = apis[0]?.waiverProblems ?? [];
    assert.equal(problems.length, 21);
    assert.equal(problems.at(-1)?.message, "and 8980 more like these");
    assert.ok(JSON.stringify(problems).length < 10_000);
  });

  it("circles of lists that are put together, and callbacks inside each other, for apiward:recommended", async () => {
    const S = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const circle = (letter: string, size: number, make: (next: object) => object) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`${letter}${i}`, make(S(`${letter}${(i + 1) % size}`))]));
    const list = (items: object) => ({ type: "array", items });
    const beside = (next: object) => ({ ...next, title: "x", required: ["a"] });
    const schemas = { ...circle("A", 5000, list), ...circle("B", 5001, list), ...circle("C", 5000, beside), ...circle("D", 5000, (then) => ({ then })), ...circle("E", 10_000, (next) => next) };
    const answer = (schema: object) => ({ description: "", content: { "application/json": { schema } } });
    const deep = 10_000;
    const callbacks = Object.fromEntries(Array.from({ length: deep }, (_, i) => [`c${i}`, { "{$url}": { post: { responses: {}, callbacks: { next: { $ref: `#/components/callbacks/c${(i + 1) % deep}` } } } } }]));
    const all = { A: { allOf: [S("A0"), S("B0")] }, C: S("C0"), D: S("D0"), E: S("E0") };
    const paths = { "/a": { post: { responses: Object.fromEntries(Object.values(all).map((s, i) => [String(200 + i), answer(s)])), callbacks: { c: { $ref: "#/components/callbacks/c0" } } } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas, callbacks } }) });
    const ids = ["required-property-described", "returned-property-described"].map((r) => `apiward/${r}`);
    const time = async (severity: "off" | "warn") => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, recommended: true, overrides: new Map(ids.map((id) => [id, severity])) });
      assert.deepEqual(issues.filter((i) => ids.includes(i.ruleId) && i.message.includes("crashed")), []);
      return performance.now() - start;
    };
    const without = await time("off");
    const more = (await time("warn")) - without;
    assert.ok(more < Math.max(4000, 7 * without), `${more.toFixed(0)} ms more than without the rules (${without.toFixed(0)} ms)`);
  });

  it("long descriptions of an answer that says to wait, for apiward:agents", async () => {
    const texts = ["1,".repeat(MB / 2), "rate-limit-".repeat(MB / 11), "retry after ".repeat(MB / 12), "9 ".repeat(MB / 2), "back".repeat(MB / 4), "try 1.1".repeat(MB / 7), "requests a ".repeat(MB / 11), "in 1.".repeat(MB / 5), "in a a a ".repeat(MB / 9), "resets 1.1".repeat(MB / 10), "one ".repeat(MB / 4), "\n".repeat(MB)];
    for (const text of texts) {
      const api = { openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 429: { description: text, headers: { [text]: {} } } }, description: text } } } };
      const start = performance.now();
      await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": JSON.stringify(api) }), packs, optional: ["agents"] });
      const ms = performance.now() - start;
      assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 12))}: ${ms.toFixed(0)} ms`);
    }
  });

  it("a config with very many rules that don't exist", () => {
    const builtIn = builtInIds(packs, ["3.1.0"]);
    const settings = new Map(Array.from({ length: 100_000 }, (_, i) => [`apiward/${"a".repeat(i % 50)}${i}`, "warn" as const]));
    const start = performance.now();
    const found = unusedRules(settings, { builtIn, own: new Set(), extended: new Set(), where: "rules" });
    assert.equal(found.length, 21);
    assert.match(found.at(-1)?.note ?? "", /99980 more entries do nothing/);
    assert.ok(performance.now() - start < 1000);
  });

  it("schemas that share very large parts, for apiward:agents", async () => {
    const many = 500;
    const each = (make: (i: number) => object, name = "s") => Object.fromEntries(Array.from({ length: many }, (_, i) => [`${name}${i}`, make(i)]));
    const all = { properties: each(() => ({ type: "string" }), "p") };
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    // Each has the large one in its own oneOf, and leads to the next two
    // The first variant is the answer, so that the rest of the long list isn't needed
    const Early = { oneOf: [{ type: "string" }, ...Array.from({ length: many }, () => ref("All"))] };
    const schemas = { Early, Often: { allOf: Array.from({ length: 90 }, () => ref("Early")) }, All: all, Wide: { oneOf: Array.from({ length: many }, () => ref("All")) }, ...each((i) => ({ allOf: [ref("All"), ref(`s${(i + 1) % many}`), ref(`s${(i + 2) % many}`), ref("Wide")], properties: { error: ref(`s${(i + 3) % many}`), data: ref(`s${(i + 5) % many}`) } })) };
    const json = (i: number) => ({ content: { "application/json": { schema: ref(`s${i}`) } } });
    const parameters = Array.from({ length: many }, (_, i) => ({ name: `q${i}`, in: "query", schema: ref(`s${i}`) }));
    const often = { content: { "application/json": { schema: ref("Often") } } };
    const operation = (i: number) => ({ requestBody: i % 2 === 0 ? json(i) : often, responses: { 201: json(i), 200: json(i), 409: json(i) } });
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { parameters: i === 0 ? parameters : [], get: operation(i), post: operation(i) }]));
    const graph = JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } });
    const time = async (optional: string[]) => {
      const start = performance.now();
      await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": graph }), packs, optional });
      return performance.now() - start;
    };
    const without = await time([]);
    const more = (await time(["agents"])) - without;
    assert.ok(more < 3000, `${more.toFixed(0)} ms more than without the pack (${without.toFixed(0)} ms)`);
  });

  it("long texts that are nearly credentials, for apiward:secrets and a rule with secret", async () => {
    const starts = ["ghp_", "ghs_1_eyJ", "ghs_a_eyJa.", "github_pat_", "glpat-", "glpat-a.", "xoxb-", "xoxb-123456789-", "xoxe.xoxp-1-", "xapp-1-A1234567-", "sk_live_", "npm_", "pypi-", "AIza", "SG.", "SG.aaaaaaaaaaaaaaaaaaaa.", "dop_v1_", "shpat_", "hvs.", "hf_", "hf_oauth_", "sk-", "sk-ant-api03-", "T3Blbk" + "FJ", "sk-aaaaaaaaaaaaaaaaT3Blbk" + "FJ", "AccountKey=", "hooks.slack.com/services/T1234567/", "hooks.slack.com/workflows/T1234567/A1234567/1", "AccessKeyId=AKIA", "&amp;", "&amp;token=", "://a:b1@$", "://a:b1@sha256:", "eyJ", "eyJhbGciOiJ9.", "eyJhbGciOiJ9.eyJhbGciOiJ9.", "Bearer ", "bearer a", "Basic ", "Basic QWxhZGRpbjpv", "://", "://a:", "://a:b", "a:b@", "?token=", "&api_key=a1", "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA ", "-----BEGIN A B C ", "\\n", "%3D", "=", "A", "a1", ".", "-", "_",
      "glpat-aaaaaaaaaaaaaaaaaaaa...", "Bearer%20", "Bearer+", "Basic%20", "Basic+", "%20", "+", "\\nBearer ", "eyAi", "ewog.", "ewogICJhbGciOiJ9.ewogICJhbGciOiJ9.", "Bearer eyAi.ey", ".ey", "shpca_", "Bearer%2F", "Bearer a%2F", "Basic%2B", "%2F", "%2", "?token=%2F", "://a:%2F", "://a:b@/", "://a:b@(", "config-", "a1_", "?api_key=0a", `?api_key=${"7c9e66f9".repeat(4)}`];
    const id = "AKIA" + "Q3V7XK2M" + "T5RZ4LWB";
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    // What is long after a start, and what is read only if the start is right
    const long: [string, string][] = [
      ...["glpat-k7", "gloas-k7"].map((start): [string, string] => [`${start}…`, start + ".".repeat(MB)]),
      ...[" ", "\\n", " &", "&Signature", "'", ",\n"].map((after): [string, string] => [`AccessKeyId=${JSON.stringify(after)}`, `AccessKeyId=${id}${after.repeat(500)}&`.repeat(MB / 1000)]),
      ["a signed part of 1 MB", `AccessKeyId=${id}${" ".repeat(MB)}&`],
      ...["\\", "\\\\n", "a:", ":\n", "A".repeat(39) + ":", "A".repeat(40) + " "].map((after): [string, string] => [`a key and ${JSON.stringify(after.slice(0, 5))}`, `-----BEGIN PRIVATE KEY-----${after.repeat(Math.ceil(1000 / after.length))}`.repeat(MB / 1000)]),
      ["a hexadecimal key", `?api_key=${"7c9e66f98a".repeat(MB / 10)}g`],
      ["a password of digits", `Basic ${base64(`anna:anna${"1".repeat(MB / 2)}a`)}`],
      ["a password of weak words", `Basic ${base64(`anna:${"passroot7K".repeat(MB / 20)}`)}`],
      ["a password of letters", `Basic ${base64(`anna:${"vKqmZrTwLp".repeat(MB / 20)}`)}`],
      ["an ID in signed URLs, and without one at the end", `https://a.com/?AWSAccessKeyId=${id}&Signature=a `.repeat(MB / 60) + `AccessKeyId=${id}`],
      ["a key after many placeholders", `${"-----BEGIN PRIVATE " + "KEY-----"}\n...\n`.repeat(MB / 30) + ["-----BEGIN PRIVATE ", "KEY-----"].join("") + "\n" + "k7VbQ2mXz9".repeat(8)],
      ...["\\", "\\/", "\\u0026", "\\u002", "\\\\\\/:", ":\\/\\/a:"].map((escape): [string, string] => [`escapes such as ${escape}`, escape.repeat(MB / escape.length)]),
      ["credentials between escapes", `\\/${id} `.repeat(MB / 23)],
      ["an encoded token", `?access_token=${"k7%2Fb9%2B".repeat(MB / 10)}`],
      ["a token before full stops", `Bearer k7Vb2QmXz94Tq8LwRc1N${".".repeat(MB)}`],
      ["a readable name", `glagent-${"config-for-prod2_".repeat(MB / 17)}`],
      ["one that is nearly readable", `Bearer ${"a-1".repeat(MB / 3)}_9x9x`],
      ["a key of zeros", `-----BEGIN PRIVATE KEY-----${"A".repeat(900)}`.repeat(MB / 1000)],
      ["a long user", `Basic ${base64(`${"a7".repeat(MB / 4)}:${"a7".repeat(MB / 4)}1`)}`],
    ];
    const { rules } = compileRules({ "acme/a": { secret: "acme_[a-z0-9]{32}" }, "acme/b": { secret: "^(a+)+$" } }, { baseUri: "mem:///c.yaml" });
    for (const [start, text] of [...starts.map((s) => [s, s.repeat(Math.ceil(MB / s.length))] as const), ...long]) {
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1", description: text }, paths: {}, [`x-${text}`]: { a: 1 } }) });
      const began = performance.now();
      const result = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional: ["secrets"], rules });
      assert.ok(performance.now() - began < 3000, `${start}: ${(performance.now() - began).toFixed(0)} ms`);
      assert.deepEqual(result.issues.filter((i) => i.ruleId === "apiward/rule-crashed"), [], start);
    }
  });

  it("thousands of references to the same values, and credentials below very long names, for apiward:secrets", async () => {
    const many = 5000;
    const token = "ghp_" + "k3Vx9QmT2bLr7YwN" + "c5HsJ8dFg4ZpR6uKa1Ee";
    const ref = { $ref: "#/components/schemas/s" };
    const schemas = { s: { description: "x ".repeat(MB / 2), default: token, properties: Object.fromEntries(Array.from({ length: many }, (_, i) => [`p${i}`, ref])) } };
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: ref } } } } } }]));
    let below: object = Object.fromEntries(Array.from({ length: many }, (_, i) => [`n${i}`, token]));
    for (let i = 0; i < 10; i++) below = { [`${i}${"y".repeat(MB / 1000)}`]: below };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }), "mem:///b.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: {}, "x-a": below }) });
    const time = async (entry: string, optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry }], { host, packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId.startsWith("secrets/")).length };
    };
    for (const [entry, found] of [["mem:///a.json", 1], ["mem:///b.json", many]] as const) {
      const without = await time(entry, []);
      const run = await time(entry, ["secrets"]);
      assert.equal(run.found, found);
      assert.ok(run.ms - without.ms < 1500, `${entry}: ${run.ms.toFixed(0)} ms, ${without.ms.toFixed(0)} without`);
    }
  });

  it("thousands of credentials in one text and one object, for apiward:secrets and a rule with secret", async () => {
    const many = 20_000;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let seed = 7;
    const ids = Array.from({ length: many }, () => "AKIA" + Array.from({ length: 16 }, () => letters[(seed = (seed * 48271) % 2147483647) % 32]).join(""));
    const { rules } = compileRules({ "acme/a": { secret: "^AKIA[A-Z0-9]{16}$" } }, { baseUri: "mem:///c.yaml" });
    // The second one is written with an escape after each, so that the file doesn't have the same text
    for (const more of [{ description: ids.map((id) => `AccessKeyId=${id}`).join(" ") }, { description: ids.join("\n") }, { "x-a": Object.fromEntries(ids.map((id) => [id, 1])) }]) {
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1", ...more }, paths: {} }) });
      const began = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional: ["secrets"], rules });
      assert.ok(performance.now() - began < 3000, `${(performance.now() - began).toFixed(0)} ms`);
      assert.ok(issues.filter((i) => i.ruleId === "secrets/known-token").length > many * 0.8);
    }
  });

  it("changed descriptions: a long one that became thousands, and schemas that all meet each other", async () => {
    const load = (api: object) => openapiPack.assemble("mem:///a.json", new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, ...api }) }));
    const paths = (response: (i: number) => object) => Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`/a${i}`, { get: { responses: { 200: response(i) } } }]));
    const [was, is] = [await load({ paths: paths(() => ({ $ref: "#/components/responses/r" })), components: { responses: { r: { description: "x ".repeat(MB / 2) } } } }), await load({ paths: paths((i) => ({ description: `${i}` })) })];
    const { changes } = quick("long", () => diffApis(was, is, openapiPack, { descriptions: true }));
    const texts = changes.filter((c) => c.text !== undefined);
    assert.equal(texts.length, 3000);
    assert.ok(texts.every((c) => (c.text?.before?.length ?? 0) <= 10_001 && c.message.length < 500));

    // Each level refers twice to the next one, by other names in the two versions
    const levels = (n: number, text: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { description: text, properties: { a: { $ref: `#/components/schemas/s${(i + 1) % n}` }, b: { $ref: `#/components/schemas/s${(i + 2) % n}` } } }]));
    const api = (n: number, text: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/s0" } } } } } } } }, components: { schemas: levels(n, text) } });
    const [b, a] = [await api(101, "x"), await api(100, "x")];
    quick("pairs", () => diffApis(b, a, openapiPack, { descriptions: true }));
    const [d, c] = [await api(161, "x".repeat(5000)), await api(160, "y".repeat(5000))];
    const found = quick("texts", () => diffApis(d, c, openapiPack, { descriptions: true }), 3000); // up to the limit, which takes a while
    assert.deepEqual([found.toolErrors, found.changes.map((x) => x.message)], [[], ["Too many summaries and descriptions changed, or can be compared with each other, so none of them are listed"]]);
    // Long texts that only differ at their end, and in each schema
    const ends = (n: number, text: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/s0" } } } } } } } }, components: { schemas: Object.fromEntries(Object.entries(levels(n, "")).map(([k, v]) => [k, { ...v, description: `${"x".repeat(40_000)}${text}${k}` }])) } });
    const [g, h] = [await ends(101, "a"), await ends(100, "b")];
    quick("ends", () => diffApis(g, h, openapiPack, { descriptions: true }));

    // A long chain of schemas that aren't components
    const chain = (n: number, t: string) => load({ paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/x-s/s0" } } } } } } } }, "x-s": Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { description: t, properties: { next: i + 1 < n ? { $ref: `#/x-s/s${i + 1}` } : {} } }])) });
    const [e, f] = [await chain(6000, "x"), await chain(6000, "y")];
    const { changes: all } = quick("chain", () => diffApis(e, f, openapiPack, { descriptions: true }));
    assert.equal(all.length, 6000);
    assert.ok(all.every((x) => x.message.length < 200));
  });

  it("conditions inside each other, with a pattern that can't be read", () => {
    let schema: object = { required: ["b"] };
    for (let i = 0; i < 200; i++) schema = { if: { properties: { a: { pattern: "(" } } }, then: schema, else: false };
    const compiled = compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true });
    assert.equal(quick("invalid", () => compiled.validate(fromValue({ a: "x" }))).length > 0, true);
    assert.equal(quick("valid", () => compiled.validate(fromValue({ a: "x", b: 1 }))).length, 0);
  });

  it("recorded traffic: thousands of requests with new problems each, and bodies that are hard to read", async () => {
    const schema = { type: "object", additionalProperties: false, properties: { a: { enum: [" (got 1".repeat(20_000)] }, next: { $ref: "#/components/schemas/S" } } };
    const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p${i}/{id}`, { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/S" } } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas: { S: schema } } }) });
    const line = (i: number, body: string) => `{"request":{"method":"GET","url":"/p${i % 1000}/${i}"},"response":{"status":200,"headers":{"content-type":"application/json","x-${i}":"1"},"body":${JSON.stringify(body)}}}`;
    const text = [...Array.from({ length: 5000 }, (_, i) => line(i, `{"k${i}":1,"a":2}`)), line(0, "[".repeat(200_000)), line(0, `${'{"next":'.repeat(5000)}{}${"}".repeat(5000)}`), line(0, `{${Array.from({ length: 50_000 }, (_, i) => `"x${i}":1`).join(",")}}`)].join("\n");
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.json" }, host)) as TrafficApi;
    const { exchanges } = quick("read", () => readRecording(new TextEncoder().encode(text), "t"));
    assert.equal(quick("compare", () => sortTraffic(exchanges, [api], undefined), 5000), 0);
    assert.ok(quick("issues", () => api.check.issues({ api: "a", format: "openapi", context: "dev" })).length < 7000);
    assert.ok(api.check.summary().notListed > 3000);
  });

  it("recorded traffic: a request with a very long name that looks like a message", async () => {
    const operation = { requestBody: { content: { "application/json": { schema: { type: "object", additionalProperties: { type: "integer" } } } } }, responses: { 200: { description: "" } } };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/p": { post: operation } } }) });
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.json" }, host)) as TrafficApi;
    const body = JSON.stringify({ [': property "'.repeat(50_000)]: "x" });
    const { exchanges } = readRecording(new TextEncoder().encode(JSON.stringify({ request: { method: "POST", url: "/p", headers: { "content-type": "application/json" }, body }, response: { status: 200 } })), "t");
    assert.equal(quick("compare", () => sortTraffic(exchanges, [api], undefined)), 0);
    assert.equal(api.check.issues({ api: "a", format: "openapi", context: "dev" })[0]?.message.slice(0, 80), "POST /p accepts a wrong request: The body at /*: must be integer (got string); i");
  });

  it("recorded GraphQL: queries, variables, answers and schemas that are made to take long", async () => {
    const each = (n: number, f: (i: number) => string, by = " ") => Array.from({ length: n }, (_, i) => f(i)).join(by);
    const wide = 5000;
    const schema = `type Query { a: A, i: I, list: [A!]!, u: U, f(in: In, wide: Wide): Int, g(s: String): Int, l: ${"[".repeat(900)}Int${"]".repeat(900)}, e: [E], t(v: [Tagged]): Int }\nenum E { ${"A".repeat(MB)} }\ninput Tagged ${"@d ".repeat(20_000)} { x: Int }\ntype A { a: A, b: A, x: Int, i: I }\ninterface I { x: Int }\nunion U = ${each(wide, (i) => `T${i}`, " | ")}
      ${each(wide, (i) => `type T${i} implements I { x: Int, i: I, u: U }`, "\n")}\ninput In { in: In, list: [In], x: Int }\ninput Wide { ${each(wide, (i) => `f${i}: Int!`)} }`;
    const host = new MemoryHost({ "mem:///a.graphql": schema });
    const n = 20_000;
    const nest = (depth: number, inside: string) => `${'{"a":'.repeat(depth)}${inside}${"}".repeat(depth)}`;
    const chain = (fields: (i: number) => string) => `{ ...F0 } ${each(n, (i) => `fragment F${i} on ${i === 0 ? "Query" : "A"} { ${fields(i + 1)} }`)} fragment F${n} on A { x }`;
    const tried: Record<string, [query: string, data: string, variables?: string]> = {
      "each fragment spreads the next twice": [chain((i) => `a { ...F${i} ...F${i} }`), nest(n, '{"x":1}')],
      "each fragment has the next in two fields": [`{ ...F0 } fragment F0 on Query { a { ...F1 } } ${each(n - 1, (i) => `fragment F${i + 1} on A { a { ...F${i + 2} } b { ...F${i + 2} } }`)} fragment F${n} on A { x }`, nest(n, '{"x":1}')],
      "fragments without fields that spread the next twice": [`{ a { ...F1 } } ${each(n, (i) => `fragment F${i + 1} on A { ...F${i + 2} ... @skip(if: $no) { ...F${i + 2} } }`)} fragment F${n + 1} on A { x }`, '{"a":{"x":1}}'],
      "a circle of fragments": [`{ a { ...F0 } } ${each(n, (i) => `fragment F${i} on A { a { ...F${(i + 1) % n} } ...F${(i + 1) % n} }`)}`, nest(n, "null")],
      "all fragments at each level": [`{ a { ...G0 } } fragment Big on A { ${each(n, (i) => `x${i}: x`)} } ${each(n, (i) => `fragment G${i} on A { a { ...G${i + 1} ...Big } }`)} fragment G${n} on A { x }`, nest(n, "null")],
      "deep selections": [`${"{ a ".repeat(200_000)}${"}".repeat(200_000)}`, "{}"],
      "deep values": [`{ f(in: ${"[".repeat(200_000)}) }`, "{}"],
      "deep variables": ["query($v: In) { f(in: $v) }", '{"f":1}', `{"v":${'{"in":'.repeat(3000)}{"x":"x"}${"}".repeat(3000)}}`],
      "very many aliases": [`{ ${each(100_000, (i) => `a${i}: a { x }`)} }`, `{${each(100_000, (i) => `"a${i}":{"x":"1"}`, ",")}}`],
      "one name very often": [`{ ${each(100_000, () => "a { x }")} }`, '{"a":{"x":1}}'],
      "a huge list": ["{ list { x a { x } } }", `{"list":[${each(300_000, () => '{"x":"1"}', ",")}]}`],
      "a list of nulls": ["{ list { x } }", `{"list":[${each(500_000, () => "null", ",")}]}`],
      "a fragment for each type of a union": [`{ u { __typename ${each(wide, (i) => `... on T${i} { x }`)} } i { u: x ... on U { x } ${each(wide, () => "... on I { x }")} } }`, `{"u":{"__typename":"T7","x":1},"i":{"u":1}}`],
      "many objects without what they need": ["query($v: [Wide]) { f(wide: $v) }", '{"f":1}', `{"v":[${each(100_000, () => "{}", ",")}]}`],
      "many directives at each level": [`{ a { ...F } } fragment F on A { a { ...F } x ${"@include(if: true) ".repeat(100_000)} }`, nest(n, "null")],
      "a directive with many arguments at each level": [`{ a { ...F } } fragment F on A { a { ...F } x @include(${each(100_000, (i) => `a${i}: 1`)}) }`, nest(n, "null")],
      "a text with many empty lines": [`{ g(s: """${"\n".repeat(400_000)}""") }`, '{"g":1}'],
      "a type with many lists": [`{ l }`, `{"l":[${each(100_000, () => "1", ",")}]}`],
      "a long enum value": [`{ e }`, `{"e":[${each(50_000, () => "1", ",")}]}`],
      "an input with many directives": [`query($v: [Tagged]) { t(v: $v) }`, '{"t":1}', `{"v":[${each(100_000, () => "{}", ",")}]}`],
      "a long name": [`{ ${"a".repeat(MB)}(${"b".repeat(MB)}: 1) }`, "{}"],
    };
    const api = (await loadTrafficApi({ id: "a", entry: "mem:///a.graphql" }, host)) as TrafficApi;
    for (const [what, [query, data, variables]] of Object.entries(tried)) {
      const exchange = { at: "line 1", method: "POST", path: "/graphql", query: "", headers: {}, body: `{"query":${JSON.stringify(query)}${variables === undefined ? "" : `,"variables":${variables}`}}`, status: 200, answerHeaders: {}, answerBody: `{"data":${data}}` };
      quick(what, () => sortTraffic([exchange], [api], undefined), 3000);
    }
    const errors = `{"data":{"list":[]},"errors":[${each(50_000, (i) => `{"message":"","path":["list",${i},"a"]}`, ",")}]}`;
    const small = { at: "line 2", method: "POST", path: "/graphql", query: "", headers: {}, body: JSON.stringify({ query: "{ list { x } }" }), status: 200, answerHeaders: {}, answerBody: '{"data":{"list":[{"x":true}]}}' };
    quick("errors", () => sortTraffic([{ ...small, answerBody: errors }], [api], undefined));
    // Those that took too long don't keep others from being compared
    quick("many small ones", () => sortTraffic(Array.from({ length: 5000 }, () => small), [api], undefined), 3000);
    const { unchecked, requests } = api.check.summary();
    assert.deepEqual([requests, unchecked["requests that take too long to compare"], unchecked["queries that are nested too deeply"]], [Object.keys(tried).length + 5000, 7, 2]);
    assert.ok(quick("issues", () => api.check.issues({ api: "a", format: "graphql", context: "dev" })).some((i) => /^Query\.list must be|^A\.x must be Int, and an answer has a boolean \(5,000 times/.test(i.message)));
  });

  it("GraphQL: a description with very many empty lines", () => {
    const { doc } = quick("parse", () => graphqlPack.parse(`"""${"\n".repeat(MB)}"""\ntype Query { a: Int }`, "mem:///a.graphql"));
    assert.notEqual(doc, undefined);
  });

  it("GraphQL: thousands of fields, types and arguments for the rules of agents", async () => {
    const n = 5000;
    const each = (f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("\n");
    const text = `scalar Decimal\ninput Page {\n${each((i) => `p${i}: Int`)}\n}\ninterface I { amount: Decimal }\ntype Query {\n${each((i) => `a${i}(page: Page): [T${i}]`)}\nwide(${each((i) => `x${i}Interval: Int`)}): Wide\n}\ntype Wide {\n${Array.from({ length: 60_000 }, (_, i) => `f${i}: Int @deprecated`).join("\n")}\n${each((i) => `x${i}Width: Int`)}\n${each((i) => `y${i}Interval: Int`)}\n}\n${each((i) => `type T${i} implements I { amount: Decimal, next: T${(i + 1) % n}, i: I }`)}`;
    const host = new MemoryHost({ "mem:///a.graphql": text });
    const start = performance.now();
    const plain = await check([{ id: "a", files: ["mem:///a.graphql"] }], { host, packs: [graphqlPack] });
    const between = performance.now();
    const all = await check([{ id: "a", files: ["mem:///a.graphql"] }], { host, packs: [graphqlPack], recommended: true, optional: ["agents"] });
    const more = performance.now() - between - (between - start);
    assert.deepEqual([plain.issues.length, all.issues.some((i) => i.message.includes("crashed"))], [0, false]);
    assert.ok(more < 2000, `${Math.round(more)} ms more than without the packs`);
  });

  it("thousands of references to one that has a very large object beside it", async () => {
    const wide = { $ref: "#/components/schemas/T", ...Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`x-${i}`, 0])) };
    const properties = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`p${i}`, { $ref: "#/components/schemas/N" }]));
    const text = JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { properties } } } } } } } }, components: { schemas: { N: wide, T: { type: "string" } } } });
    const start = performance.now();
    const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": text }), packs: [openapiPack], recommended: true });
    const ms = performance.now() - start;
    assert.ok(!issues.some((i) => i.message.includes("crashed")));
    assert.ok(ms < 3000, `${ms.toFixed(0)} ms`);
  });
});
