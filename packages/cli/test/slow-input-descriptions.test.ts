import { graphqlPack } from "@apiward/format-graphql";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange } from "../../engine/src/project/semver.ts";
import { builtInIds, unusedRules, check, closest, compileSchema, diffApis, fromValue, isClearTypo, MemoryHost } from "@apiward/engine";
import { findPrefixes, openapiPack, upgradeOpenApi } from "@apiward/format-openapi";
import { normalizeTemplate } from "../../format-openapi/src/diff/catalog.ts";
import { packs } from "../src/runner.ts";
import { MB, quick } from "./slow-input.ts";

describe("text made to be slow: descriptions and configs", () => {
  it("is recognised (or not) at once by every format", () => {
    for (const text of ['""'.repeat(MB / 2), '"""'.repeat(MB / 3), "#\n".repeat(MB / 2), " ".repeat(MB), "{".repeat(MB)])
      for (const pack of packs) quick(`${pack.id} ${JSON.stringify(text.slice(0, 6))}…`, () => pack.detect(`mem:///${"?".repeat(MB)}`, text));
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

  it("one waiver with a very long unknown field, in thousands of places", async () => {
    const text = `openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: {}\nx-one: &a { rule: a/b, reason: x, ? ${"n".repeat(100_000)} : 1 }\nx-apiward-waive: [${Array.from({ length: 9000 }, () => "*a").join(", ")}]\n`;
    const { apis } = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": text }), packs });
    const problems = apis[0]?.waiverProblems ?? [];
    assert.equal(problems.length, 21);
    assert.equal(problems.at(-1)?.message, "and 8980 more like these");
    assert.ok(JSON.stringify(problems).length < 10_000);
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

  it("conditions inside each other, with a pattern that can't be read", () => {
    let schema: object = { required: ["b"] };
    for (let i = 0; i < 200; i++) schema = { if: { properties: { a: { pattern: "(" } } }, then: schema, else: false };
    const compiled = compileSchema(schema, { dialect: "2020-12", baseUri: "mem:///s", skipBadPatterns: true });
    assert.equal(quick("invalid", () => compiled.validate(fromValue({ a: "x" }))).length > 0, true);
    assert.equal(quick("valid", () => compiled.validate(fromValue({ a: "x", b: 1 }))).length, 0);
  });

  it("GraphQL: a description with very many empty lines", () => {
    const { doc } = quick("parse", () => graphqlPack.parse(`"""${"\n".repeat(MB)}"""\ntype Query { a: Int }`, "mem:///a.graphql"));
    assert.notEqual(doc, undefined);
  });
});
