import { graphqlPack } from "@apiward/format-graphql";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { packs } from "../src/runner.ts";
import { MB } from "./slow-input.ts";

describe("text made to be slow: apiward:agents and the size as tools", () => {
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
});
