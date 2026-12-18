import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, editFor, fixesFor, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

const URI = "file:///api.yaml";
const spec = (version: string, op: string, rest = "") => `openapi: ${version}
info: { title: T, version: 1.0.0 }
paths:
  /pets/{petId}:
    get:
${op.replace(/^/gm, "      ")}
      responses:
        "200": { description: OK }
${rest}`;
const PARAM = "parameters: [{ name: petId, in: path, required: true, schema: { type: string } }]";
const issues = async (text: string) => (await check([{ id: "a", entry: URI }], { host: new MemoryHost({ [URI]: text }), packs: [openapiPack], recommended: true })).issues;

describe("rules offer fixes that solve the issue", () => {
  const cases: [rule: string, title: string, before: string, after: RegExp][] = [
    ["oas3.0/schema-valid", 'Rename to "operationId"', spec("3.0.4", `${PARAM}\noperationID: a`), /^ {6}operationId: a$/m],
    ["oas3.1/schema-valid", 'Rename to "summary"', spec("3.1.0", `${PARAM}\nsumary: a`), /^ {6}summary: a$/m],
    ["oas3.2/schema-valid", 'Rename to "summary"', spec("3.2.0", `${PARAM}\nsumary: a`), /^ {6}summary: a$/m],
    ["oas3.1/schema-valid", 'Change to "path"', spec("3.1.0", PARAM.replace("in: path", "in: pth")), /in: path/],
    ["oas3.0/parameter-style-valid", 'Change to "path"', spec("3.0.4", PARAM.replace("in: path", "in: pth")), /in: path/],
    ["oas3.1/path-params-declared", 'Declare the path parameter "petId"', spec("3.1.0", "summary: S"), /^ {6}summary: S\n {6}parameters:\n {8}- name: petId\n {10}in: path\n {10}required: true\n {10}schema:\n {12}type: string$/m],
    ["oas3.1/path-params-declared", 'Declare the path parameter "petId"', spec("3.1.0", "parameters:\n  - { name: q, in: query, schema: {} }"), /in: query, schema: \{\} \}\n {8}- name: petId$/m],
    ["oas3.1/path-params-declared", "Mark it as required", spec("3.1.0", PARAM.replace("required: true", "required: false")), /required: true/],
    ["oas3.1/path-params-declared", "Mark it as required", spec("3.1.0", PARAM.replace(" required: true,", "")), /required: true/],
    ["oas3.1/ref-resolvable", 'Change to "#/components/schemas/Pet~1One"', spec("3.1.0", PARAM.replace("{ type: string }", '{ $ref: "#/components/schemas/Pet~1Oen" }'), "components: { schemas: { Pet/One: { type: string } } }\n"), /\$ref: "#\/components\/schemas\/Pet~1One"/],
    ["apiward/operation-id", 'Add operationId "getPetsByPetId"', spec("3.1.0", PARAM), /^ {6}operationId: getPetsByPetId$/m],
    ["apiward/security-defined", "Mark as public (security: [])", spec("3.1.0", PARAM, "    post: { security: [{ k: [] }], responses: { default: { description: D } } }\n"), /^ {6}security: \[\]$/m],
    ["apiward/tags-defined", 'Declare the tag "pets"', spec("3.1.0", `${PARAM}\ntags: [pets]`, "tags:\n  - name: users\n"), /^ {2}- name: users\n {2}- name: pets$/m],
    ["apiward/tags-defined", 'Change to "users"', spec("3.1.0", `${PARAM}\ntags: [user]`, "tags:\n  - name: users\n"), /tags: \[users\]/],
    ["apiward/server-https", "Use https", spec("3.1.0", PARAM, "servers:\n  - url: http://api.acme.io/v1\n"), /^ {2}- url: https:\/\/api\.acme\.io\/v1$/m],
    ["apiward/yaml-ambiguous-scalar", 'Quote it: "3.10"', spec("3.1.0", PARAM, "x-version: 3.10\n"), /x-version: "3\.10"/],
    ["oas3.1/operation-id-unique", 'Rename to "getPetsByPetId"', spec("3.1.0", `${PARAM}\noperationId: a`).replace("paths:\n", "paths:\n  /a: { get: { operationId: a, responses: { default: { description: D } } } }\n"), /^ {6}operationId: getPetsByPetId$/m],
    ["oas3.1/security-schemes-defined", 'Rename to "apiKey"', spec("3.1.0", `${PARAM}\nsecurity: [{ apiKye: [] }]`, "components: { securitySchemes: { apiKey: { type: http, scheme: bearer } } }\n"), /security: \[\{ apiKey: \[\] \}\]/],
    ["oas3.1/discriminator-property-required", 'Add "kind" to "required"', spec("3.1.0", PARAM, "components:\n  schemas:\n    A:\n      type: object\n      properties: { kind: { type: string } }\n      discriminator: { propertyName: kind }\n"), /^ {6}type: object\n {6}required:\n {8}- kind$/m],
    ["oas3.1/discriminator-property-required", 'Add "kind" to "required"', spec("3.1.0", PARAM, "components:\n  schemas:\n    A:\n      required: [id]\n      properties: { kind: { type: string } }\n      discriminator: { propertyName: kind }\n"), /required: \[id, kind\]/],
  ];
  for (const [rule, title, before, after] of cases) {
    it(`${rule}: ${title}`, async () => {
      const offered = (await issues(before)).filter((i) => i.ruleId === rule).flatMap((i) => fixesFor(i).map((fix) => ({ i, fix })));
      const found = offered.find((o) => o.fix.title === title);
      assert.ok(found, `offered: ${offered.map((o) => o.fix.title).join(", ")}`);
      const edit = editFor(found.fix.doc, found.fix.change);
      assert.ok(edit);
      const text = before.slice(0, edit.start) + edit.text + before.slice(edit.end);
      assert.match(text, after);
      const left = (await issues(text)).filter((i) => i.ruleId === rule && i.message === found.i.message);
      assert.deepEqual(left.map((i) => i.message), []);
    });
  }

  it("the first of two equal operationIds keeps its name", async () => {
    const text = spec("3.1.0", `${PARAM}\noperationId: a`, "  /b: { get: { operationId: a, responses: { default: { description: D } } } }\n");
    const found = (await issues(text)).filter((i) => i.ruleId.endsWith("operation-id-unique"));
    assert.deepEqual(found.map((i) => fixesFor(i).map((f) => f.title)), [[], ['Rename to "getB"']]);
  });

  it("a suggested operationId is never one in use", async () => {
    const text = spec("3.1.0", PARAM, "  /pets/{pet-id}/:\n    get: { operationId: getPetsByPetId, responses: { default: { description: D } } }\n");
    const issue = (await issues(text)).find((i) => i.ruleId === "apiward/operation-id");
    assert.deepEqual(issue && fixesFor(issue).map((f) => f.title), ['Add operationId "getPetsByPetId2"']);
  });

  it("reports are unchanged: fixes are not part of an issue", async () => {
    const [issue] = await issues(spec("3.1.0", "summary: S"));
    assert.ok(issue);
    assert.deepEqual(structuredClone(issue), issue);
  });
});
