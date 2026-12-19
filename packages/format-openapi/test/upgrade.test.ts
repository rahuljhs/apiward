import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost } from "@apiward/engine";
import { openapiPack, upgradeOpenApi, upgradesFrom } from "@apiward/format-openapi";

const head = (version: string) => `openapi: ${version}\ninfo:\n  title: T\n  version: "1"\npaths: {}\n`;
const URI = "file:///p/openapi.yaml";

async function upgrade(files: Record<string, string>, to = "3.1") {
  const uris = Object.fromEntries(Object.entries(files).map(([name, text]) => [`file:///p/${name}`, text]));
  const result = await upgradeOpenApi(URI, new MemoryHost(uris), to);
  const changes = diffApis(result.before, result.after, openapiPack);
  assert.deepEqual([changes.toolErrors, changes.changes.map((c) => c.message)], [[], []]);
  assert.ok(result.files.every((f) => f.kept));
  const again = await upgradeOpenApi(URI, new MemoryHost({ ...uris, ...Object.fromEntries(result.files.map((f) => [f.uri, f.after])) }), to);
  assert.deepEqual(again.files, []);
  return { text: (name: string) => result.files.find((f) => f.uri === `file:///p/${name}`)?.after, remarks: result.remarks.map((r) => [r.text.slice(0, 34), r.places.map((p) => p.line)]) };
}

/** A schema before and after. It is used in a response, so that a difference would be found. */
async function schema(before: string, after: string, remarks: unknown[] = [], to = "3.1", from = "3.0.3"): Promise<void> {
  const of = (version: string, lines: string) =>
    `${head(version).replace("paths: {}\n", "")}paths:\n  /a:\n    get:\n      responses:\n        "200":\n          description: ok\n          content:\n            application/json:\n              schema:\n                $ref: "#/components/schemas/A"\ncomponents:\n  schemas:\n    P:\n      type: object\n    A:\n${lines.replace(/^(?=.)/gm, "      ")}`;
  const r = await upgrade({ "openapi.yaml": of(from, before) }, to);
  assert.equal(r.text("openapi.yaml"), of(`${to}.0`, after));
  assert.deepEqual(r.remarks, remarks);
}

const IGNORED = "`nullable` has no effect here in Op";
const line = (text: string, ...lines: number[]) => [text.slice(0, 34), lines];

describe("upgrade from 3.0 to 3.1", () => {
  it("writes null as a type", async () => {
    await schema("type: string\nnullable: true\n# why\ndescription: d # e\n", 'type: [string, "null"]\n# why\ndescription: d # e\n');
    await schema("nullable: false\ntype: string\n", "type: string\n");
    await schema("type: object\nproperties:\n  a: { type: string, nullable: true, example: x }\n", 'type: object\nproperties:\n  a: { type: [string, "null"], examples: [x] }\n');
  });

  it("adds null to an enum", async () => {
    await schema("type: string\nnullable: true\nenum: [a, b]\n", 'type: [string, "null"]\nenum: [a, b, null]\n', [line("`nullable` was true, but null wasn't in", 21)]);
    await schema("type: string\nnullable: true\nenum:\n- a # first\n- null\n", 'type: [string, "null"]\nenum:\n- a # first\n- null\n');
  });

  it("adds null around a reference, or to the variants", async () => {
    const at = (n: number) => [line(IGNORED, n)];
    const A = 19;
    await schema("nullable: true\nallOf:\n  - $ref: '#/components/schemas/P' # p\ntitle: t\n", "anyOf:\n  - $ref: '#/components/schemas/P' # p\n  - type: \"null\"\ntitle: t\n", at(A));
    await schema("$ref: '#/components/schemas/P'\nnullable: true\n", "anyOf:\n  - $ref: '#/components/schemas/P'\n  - type: \"null\"\n", at(A));
    await schema("allOf:\n  - nullable: true\n  - $ref: '#/components/schemas/P'\n", "anyOf:\n  - $ref: '#/components/schemas/P'\n  - type: \"null\"\n", at(A));
    await schema("nullable: true\noneOf:\n  - type: string\n  - $ref: '#/components/schemas/P'\n", "oneOf:\n  - type: string\n  - $ref: '#/components/schemas/P'\n  - type: \"null\"\n", at(A));
    await schema("nullable: true\noneOf:\n  - type: string\n    nullable: true\n  - type: integer\n", 'oneOf:\n  - type: [string, "null"]\n  - type: integer\n', at(A));
    await schema(
      "type: object\nnullable: true\nallOf:\n  - $ref: '#/components/schemas/P'\nproperties:\n  a:\n    type: string # s\n",
      "anyOf:\n  - type: object\n    allOf:\n      - $ref: '#/components/schemas/P'\n    properties:\n      a:\n        type: string # s\n  - type: \"null\"\n",
    );
  });

  it("writes exclusive limits as numbers", async () => {
    await schema("type: integer\nminimum: 0 # zero\nexclusiveMinimum: true\nmaximum: 9\nexclusiveMaximum: false\n", "type: integer\nexclusiveMinimum: 0 # zero\nmaximum: 9\n");
    await schema("type: integer\nexclusiveMaximum: true\n", "type: integer\n");
  });

  it("writes an example as a list, also one that looks like a schema", async () => {
    await schema("type: object\nexample:\n  nullable: true # kept\n  type: x\n", "type: object\nexamples:\n  - nullable: true # kept\n    type: x\n");
    // A property can have any name
    await schema("type: object\nproperties:\n  nullable: { type: boolean }\n  example: { type: string }\n", "type: object\nproperties:\n  nullable: { type: boolean }\n  example: { type: string }\n");
  });

  it("says where something beside a $ref starts to count", async () => {
    const beside = line("OpenAPI 3.0 ignores what is beside a $ref", 19);
    await schema("$ref: '#/components/schemas/P'\nminProperties: 1\n", "$ref: '#/components/schemas/P'\nminProperties: 1\n", [beside]);
    await schema("$ref: '#/components/schemas/P'\ntype: object\ndescription: d\n", "$ref: '#/components/schemas/P'\ntype: object\ndescription: d\n");
  });

  it("upgrades every file, and references into what moved", async () => {
    const r = await upgrade({
      "openapi.yaml": `${head("3.0.0")}components:\n  schemas:\n    A:\n      $ref: "s.yaml#/defs/B/allOf/0/properties/x"\n    C: { $ref: "s.yaml#/defs/B" }\n`,
      "s.yaml": "defs:\n  # B\n  B:\n    nullable: true\n    allOf:\n      - properties:\n          x:\n            type: string\n            nullable: true\n      - type: object\n  # Not used by the API, so nobody knows what it is\n  Z:\n    nullable: true\n",
    });
    assert.match(r.text("openapi.yaml") ?? "", /"s\.yaml#\/defs\/B\/anyOf\/0\/allOf\/0\/properties\/x"/);
    assert.equal(r.text("s.yaml"), 'defs:\n  # B\n  B:\n    anyOf:\n      - allOf:\n          - properties:\n              x:\n                type: [string, "null"]\n          - type: object\n      - type: "null"\n  # Not used by the API, so nobody knows what it is\n  Z:\n    nullable: true\n');
  });

  it("keeps JSON as JSON", async () => {
    const uri = "file:///p/a.json";
    const doc = (version: string, a: string) => `{\n  "openapi": "${version}",\n  "info": { "title": "T", "version": "1" },\n  "paths": {},\n  "components": {\n    "schemas": {\n      "A": ${a}\n    }\n  }\n}\n`;
    const r = await upgradeOpenApi(uri, new MemoryHost({ [uri]: doc("3.0.0", '{ "type": "string", "nullable": true, "example": "x" }') }), "3.1");
    assert.equal(r.files[0]?.after, doc("3.1.0", '{ "type": ["string", "null"], "examples": ["x"] }'));
  });
});

describe("upgrade to 3.2", () => {
  it("goes there from 3.0 in one go", async () => {
    await schema("type: string\nnullable: true\n", 'type: [string, "null"]\n', [], "3.2");
  });

  it("changes the version and the dialect", async () => {
    const r = await upgrade({ "openapi.yaml": `${head("'3.1.1' # v")}jsonSchemaDialect: https://spec.openapis.org/oas/3.1/dialect/base\n` }, "3.2");
    assert.equal(r.text("openapi.yaml"), `${head("'3.2.0' # v")}jsonSchemaDialect: https://spec.openapis.org/oas/3.2/dialect/2025-09-17\n`);
  });

  it("knows which versions come next", () => {
    assert.deepEqual([upgradesFrom("3.0.3"), upgradesFrom("3.1.0"), upgradesFrom("3.2.0")], [["3.1", "3.2"], ["3.2"], []]);
  });
});
