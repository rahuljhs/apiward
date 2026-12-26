/** `--trace`: which operations lead to a finding or a change, and through which references. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { check, decodePointer, diffApis, MemoryHost, MOST_HOPS, MOST_USES, parseYaml, Tracer, type DiffOptions, type Rule, type Trace, type TraceHop } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";

type Json = any;
type Files = Readonly<Record<string, string | Json>>;
const DIR = "file:///spec/";

const hostOf = (files: Files) => new MemoryHost(Object.fromEntries(Object.entries(files).map(([name, text]) => [DIR + name, typeof text === "string" ? text : JSON.stringify(text)])));
const assemble = (files: Files) => openapiPack.assemble(`${DIR}api.${"api.yaml" in files ? "yaml" : "json"}`, hostOf(files));

/** The trace of a place, such as `pets.yaml#/Pet`. */
async function traceOf(files: Files, place: string, flow?: "input" | "output"): Promise<Trace | undefined> {
  const graph = await assemble(files);
  const [file, pointer] = place.split("#") as [string, string];
  const doc = graph.documents.get(DIR + file);
  assert.ok(doc, file);
  return Tracer.for(graph, openapiPack, openapiPack.version(graph) as string, (d) => d.uri.slice(DIR.length))?.trace({ doc, pointer: decodePointer(pointer) as string[], flow });
}
const at = (h: { uri: string; pointer: string }) => `${h.uri}#${h.pointer}`;
const hop = (h: TraceHop) => `${at(h)} → ${at(h.to)}`;
const brief = (trace: Trace | undefined) => trace?.uses.map((u) => [u.name, ...u.hops.map(hop)]);

const ok = (schema: Json) => ({ responses: { 200: { description: "OK", content: { "application/json": { schema } } } } });
const api = (paths: Json, more: Json = {}) => ({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, ...more });
const IN_ANSWER = "/responses/200/content/application~1json/schema";
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe("how a definition is reached", () => {
  it("through a response, a component and other files, in order", async () => {
    const files = {
      "api.yaml": `openapi: 3.1.0
info: { title: Pets, version: "1" }
paths:
  /pets:
    get:
      responses:
        "200": { $ref: "#/components/responses/Pets" }
components:
  responses:
    Pets:
      description: OK
      content: { application/json: { schema: { type: array, items: { $ref: "schemas/pet.yaml" } } } }
`,
      "schemas/pet.yaml": "type: object\nproperties:\n  owner: { $ref: \"../shared/people.yaml#/Owner\" }\n",
      "shared/people.yaml": "Owner: { type: object, properties: { name: { type: string } } }\n",
    };
    assert.deepEqual(await traceOf(files, "shared/people.yaml#/Owner/properties/name"), {
      uses: [
        {
          name: "GET /pets",
          uri: "api.yaml",
          pointer: "/paths/~1pets/get",
          hops: [
            { uri: "api.yaml", pointer: "/paths/~1pets/get/responses/200/$ref", to: { uri: "api.yaml", pointer: "/components/responses/Pets" } },
            { uri: "api.yaml", pointer: "/components/responses/Pets/content/application~1json/schema/items/$ref", to: { uri: "schemas/pet.yaml", pointer: "" } },
            { uri: "schemas/pet.yaml", pointer: "/properties/owner/$ref", to: { uri: "shared/people.yaml", pointer: "/Owner" } },
          ],
        },
      ],
    });
  });

  it("without references in the operation itself, and not at all where no operation leads", async () => {
    const files = { "api.json": api({ "/a": { get: ok({ type: "string" }) } }, { components: { schemas: { Unused: { properties: { a: ref("Too") } }, Too: {} } }, tags: [{ name: "a" }] }) };
    assert.deepEqual(await traceOf(files, `api.json#/paths/~1a/get${IN_ANSWER}`), { uses: [{ name: "GET /a", uri: "api.json", pointer: "/paths/~1a/get", hops: [] }] });
    for (const place of ["/components/schemas/Unused", "/components/schemas/Too", "/tags/0", "/info", ""]) assert.equal(await traceOf(files, `api.json#${place}`), undefined, place);
  });

  it("relative to an $id, and by $anchor and $dynamicRef", async () => {
    const files = {
      "api.json": api(
        { "/a": { get: ok(ref("Order")) } },
        {
          components: {
            schemas: {
              Order: {
                $id: "https://example.com/schemas/order.json",
                properties: { item: { $ref: "item.json" }, local: { $ref: "#/$defs/Line" }, named: { $ref: "#total" }, dynamic: { $dynamicRef: "#node" } },
                $defs: { Line: { type: "string" }, T: { $anchor: "total" }, N: { $dynamicAnchor: "node" } },
              },
              Item: { $id: "https://example.com/schemas/item.json", type: "object" },
              Line: { type: "integer" },
            },
          },
        },
      ),
    };
    const order = `api.json#/paths/~1a/get${IN_ANSWER}/$ref → api.json#/components/schemas/Order`;
    const inside = "api.json#/components/schemas/Order/properties";
    assert.deepEqual(brief(await traceOf(files, "api.json#/components/schemas/Item/type")), [["GET /a", order, `${inside}/item/$ref → api.json#/components/schemas/Item`]]);
    // `#/$defs/Line` starts at the $id, and what is inside a definition is reached with it
    for (const name of ["Line", "T", "N"]) assert.deepEqual(brief(await traceOf(files, `api.json#/components/schemas/Order/$defs/${name}`)), [["GET /a", order]], name);
    const other = { "api.json": api({ "/a": { get: ok({ $id: "https://example.com/a.json", properties: { p: { $ref: "b.json#x" }, q: { $dynamicRef: "b.json#y" } } }) } }, { components: { schemas: { B: { $id: "https://example.com/b.json", $defs: { X: { $anchor: "x" }, Y: { $dynamicAnchor: "y" } } } } } }) };
    const start = `api.json#/paths/~1a/get${IN_ANSWER}/properties`;
    assert.deepEqual(brief(await traceOf(other, "api.json#/components/schemas/B/$defs/X")), [["GET /a", `${start}/p/$ref → api.json#/components/schemas/B/$defs/X`]]);
    assert.deepEqual(brief(await traceOf(other, "api.json#/components/schemas/B/$defs/Y")), [["GET /a", `${start}/q/$dynamicRef → api.json#/components/schemas/B/$defs/Y`]]);
    assert.equal(await traceOf(other, "api.json#/components/schemas/B"), undefined);
  });

  it("ends at a recursive schema, and says which reference leads back to it", async () => {
    const files = {
      "api.json": api(
        { "/tree": { get: ok(ref("Node")) } },
        { components: { schemas: { Node: { properties: { value: ref("Value"), children: { type: "array", items: ref("Node") }, a: ref("A") } }, Value: {}, A: { properties: { b: ref("B") } }, B: { properties: { a: ref("A") } } } } },
      ),
    };
    const node = `api.json#/paths/~1tree/get${IN_ANSWER}/$ref → api.json#/components/schemas/Node`;
    const [self, value, a, b] = await Promise.all(["Node", "Value", "A", "B"].map((name) => traceOf(files, `api.json#/components/schemas/${name}`)));
    assert.deepEqual(brief(self), [["GET /tree", node]]);
    assert.equal(hop(self?.cycle as TraceHop), "api.json#/components/schemas/Node/properties/children/items/$ref → api.json#/components/schemas/Node");
    assert.equal(value?.cycle, undefined);
    assert.equal(hop(a?.cycle as TraceHop), "api.json#/components/schemas/B/properties/a/$ref → api.json#/components/schemas/A");
    assert.equal(hop(b?.cycle as TraceHop), "api.json#/components/schemas/A/properties/b/$ref → api.json#/components/schemas/B");
    // A part that something refers to is in the circle of what is around it
    const part = { "api.json": api({ "/a": { get: ok(ref("P/properties/x")) } }, { components: { schemas: { P: { properties: { x: { properties: { p: ref("P") } } } } } } }) };
    assert.equal(hop((await traceOf(part, "api.json#/components/schemas/P/properties/x"))?.cycle as TraceHop), "api.json#/components/schemas/P/properties/x/properties/p/$ref → api.json#/components/schemas/P");
  });

  it("references that only lead to each other", async () => {
    const files = { "api.json": api({ "/a": { get: ok(ref("A")) } }, { components: { schemas: { A: ref("B"), B: ref("A") } } }) };
    const trace = await traceOf(files, "api.json#/components/schemas/B/$ref");
    assert.equal(trace?.uses[0]?.hops.length, 2);
    assert.equal(hop(trace?.cycle as TraceHop), "api.json#/components/schemas/A/$ref → api.json#/components/schemas/B");
  });

  it("lists the closest operations, and counts the others", async () => {
    const paths = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/p${i}`, { get: ok(i === 39 ? ref("S") : ref("T")) }]));
    const files = { "api.json": api(paths, { components: { schemas: { T: { properties: { s: ref("S"), again: ref("S") } }, S: {} } } }) };
    const trace = await traceOf(files, "api.json#/components/schemas/S");
    assert.deepEqual(trace?.uses.map((u) => [u.name, u.hops.length]), [["GET /p39", 1], ["GET /p0", 2], ["GET /p1", 2]]);
    assert.deepEqual([trace?.uses.length, trace?.more, trace?.atLeast], [MOST_USES, 37, undefined]);
  });

  it("path items in other files, and what their operations share", async () => {
    const files = {
      "api.json": api({ "/a": { $ref: "paths/a.json#/item" }, "/b": { $ref: "#/paths/~1a" } }, { components: { parameters: { Page: { name: "page", in: "query", schema: ref("Page") } }, schemas: { Page: {} } } }),
      "paths/a.json": { item: { summary: "A", parameters: [{ $ref: "../api.json#/components/parameters/Page" }], get: ok({ $ref: "../schemas/x.json" }), post: { requestBody: { content: { "application/json": { schema: { $ref: "../schemas/x.json" } } } }, responses: {} } } },
      "schemas/x.json": { type: "object" },
    };
    const item = "api.json#/paths/~1a/$ref → paths/a.json#/item";
    const other = "api.json#/paths/~1b/$ref → api.json#/paths/~1a";
    const get = `paths/a.json#/item/get${IN_ANSWER}/$ref → schemas/x.json#`;
    const post = "paths/a.json#/item/post/requestBody/content/application~1json/schema/$ref → schemas/x.json#";
    const trace = await traceOf(files, "schemas/x.json#/type");
    assert.deepEqual(brief(trace), [["GET /a", item, get], ["POST /a", item, post], ["GET /b", other, item, get]]);
    assert.deepEqual([trace?.uses[0]?.uri, trace?.uses[0]?.pointer, trace?.more], ["api.json", "/paths/~1a", 1]);
    assert.deepEqual(brief(await traceOf(files, "schemas/x.json#/type", "input")), [["POST /a", item, post], ["POST /b", other, item, post]]);
    // The path item itself belongs to the paths, and its parameters to each operation
    assert.deepEqual(brief(await traceOf(files, "paths/a.json#/item/summary")), [["/a", item], ["/b", other, item]]);
    const page = ["paths/a.json#/item/parameters/0/$ref → api.json#/components/parameters/Page", "api.json#/components/parameters/Page/schema/$ref → api.json#/components/schemas/Page"];
    assert.deepEqual(brief(await traceOf(files, "api.json#/components/schemas/Page"))?.slice(0, 2), [["GET /a", item, ...page], ["POST /a", item, ...page]]);
  });

  it("webhooks, callbacks, and an operation beside the reference of its path", async () => {
    const files = {
      "api.json": api(
        { "/a": { $ref: "#/components/pathItems/I", post: { responses: {}, callbacks: { paid: { "{$request.body#/url}": { $ref: "#/components/pathItems/I" } } } } } },
        { webhooks: { created: { post: { requestBody: { content: { "application/json": { schema: ref("E") } } } } } }, components: { pathItems: { I: { put: ok(ref("E")) } }, schemas: { E: {} } } },
      ),
    };
    assert.deepEqual((await traceOf(files, "api.json#/components/schemas/E"))?.uses.map((u) => [u.name, u.hops.length]), [["POST created", 1], ["POST /a", 2], ["PUT /a", 2]]);
    assert.deepEqual((await traceOf(files, "api.json#/components/schemas/E", "input"))?.uses.map((u) => u.name), ["POST /a"]);
  });

  it("discriminator mappings, by name and by reference", async () => {
    const files = { "api.json": api({ "/a": { get: ok(ref("Pet")) } }, { components: { schemas: { Pet: { discriminator: { propertyName: "t", mapping: { cat: "Cat", dog: "#/components/schemas/Dog", none: "Missing" } } }, Cat: {}, Dog: {} } } }) };
    for (const [key, name] of [["cat", "Cat"], ["dog", "Dog"]]) {
      assert.equal(brief(await traceOf(files, `api.json#/components/schemas/${name}`))?.[0]?.[2], `api.json#/components/schemas/Pet/discriminator/mapping/${key} → api.json#/components/schemas/${name}`);
    }
  });

  it("what is beside a $ref counts from 3.1, and what is data never does", async () => {
    const beside = { ...ref("A"), properties: { b: ref("B") }, example: ref("C"), "x-more": ref("C") };
    const files = (openapi: string) => ({ "api.json": { ...api({ "/a": { get: ok(beside) } }, { components: { schemas: { A: {}, B: {}, C: {} } } }), openapi } });
    for (const [version, found] of [["3.0.3", false], ["3.1.0", true]] as const) {
      assert.equal((await traceOf(files(version), "api.json#/components/schemas/B")) !== undefined, found, version);
      assert.equal(await traceOf(files(version), "api.json#/components/schemas/C"), undefined, version);
      assert.equal((await traceOf(files(version), "api.json#/components/schemas/A"))?.uses.length, 1, version);
    }
  });

  it("YAML aliases: every operation that has the text", async () => {
    const yaml = `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /a: { get: { responses: { "200": &ok { description: OK, content: { application/json: { schema: { $ref: "#/components/schemas/S" } } } } } } }
  /b: { get: { responses: { "200": *ok } } }
components: { schemas: { S: {} } }
`;
    const step = `api.yaml#/paths/~1a/get${IN_ANSWER}/$ref → api.yaml#/components/schemas/S`;
    assert.deepEqual(brief(await traceOf({ "api.yaml": yaml }, "api.yaml#/components/schemas/S")), [["GET /a", step], ["GET /b", step]]);
  });

  it("Swagger 2.0", async () => {
    const files = { "api.json": { swagger: "2.0", info: { title: "A", version: "1" }, paths: { "/a": { get: { parameters: [{ $ref: "#/parameters/P" }], responses: { 200: { $ref: "#/responses/R" } } } } }, parameters: { P: { name: "p", in: "body", schema: { $ref: "#/definitions/D" } } }, responses: { R: { description: "OK", schema: { $ref: "#/definitions/D" } } }, definitions: { D: {} } } };
    for (const [flow, via] of [["input", "parameters/P"], ["output", "responses/R"]] as const) assert.match(String(brief(await traceOf(files, "api.json#/definitions/D", flow))), new RegExp(`/${via},api.json#/${via}/schema/\\$ref → api.json#/definitions/D$`));
  });

  it("operations that are too far away are only counted", async () => {
    const chain = (n: number) => ({ "api.json": api({ "/a": { get: ok(ref("S0")) } }, { components: { schemas: Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, i === n - 1 ? {} : { items: ref(`S${i + 1}`) }])) } }) });
    assert.equal((await traceOf(chain(MOST_HOPS), `api.json#/components/schemas/S${MOST_HOPS - 1}`))?.uses[0]?.hops.length, MOST_HOPS);
    assert.deepEqual(await traceOf(chain(MOST_HOPS + 1), `api.json#/components/schemas/S${MOST_HOPS}`), { uses: [], more: 1 });
  });

  it("the same as a slow search, for descriptions made at random", async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 60; round++) {
      const [ops, schemas] = [1 + random(70), 1 + random(12)];
      const list = (n: number) => Array.from({ length: n }, () => random(schemas));
      const uses = Array.from({ length: ops }, () => list(random(3)));
      // Some lead to a part of another one, which is inside it
      const links = Array.from({ length: schemas }, () => list(random(3)).map((to) => ({ to, part: random(3) === 0 })));
      const files = {
        "api.json": api(Object.fromEntries(uses.map((to, i) => [`/p${i}`, { get: ok({ anyOf: to.map((s) => ref(`S${s}`)) }) }])), {
          components: { schemas: Object.fromEntries(links.map((to, i) => [`S${i}`, { anyOf: to.map((l) => ref(`S${l.to}${l.part ? "/not" : ""}`)), not: { items: ref(`S${(i + 1) % schemas}`) } }])) },
        }),
      };
      // Definitions 0…n-1 are the schemas, and n…2n-1 their parts
      const next = (d: number): [to: number, cost: number][] => (d >= schemas ? [[(d - schemas + 1) % schemas, 1]] : [[d + schemas, 0], ...(links[d] ?? []).map((l): [number, number] => [l.to + (l.part ? schemas : 0), 1])]);
      const distances = uses.map((first) => {
        const out = new Map<number, number>();
        let open = first.map((d): [number, number] => [d, 1]);
        while (open.length > 0) {
          const [d, cost] = (open = open.sort((a, b) => b[1] - a[1])).pop() as [number, number];
          if (out.has(d)) continue;
          out.set(d, cost);
          open.push(...next(d).map(([to, c]): [number, number] => [to, cost + c]));
        }
        return out;
      });
      for (let d = 0; d < 2 * schemas; d++) {
        const place = `/components/schemas/S${d % schemas}${d >= schemas ? "/not" : ""}`;
        const trace = await traceOf(files, `api.json#${place}`);
        const all = distances.flatMap((m, i) => (m.has(d) ? [[`GET /p${i}`, m.get(d) as number] as const] : [])).sort((a, b) => a[1] - b[1]);
        assert.deepEqual(trace?.uses.map((u) => [u.name, u.hops.length]) ?? [], all.slice(0, MOST_USES), place);
        assert.equal(trace?.more ?? 0, Math.max(0, all.length - MOST_USES), place);
        for (const u of trace?.uses ?? []) {
          let inside = u.pointer;
          for (const h of u.hops) {
            assert.ok(h.pointer.startsWith(`${inside}/`), hop(h));
            inside = h.to.pointer;
          }
          assert.ok(`${place}/`.startsWith(`${inside}/`), place);
        }
      }
    }
  });
});

describe("traces of findings", () => {
  const rule: Rule = { meta: { id: "t/s", category: "design", severity: "warn", why: "", docs: "" }, create: (ctx) => ({ visit: { "concept:Type": (_, v) => ctx.report(v, { message: "m" }) } }) };
  const files = { "api.json": api({ "/a": { get: ok(ref("S")) }, "/b": { get: ok(ref("S")) } }, { components: { schemas: { S: {} } } }) };
  const run = (trace: boolean) => check([{ id: "a", entry: `${DIR}api.json` }], { host: hostOf(files), packs: [openapiPack], rules: [rule], root: DIR, trace });

  it("one finding has several operations, and is the same without them", async () => {
    const [plain, traced] = [await run(false), await run(true)];
    const [issue, ...others] = traced.issues.filter((i) => i.ruleId === "t/s");
    assert.equal(others.length, 0);
    assert.deepEqual(issue?.trace?.uses.map((u) => [u.name, u.uri]), [["GET /a", `${DIR}api.json`], ["GET /b", `${DIR}api.json`]]);
    assert.ok(plain.issues.every((i) => !("trace" in i)));
    assert.deepEqual(traced.issues.map(({ trace: _, ...i }) => i), plain.issues);
  });

  it("GraphQL has no references, so there are none", async () => {
    const host = new MemoryHost({ "mem:///a.graphql": "type Query { a: B }\ntype B { c: Missing }\n" });
    const { issues } = await check([{ id: "a", files: ["mem:///a.graphql"] }], { host, packs: [graphqlPack], recommended: true, trace: true });
    assert.ok(issues.length > 0 && issues.every((i) => i.trace === undefined));
  });
});

describe("traces of changes", () => {
  const compare = async (before: Files, after: Files, options: DiffOptions = {}) => {
    const [plain, traced] = [diffApis(await assemble(before), await assemble(after), openapiPack, { root: DIR, ...options }), diffApis(await assemble(before), await assemble(after), openapiPack, { root: DIR, trace: true, ...options })];
    assert.deepEqual({ ...traced, changes: traced.changes.map(({ trace: _, ...c }) => c) }, plain);
    return traced.changes;
  };
  const send = (schema: Json) => ({ requestBody: { content: { "application/json": { schema } } }, responses: {} });

  it("list the operations that the change is about, by what is sent or received", async () => {
    const files = (maxLength: number) => ({ "api.json": api({ "/a": { get: ok(ref("S")) }, "/b": { get: ok(ref("S")), post: { ...send(ref("T")), ...ok(ref("S")) } }, "/c": { post: send(ref("S")) } }, { components: { schemas: { S: { type: "string", maxLength }, T: { properties: { s: ref("S") } } } } }) });
    const changes = await compare(files(9), files(5));
    const [sent, received] = ["input", "output"].map((d) => changes.filter((c) => c.direction === d));
    assert.deepEqual(sent?.flatMap((c) => c.trace?.uses.map((u) => [u.name, u.uri, u.hops.length])), [["POST /c", "api.json", 1]]);
    assert.equal(sent?.[0]?.trace?.more, 1);
    assert.deepEqual(received?.flatMap((c) => c.trace?.uses.map((u) => u.name)), ["GET /a", "GET /b", "POST /b"]);
  });

  it("are of the new version, and of the old one for what is gone", async () => {
    const files = (now: boolean) => ({ "api.json": api({ "/a": { get: ok({ $ref: now ? "new.json" : "old.json" }) }, ...(now ? {} : { "/gone": { get: ok({}) } }) }), "old.json": { type: "string" }, "new.json": { type: "integer" } });
    const changes = await compare(files(false), files(true));
    assert.equal(changes.length, 2);
    for (const c of changes) assert.deepEqual(brief(c.trace), c.after === undefined ? [["GET /gone"]] : [["GET /a", `api.json#/paths/~1a/get${IN_ANSWER}/$ref → new.json#`]]);
  });

  it("are the closest ones, not the first by name", async () => {
    const far = { responses: { 200: { $ref: "#/components/responses/R" } } };
    const paths = (other: Json) => ({ "/a": { get: far }, "/b": { get: far }, "/c": { get: far }, "/y": { post: send(ref("S")) }, "/z": { get: ok(ref("S")) }, ...other });
    const files = (maxLength: number, other: Json = {}) => ({ "api.json": api(paths(other), { components: { responses: { R: ok(ref("S")).responses[200] }, schemas: { S: { type: "string", maxLength } } } }) });
    const [received] = (await compare(files(9), files(5))).filter((c) => c.direction === "output");
    assert.deepEqual(received?.trace?.uses.map((u) => [u.name, u.hops.length]), [["GET /z", 1], ["GET /a", 2], ["GET /b", 2]]);
    // Operations that are closer, but that the change isn't about
    const added = Object.fromEntries(["/n1", "/n2", "/n3"].map((p) => [p, { get: ok(ref("S")) }]));
    const [old] = (await compare(files(9), files(5, added))).filter((c) => c.direction === "output");
    assert.deepEqual(old?.trace?.uses.map((u) => u.name), ["GET /z", "GET /a", "GET /b"]);
  });

  it("follow the schema of what a text contains", async () => {
    const text = { type: "string", contentMediaType: "application/json", contentSchema: ref("S") };
    const files = (maxLength: number) => ({ "api.json": api({ "/a": { get: ok(text) } }, { components: { schemas: { S: { type: "string", maxLength } } } }) });
    const [change] = await compare(files(9), files(5));
    assert.deepEqual(brief(change?.trace), [["GET /a", `api.json#/paths/~1a/get${IN_ANSWER}/contentSchema/$ref → api.json#/components/schemas/S`]]);
  });

  it("find the operation of a callback", async () => {
    const files = (maxLength: number) => ({ "api.json": api({ "/x": { get: ok(ref("S")) }, "/a": { post: { responses: {}, callbacks: { paid: { "{$request.body#/url}": { post: send(ref("S")) } } } } } }, { components: { schemas: { S: { type: "string", maxLength } } } }) });
    const [change] = await compare(files(5), files(9), { acknowledgements: [{ kind: "*", subject: "GET /x*", reason: "x" }] });
    const callback = (await compare(files(5), files(9))).flatMap((c) => c.trace?.uses.map((u) => u.name) ?? []);
    assert.ok(change !== undefined && callback.includes("POST /a"), String(callback));
  });
});

describe("--trace", () => {
  const docs = readFileSync(new URL("../../../docs/ci.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const section = /\n## How a definition is reached\n(.*?)\n## /s.exec(docs)?.[1] ?? "";
  const run = (files: Record<string, string>, ...args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "apiward-trace-"));
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      return spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), ...args], { cwd: dir, encoding: "utf8" });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  };
  const openapi = (max: number) => ({
    [`${max}/openapi.yaml`]: `openapi: 3.1.0
info: { title: Orders, version: "1" }
paths:
  /orders:
    get:
      responses:
        "200": { $ref: "#/components/responses/Orders" }
components:
  responses:
    Orders:
      description: OK
      content: { application/json: { schema: { $ref: "schemas/order.yaml#/Order" } } }
`,
    [`${max}/schemas/order.yaml`]: `Order: { type: object, properties: { note: { type: string, maxLength: ${max} } } }\n`,
  });

  it("has the example in the documentation", () => {
    const example = parseYaml(/```json\n(.*?)```/s.exec(section)?.[1] ?? "", "mem:///x.yaml");
    assert.ok(example.doc);
    const r = run({ ...openapi(5), ...openapi(9) }, "diff", "5/openapi.yaml", "9/openapi.yaml", "--format", "json", "--trace");
    assert.equal(r.status, 2, r.stderr);
    const [change] = JSON.parse(r.stdout).apis[0].result.changes;
    const written = JSON.stringify({ trace: change.trace }).replaceAll("9/", "");
    if (process.env["SHOW"]) console.log(JSON.stringify(change, null, 2));
    assert.deepEqual(JSON.parse(/```json\n(.*?)```/s.exec(section)?.[1] ?? "{}"), JSON.parse(written));
  });

  it("works for a project, and is only for JSON", () => {
    const files: Record<string, string> = { ".apiward.yaml": "apis:\n  orders: { entry: 5/openapi.yaml }\n", ...openapi(5) };
    files["5/schemas/order.yaml"] = "Order: { type: objekt }\n";
    const r = run(files, "check", "--format", "json", "--trace");
    assert.equal(r.status, 1, r.stderr);
    const [issue] = JSON.parse(r.stdout).issues.filter((i: Json) => i.severity === "error");
    if (process.env["SHOW"]) console.log(JSON.stringify(issue, null, 2));
    assert.equal(issue.trace.uses[0].hops[1].to.uri, issue.location.uri);
    for (const args of [["check", "--trace"], ["check", "--trace", "--format", "sarif"], ["diff", "a", "b", "--trace"]]) {
      const refused = run(files, ...args);
      assert.deepEqual([refused.status, refused.stdout], [3, ""]);
      assert.match(refused.stderr, /--trace adds to the JSON report; use it with --format json/);
    }
  });
});
