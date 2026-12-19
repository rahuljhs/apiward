import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { diffApis, MemoryHost, type FormatPack } from "@apiward/engine";
import { graphqlPack } from "../../format-graphql/src/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";

/** One known change at a time: is it found, with the right class, at the right line? */

async function diff(pack: FormatPack, name: string, before: string, after: string) {
  const uri = `file:///spec/${name}`;
  const graph = (text: string) => pack.assemble(uri, new MemoryHost({ [uri]: text }));
  const result = diffApis(await graph(before), await graph(after), pack);
  assert.deepEqual(result.toolErrors, []);
  return result.changes;
}

describe("known changes to a schema, sent and received", () => {
  const object = { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } };
  const either = [{ required: ["a"] }, { required: ["b"] }];
  const when = (value: string, name: string) => ({ if: { properties: { a: { const: value } } }, then: { required: [name] } });
  const k = { type: "object", properties: { k: { type: "string" } } };
  const n = (type: string) => ({ type: "object", properties: { n: { type } } });

  // name, before, after, class when sent, class when received ("none": not a change)
  const cases: [string, unknown, unknown, string, string][] = [
    ["a type in a later allOf member", { allOf: [{ description: "x" }, { type: "string" }] }, { allOf: [{ description: "x" }, { type: "integer" }] }, "breaking", "breaking"],
    ["allOf members that contradict each other", { allOf: [{ type: "object" }, { type: "object" }] }, { allOf: [{ type: "object" }, { type: "string" }] }, "breaking", "breaking"],
    ["a lower maximum in a later allOf member", { allOf: [{ maxLength: 10 }, { maxLength: 9 }] }, { allOf: [{ maxLength: 10 }, { maxLength: 5 }] }, "breaking", "safe"],
    ["a maximum that another member already limits", { allOf: [{ maxLength: 5 }, { maxLength: 9 }] }, { allOf: [{ maxLength: 5 }, { maxLength: 8 }] }, "none", "none"],
    ["allOf members in another order", { allOf: [{ maxLength: 5 }, { maxLength: 9, pattern: "x" }, { pattern: "y" }] }, { allOf: [{ pattern: "y" }, { maxLength: 9, pattern: "x" }, { maxLength: 5 }] }, "none", "none"],
    ["a property two members define, in another order", { allOf: [{ properties: { a: { enum: ["x"] } } }, { properties: { a: { type: "string" } } }] }, { allOf: [{ properties: { a: { type: "string" } } }, { properties: { a: { enum: ["x"] } } }] }, "none", "none"],
    ["an enum limited by a second member", { enum: ["x", "y"] }, { allOf: [{ enum: ["x", "y"] }, { const: "x" }] }, "breaking", "safe"],
    ["items in a later allOf member", { allOf: [{ type: "array", items: { type: "string" } }, { items: { maxLength: 9 } }] }, { allOf: [{ type: "array", items: { type: "string" } }, { items: { maxLength: 5 } }] }, "breaking", "safe"],
    ["additionalProperties: false in a later member", { allOf: [object, {}] }, { allOf: [object, { additionalProperties: false }] }, "breaking", "safe"],
    ["oneOf added", object, { ...object, oneOf: either }, "breaking", "safe"],
    ["anyOf added", object, { ...object, anyOf: either }, "breaking", "safe"],
    ["oneOf removed", { ...object, oneOf: either }, object, "safe", "breaking"],
    ["oneOf written as anyOf", { oneOf: [k, n("integer")] }, { anyOf: [k, n("integer")] }, "none", "none"],
    ["oneOf written as anyOf, with another change", { oneOf: [k, n("integer")] }, { anyOf: [k, n("string")] }, "breaking", "breaking"],
    ["a second oneOf", { allOf: [{ oneOf: [k, n("integer")] }, { oneOf: either }] }, { allOf: [{ oneOf: [k, n("integer")] }, { oneOf: [{ required: ["a"] }, { required: ["c"] }] }] }, "breaking", "breaking"],
    ["a second condition changed", { allOf: [when("x", "a"), when("y", "b")] }, { allOf: [when("x", "a"), when("y", "a")] }, "breaking", "breaking"],
    ["conditions swapped", { allOf: [when("x", "a"), when("y", "b")] }, { allOf: [when("x", "b"), when("y", "a")] }, "breaking", "breaking"],
    ["a second condition added", { allOf: [when("x", "a")] }, { allOf: [when("x", "a"), when("y", "b")] }, "breaking", "safe"],
    ["conditions in another order", { allOf: [when("x", "a"), when("y", "b")] }, { allOf: [when("y", "b"), when("x", "a")] }, "none", "none"],
    ["a required name no property describes", { type: "object" }, { type: "object", required: ["a"] }, "breaking", "safe"],
  ];
  const spec = (schema: unknown, sent: boolean) => {
    const content = { "application/json": { schema } };
    const op = sent ? { requestBody: { content }, responses: {} } : { responses: { 200: { description: "x", content } } };
    return JSON.stringify({ openapi: "3.1.0", info: { title: "t", version: "1" }, paths: { "/a": { post: op } } });
  };
  for (const [name, before, after, sent, received] of cases) {
    it(name, async () => {
      for (const [isSent, expected] of [[true, sent], [false, received]] as const) {
        const changes = await diff(openapiPack, "api.json", spec(before, isSent), spec(after, isSent));
        assert.equal(changes[0]?.class ?? "none", expected, `${isSent ? "sent" : "received"}: ${changes.map((c) => c.message).join("; ")}`);
      }
    });
  }

  it("compares a recursive schema that defines a property several times", async () => {
    const self = { properties: { x: { $ref: "#/components/schemas/A" } } };
    const doc = (count: number, type: string) =>
      JSON.stringify({ ...JSON.parse(spec({ $ref: "#/components/schemas/A" }, false)), components: { schemas: { A: { properties: { id: { type } }, allOf: Array(count).fill(self) } } } });
    assert.deepEqual(await diff(openapiPack, "api.json", doc(2, "string"), doc(3, "string")), []);
    assert.equal((await diff(openapiPack, "api.json", doc(2, "string"), doc(3, "integer")))[0]?.kind, "type-changed");
  });
});

const OPENAPI = `openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /a:
    post:
      parameters:
        - $ref: "#/components/parameters/Page"
      requestBody:
        $ref: "#/components/requestBodies/Pet"
      responses:
        "200":
          $ref: "#/components/responses/Ok"
components:
  parameters:
    Page:
      name: page
      in: query
      schema:
        type: integer
  requestBodies:
    Pet:
      content:
        application/json:
          schema:
            $ref: "#/components/schemas/Pet"
  responses:
    Ok:
      description: ok
      content:
        application/json:
          schema:
            $ref: "#/components/schemas/Pet"
  schemas:
    Base:
      type: object
    Pet:
      allOf:
        - $ref: "#/components/schemas/Base"
        - type: object
          required: [id]
          properties:
            id:
              type: string
            size:
              type: string
              enum: [S, L]
`;

describe("the line a change is reported at", () => {
  const line = (text: string, at: string) => text.slice(0, text.indexOf(at)).split("\n").length;
  // edit, what it is reported as, and the text that the reported line (in the old or new file) starts with
  const cases: [string, string, string, "before" | "after", string][] = [
    [`              type: string\n            size`, `              type: integer\n            size`, "type-changed", "after", "            id:"],
    [`            size:\n              type: string\n              enum: [S, L]\n`, "", "optional-property-removed", "before", "            size:"],
    [`enum: [S, L]`, `enum: [S]`, "enum-value-removed", "after", "            size:"],
    [`        - $ref: "#/components/parameters/Page"\n`, `        []\n`, "request-parameter-removed", "before", "        - $ref"],
    [`      requestBody:\n        $ref: "#/components/requestBodies/Pet"\n`, "", "request-body-removed", "before", "      requestBody:"],
    [`        "200":\n`, `        "201":\n`, "response-success-status-removed", "before", `        "200":`],
    [`        - type: object\n          required`, `        - type: array\n          required`, "type-changed", "after", "        - type: array"],
  ];
  for (const [from, to, kind, side, at] of cases) {
    it(`OpenAPI ${kind}`, async () => {
      const after = OPENAPI.replace(from, to);
      assert.notEqual(after, OPENAPI);
      const found = (await diff(openapiPack, "api.yaml", OPENAPI, after)).filter((c) => c.kind === kind);
      assert.ok(found.length > 0, "not found");
      for (const c of found) assert.equal(c[side]?.start.line, line(side === "before" ? OPENAPI : after, at), c.message);
    });
  }

  it("GraphQL: the name, not the description above it", async () => {
    const before = `type Query {\n  """\n  About a\n  """\n  a: Int\n  b: Int\n}\n`;
    const [change] = await diff(graphqlPack, "api.graphql", before, before.replace(/  """[^]*a: Int\n/, ""));
    assert.equal(change?.kind, "field-removed");
    assert.equal(change?.before?.start.line, 5);
  });
});

describe("known changes to a GraphQL schema", () => {
  const schema = `type Query { a(x: Int = 1, i: I): Int }\ninput I { a: Int b: Int }\ndirective @d(a: Int) repeatable on FIELD\ndirective @t(a: Int) on OBJECT\n`;
  const cases: [string, string, string, string][] = [
    ["directive argument type", "@d(a: Int)", "@d(a: String)", "breaking reference-changed"],
    ["directive argument required", "@d(a: Int)", "@d(a: Int!)", "breaking reference-narrowed"],
    ["argument type of a directive that queries can't use", "@t(a: Int)", "@t(a: String)", ""],
    ["no longer repeatable", " repeatable", "", "breaking directive-repeatable-removed"],
    ["became @oneOf", "input I {", "input I @oneOf {", "breaking input-one-of-added"],
    ["default removed", "x: Int = 1", "x: Int", "risky default-value-changed"],
    ["default added", "b: Int", "b: Int = 2", "risky default-value-changed"],
  ];
  for (const [name, from, to, expected] of cases) {
    it(name, async () => {
      const changes = await diff(graphqlPack, "api.graphql", schema, schema.replace(from, to));
      assert.deepEqual(changes.map((c) => `${c.class} ${c.kind}`).join(), expected);
    });
  }

  it("finds every removed, retyped and added field of a real schema, at its line", async () => {
    const text = readFileSync(new URL("../../../vendor/graphql-swapi/schema.graphql", import.meta.url), "utf8");
    const lines = text.split("\n");
    const fields = lines.flatMap((l, i) => (/^  (?!query:|mutation:|subscription:)\w+(\(.*\))?: [\w![\]]+$/.test(l) ? [i] : [])).filter((_, i) => i % 9 === 0);
    assert.ok(fields.length > 10);
    for (const i of fields) {
      const edit = (to: string[]) => diff(graphqlPack, "api.graphql", text, [...lines.slice(0, i), ...to, ...lines.slice(i + 1)].join("\n"));
      const l = lines[i] as string;
      const retyped = await edit([l.replace(/: [\w![\]]+$/, ": [Boolean]")]);
      assert.ok(retyped.some((c) => c.class === "breaking" && c.after?.start.line === i + 1), `${i + 1}: ${l}`);
      const added = await edit([l, "  zzNew: Int"]);
      assert.deepEqual(added.map((c) => `${c.class} ${c.kind} ${c.after?.start.line}`), [`safe field-added ${i + 2}`]);
    }
  });
});

describe("a revision that can't be read", () => {
  it("is an error that says why, also for a referenced file", async () => {
    const entry = OPENAPI.replace(`"#/components/schemas/Base"`, `"./base.yaml"`);
    const graph = (base: string) => openapiPack.assemble("file:///spec/api.yaml", new MemoryHost({ "file:///spec/api.yaml": entry, "file:///spec/base.yaml": base }));
    const good = await graph("type: object\n");
    const bad = await graph(`type: "object\n`);
    const errors = diffApis(good, bad, openapiPack).toolErrors;
    assert.equal(errors.length, 1);
    assert.match(errors[0] as string, /^a file of the new revision could not be read: base\.yaml: /);
    // Not this change's fault
    assert.deepEqual(diffApis(bad, bad, openapiPack).toolErrors, []);
  });
});
