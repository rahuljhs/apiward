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
    assert.deepEqual(upgradesFrom("2.0"), ["3.0", "3.1", "3.2"]);
  });
});

const swagger = (text: string) => `swagger: "2.0" # v\ninfo: { title: T, version: "1" }\n${text}`;

describe("upgrade from 2.0 to 3.0", () => {
  /** Without the first lines, which are always the same. */
  async function to30(before: string, after: string, remarks: unknown[] = [], more: Record<string, string> = {}) {
    const r = await upgrade({ "openapi.yaml": swagger(before), ...more }, "3.0");
    const head = 'openapi: "3.0.3" # v\ninfo: { title: T, version: "1" }\n';
    const text = r.text("openapi.yaml") ?? "";
    assert.equal(text.slice(0, head.length), head);
    assert.equal(text.slice(head.length), after);
    assert.deepEqual(r.remarks.map(([t]) => t), remarks.map((t) => String(t).slice(0, 34)));
    return r;
  }

  it("writes the server", async () => {
    await to30("host: a.test\nbasePath: /v1/\nschemes: [https, http]\npaths: {}\n", "servers:\n  - url: https://a.test/v1\n  - url: http://a.test/v1\npaths: {}\n");
    await to30("basePath: /v1\npaths: {}\n", "servers:\n  - url: /v1\npaths: {}\n");
    await to30("basePath: /\npaths: {}\n", "paths: {}\n");
    await to30("host: a.test\npaths: {}\n", "servers:\n  - url: //a.test\npaths: {}\n", ["The file doesn't say whether the AP"]);
  });

  it("moves the value of a parameter or header to its schema", async () => {
    await to30(
      'paths:\n  /a/{id}:\n    parameters:\n      # which\n      - name: id\n        in: path\n        required: true\n        type: integer # int\n        minimum: 1\n        x-nullable: false\n        x-note: n\n    get:\n      parameters:\n        - { name: q, in: query, type: array, items: { type: string, collectionFormat: csv } }\n        - { name: m, in: query, type: array, collectionFormat: multi, items: { type: string } }\n        - { name: p, in: query, type: array, collectionFormat: pipes, items: { type: string } }\n        - { name: h, in: header, type: array, items: { type: string } }\n      responses:\n        "204":\n          description: d\n          headers:\n            X: { type: integer, description: x }\n',
      'paths:\n  /a/{id}:\n    parameters:\n      # which\n      - name: id\n        in: path\n        required: true\n        schema:\n          type: integer # int\n          minimum: 1\n        x-note: n\n    get:\n      parameters:\n        - { name: q, in: query, explode: false, schema: { type: array, items: { type: string } } }\n        - { name: m, in: query, schema: { type: array, items: { type: string } } }\n        - { name: p, in: query, style: pipeDelimited, explode: false, schema: { type: array, items: { type: string } } }\n        - { name: h, in: header, schema: { type: array, items: { type: string } } }\n      responses:\n        "204":\n          description: d\n          headers:\n            X: { schema: { type: integer }, description: x }\n',
    );
  });

  it("moves the body, also one that is shared by a path", async () => {
    await to30(
      'consumes: [application/json]\npaths:\n  /a:\n    parameters:\n      - name: b\n        in: body\n        required: true\n        description: B # b\n        schema:\n          type: object\n    put:\n      responses: { "204": { description: d } }\n    post:\n      consumes: [application/xml, text/xml]\n      responses: { "204": { description: d } }\n',
      'paths:\n  /a:\n    put:\n      requestBody:\n        required: true\n        description: B # b\n        content:\n          application/json:\n            schema:\n              type: object\n      responses: { "204": { description: d } }\n    post:\n      requestBody:\n        required: true\n        description: B # b\n        content:\n          application/xml:\n            schema:\n              type: object\n          text/xml:\n            schema:\n              type: object\n      responses: { "204": { description: d } }\n',
    );
  });

  it("makes form fields a body", async () => {
    await to30(
      'paths:\n  /a:\n    post:\n      consumes: [application/x-www-form-urlencoded]\n      parameters:\n        - { name: t, in: query, type: string }\n        # the list\n        - name: l\n          in: formData\n          required: true\n          description: L\n          type: array\n          items: { type: string }\n        - { name: f, in: formData, type: array, collectionFormat: multi, items: { type: string } }\n      responses: { "204": { description: d } }\n',
      'paths:\n  /a:\n    post:\n      parameters:\n        - { name: t, in: query, schema: { type: string } }\n      requestBody:\n        required: true\n        content:\n          application/x-www-form-urlencoded:\n            schema:\n              type: object\n              required:\n                - l\n              properties:\n                l:\n                  description: L\n                  type: array\n                  items: { type: string }\n                f: { type: array, items: { type: string } }\n            encoding:\n              l:\n                style: form\n                explode: false\n      responses: { "204": { description: d } }\n',
    );
    const r = await upgrade({ "openapi.yaml": swagger('parameters:\n  F: { name: f, in: formData, type: file, required: true }\n  U: { name: u, in: formData, type: string }\npaths:\n  /a:\n    post:\n      parameters: [{ $ref: "#/parameters/F" }]\n      responses: { "204": { description: d } }\n') }, "3.0");
    assert.match(r.text("openapi.yaml") ?? "", /multipart\/form-data:\n {12}schema:\n {14}type: object\n {14}required:\n {16}- f\n {14}properties:\n {16}f: \{ type: string, format: binary \}\n/);
    assert.doesNotMatch(r.text("openapi.yaml") ?? "", /components/);
    assert.deepEqual(r.remarks.map(([t]) => t), ["Form fields can't be shared in Ope"]);
  });

  it("keeps a reference to a shared body or response only where it has the same media types", async () => {
    await to30(
      'consumes: [application/json]\nproduces: [application/json]\nparameters:\n  B: { name: b, in: body, schema: { type: object } }\nresponses:\n  # An error\n  E: { description: E, schema: { $ref: "#/definitions/X y" } }\npaths:\n  /a:\n    put:\n      parameters: [{ $ref: "#/parameters/B" }]\n      responses: { default: { $ref: "#/responses/E" } }\n    post:\n      consumes: [a/b]\n      produces: [c/d]\n      parameters: [{ $ref: "#/parameters/B" }]\n      responses: { default: { $ref: "#/responses/E" } }\ndefinitions:\n  X y: { type: object }\n  X_y: { type: object }\n',
      'paths:\n  /a:\n    put:\n      requestBody: { $ref: "#/components/requestBodies/B" }\n      responses: { default: { $ref: "#/components/responses/E" } }\n    post:\n      requestBody: { content: { a/b: { schema: { type: object } } } }\n      responses: { default: { description: E, content: { c/d: { schema: { $ref: "#/components/schemas/X_y_2" } } } } }\ncomponents:\n  schemas:\n    X_y_2: { type: object }\n    X_y: { type: object }\n  responses:\n    # An error\n    E: { description: E, content: { application/json: { schema: { $ref: "#/components/schemas/X_y_2" } } } }\n  requestBodies:\n    B: { content: { application/json: { schema: { type: object } } } }\n',
      ["OpenAPI 3.0 allows only letters, di"],
    );
  });

  it("gives examples to their media types, and asks when there is none", async () => {
    const op = (response: string) => `paths:\n  /a:\n    get:\n      responses:\n        "200":\n          description: d\n${response}`;
    await to30(
      op("          schema: { type: object }\n          examples:\n            application/json: { a: 1 }\n"),
      op("          content:\n            application/json:\n              schema: { type: object }\n              example: { a: 1 }\n"),
    );
    await to30(op("          schema: { type: object }\n"), op("          content:\n            application/json:\n              schema: { type: object }\n"), ["Swagger 2.0 doesn't require a medi"]);
    await to30(op("          schema: { type: file }\n"), op("          content:\n            application/octet-stream:\n              schema: { type: string, format: binary }\n"));
  });

  it("writes schemas the way of 3.0", async () => {
    await to30(
      'paths: {}\ndefinitions:\n  A:\n    type: object\n    discriminator: k # kind\n    required: [k]\n    properties:\n      k: { type: string }\n      n: { type: string, x-nullable: true }\n      l: { type: [string, "null"] }\n      z: { type: "null" }\n      r:\n        $ref: "#/definitions/B" # b\n        x-nullable: true\n  B: { type: object }\n',
      'paths: {}\ncomponents:\n  schemas:\n    A:\n      type: object\n      discriminator:\n        propertyName: k\n      required: [k]\n      properties:\n        k: { type: string }\n        n: { type: string, nullable: true }\n        l: { type: string, nullable: true }\n        z: { nullable: true, enum: [null] }\n        r:\n          allOf:\n            - $ref: "#/components/schemas/B" # b\n          nullable: true\n    B: { type: object }\n',
    );
  });

  it("writes security schemes, and their new names where they are required", async () => {
    await to30(
      "securityDefinitions:\n  a b: { type: basic }\n  o:\n    type: oauth2\n    flow: application\n    tokenUrl: https://t.test # t\n    scopes: { r: Read }\nsecurity:\n  - a b: []\n  - o: [r]\npaths:\n  /a:\n    get:\n      security: [{ a b: [] }]\n      responses: {}\n",
      "components:\n  securitySchemes:\n    a_b: { type: http, scheme: basic }\n    o:\n      type: oauth2\n      flows:\n        clientCredentials:\n          tokenUrl: https://t.test # t\n          scopes: { r: Read }\nsecurity:\n  - a_b: []\n  - o: [r]\npaths:\n  /a:\n    get:\n      security: [{ a_b: [] }]\n      responses: {}\n",
      ["OpenAPI 3.0 allows only letters, di"],
    );
  });

  it("follows references between files, and into what moved", async () => {
    const r = await to30(
      'produces: [a/b]\npaths:\n  /a:\n    $ref: "paths/a.yaml"\n  /b:\n    get:\n      produces: [c/d]\n      responses: { default: { $ref: "common.yaml#/responses/E" } }\nx-more: { $ref: "#/definitions/P" }\ndefinitions:\n  P: { $ref: "common.yaml#/definitions/E/properties/m" }\n',
      'paths:\n  /a:\n    $ref: "paths/a.yaml"\n  /b:\n    get:\n      responses: { default: { description: E, content: { c/d: { schema: { $ref: "common.yaml#/components/schemas/E" } } } } }\nx-more: { $ref: "#/components/schemas/P" }\ncomponents:\n  schemas:\n    P: { $ref: "common.yaml#/components/schemas/E/properties/m" }\n',
      ["Swagger 2.0 doesn't require a media type"], // The shared body, where it is written
      {
        "common.yaml": swagger('paths: {}\nresponses:\n  E: { description: E, schema: { $ref: "#/definitions/E" } }\nparameters:\n  B: { name: b, in: body, schema: { type: object } }\ndefinitions:\n  E: { type: object, properties: { m: { type: string } } }\n'),
        "paths/a.yaml": 'post:\n  consumes: [x/y]\n  parameters:\n    - $ref: "../common.yaml#/parameters/B"\n  responses:\n    default: { $ref: "../common.yaml#/responses/E" }\n',
      },
    );
    assert.equal(r.text("paths/a.yaml"), 'post:\n  requestBody:\n    content:\n      x/y:\n        schema:\n          type: object\n  responses:\n    default: { $ref: "../common.yaml#/components/responses/E" }\n');
    assert.match(r.text("common.yaml") ?? "", /a\/b: \{ schema: \{ \$ref: "#\/components\/schemas\/E" \} \}/);
  });

  it("goes to 3.1 in one go", async () => {
    const r = await upgrade({ "openapi.yaml": swagger("paths: {}\ndefinitions:\n  A: { type: string, x-nullable: true, example: a }\n") }, "3.1");
    assert.equal(r.text("openapi.yaml"), 'openapi: "3.1.0" # v\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents:\n  schemas:\n    A: { type: [string, "null"], examples: [a] }\n');
  });
});

it("leaves references alone that are relative to an $id", async () => {
  const text = (version: string) => `openapi: ${version}
info: { title: T, version: "1" }
paths: {}
components:
  schemas:
    Tree:
      $id: https://x.example/tree
      type: object
      properties:
        child: { $ref: "#/properties/name" }
        name: { type: string }
`;
  const r = await upgrade({ "openapi.yaml": text("3.1.0") }, "3.2");
  assert.equal(r.text("openapi.yaml"), text("3.2.0"));
});
