/**
 * Puts a typo in one place after another and expects a problem on that very line.
 * Found by doing the same to real specs: mistakes marked one line too low, syntax
 * errors always on line 1, and misspelled words that nothing reported.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { check, MemoryHost, parseYaml, type Issue, type Node } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const issuesOf = async (files: Record<string, string>, api: { entry: string } | { files: string[] }) =>
  (await check([{ id: "a", ...api }], { host: new MemoryHost(files), packs: [openapiPack, graphqlPack], recommended: true })).issues;
const idOf = (i: Issue) => `${i.ruleId} ${i.location.pointer} ${i.message}`;

/** Two letters swapped, or one left out where both are the same. */
function misspell(word: string): string {
  const i = Math.floor(word.length / 2) - 1;
  return word[i] === word[i + 1] ? word.slice(0, i) + word.slice(i + 1) : word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2);
}

/** Names chosen by the author are in these; other keys are the specification's. */
const MAPS = new Set(["paths", "webhooks", "properties", "schemas", "responses", "parameters", "requestBodies", "headers", "securitySchemes", "content", "mapping", "scopes", "examples", "variables", "callbacks", "links"]);

function fieldsOf(root: Node): { key: string; start: number }[] {
  const out: { key: string; start: number }[] = [];
  const walk = (n: Node, names: boolean) => {
    if (n.kind === "array") for (const x of n.items) walk(x, false);
    if (n.kind !== "object") return;
    for (const e of n.entries) {
      if (!names) out.push({ key: e.key, start: e.keyRange.start });
      if (names || !["example", "default", "security", "openapi"].includes(e.key)) walk(e.value, !names && MAPS.has(e.key) && e.value.kind === "object");
    }
  };
  walk(root, false);
  return out.filter((f) => f.key !== "openapi" && f.key.length > 2 && !f.key.startsWith("x-"));
}

const SPEC = (version: string) => `openapi: ${version}
info:
  title: Shop
  version: 1.0.0
servers:
  - url: https://api.acme.io
tags:
  - name: pets
    description: Pets
paths:
  /pets/{petId}:
    get:
      operationId: getPet
      summary: Get a pet
      tags:
        - pets
      security:
        - token: []
      parameters:
        - name: petId
          in: path
          required: true
          description: Which pet
          schema:
            type: string
            format: uuid
      responses:
        "200":
          description: The pet
          headers:
            X-Rate:
              description: Calls left
              schema:
                type: integer
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Pet"
        "404":
          description: No such pet
components:
  securitySchemes:
    token:
      type: http
      scheme: bearer
  schemas:
    Pet:
      type: object
      description: A pet
      required:
        - name
        - photos
      additionalProperties:
        type: string
      properties:
        name:
          type: string
          minLength: 1
        photos:
          type: array
          maxItems: 5
          items:
            type: string
            format: date-time
        kind:
          oneOf:
            - type: integer
              maximum: 10
            - type: string
              enum:
                - cat
                - dog
`;

describe("a typo is reported on its own line", () => {
  for (const version of ["3.0.4", "3.1.1", "3.2.0"]) {
    for (const split of [false, true]) {
      it(`OpenAPI ${version}${split ? ", with the schema in another file" : ""}: every field, and words with a meaning`, async () => {
        const main = "file:///s/api.yaml";
        const other = "file:///s/pet.yaml";
        let text = SPEC(version);
        const files: Record<string, string> = { [main]: text };
        if (split) {
          const at = text.indexOf("  schemas:\n");
          files[other] = text.slice(text.indexOf("    Pet:\n") + 9).replace(/^ {6}/gm, "");
          files[main] = text.slice(0, at).replace("#/components/schemas/Pet", "pet.yaml");
        }
        const before = new Set((await issuesOf(files, { entry: main })).map(idOf));
        const missed: string[] = [];
        let tried = 0;
        for (const [uri, source] of Object.entries(files)) {
          text = source;
          const { doc } = parseYaml(text, uri);
          assert.ok(doc);
          const places = fieldsOf(doc.root).map((f) => ({ word: f.key, start: f.start }));
          for (const word of ["uuid", "date-time", "bearer", "- photos", "array", "integer"]) {
            const start = text.indexOf(word);
            if (start !== -1) places.push({ word: word.replace("- ", ""), start: start + (word.startsWith("- ") ? 2 : 0) });
          }
          for (const { word, start } of places) {
            if (word === "uuid") continue; // too short to tell a typo from a name
            const at = text.indexOf(word, start);
            const line = text.slice(0, at).split("\n").length;
            const found = (await issuesOf({ ...files, [uri]: text.slice(0, at) + misspell(word) + text.slice(at + word.length) }, { entry: main })).filter((i) => !before.has(idOf(i)));
            tried++;
            if (!found.some((i) => i.location.uri === uri && i.location.range.start.line === line)) {
              missed.push(`${uri.slice(10)}:${line} ${word} → ${misspell(word)}: ${found.map((i) => `${i.location.range.start.line} ${i.message}`).join("; ") || "nothing"}`);
            }
          }
        }
        assert.ok(tried > 50, String(tried));
        assert.deepEqual(missed, []);
      });
    }
  }

  it("GraphQL: every keyword and every type that is used", async () => {
    const uri = "file:///s/a.graphql";
    const text = read("vendor/graphql-swapi/schema.graphql");
    // A typo has to be found by a rule for the specification, not by one that wants a description
    const mistakes = async (source: string) => (await issuesOf({ [uri]: source }, { files: [uri] })).filter((i) => i.ruleId.startsWith("graphql/"));
    assert.deepEqual(await mistakes(text), []);
    const places = [...text.replace(/"""[\s\S]*?"""|#.*/g, (s) => s.replace(/[^\n]/g, " ")).matchAll(/^(?:type|interface|enum|schema)\b|(?<=: \[?)[A-Z]\w+|(?<=implements )\w+/gm)].filter((_, i) => i % 11 === 0);
    assert.ok(places.length > 15, String(places.length));
    for (const p of places) {
      const changed = text.slice(0, p.index) + misspell(p[0]) + text.slice(p.index + p[0].length);
      const line = text.slice(0, p.index).split("\n").length;
      const found = await mistakes(changed);
      assert.ok(found.some((i) => i.location.range.start.line === line), `${line}: ${p[0]} → ${misspell(p[0])}: ${found.map((i) => `${i.location.range.start.line} ${i.message}`).join("; ")}`);
    }
  });

  it("syntax errors are at their place, also in a file that is referred to", async () => {
    const at = async (files: Record<string, string>, api: { entry: string } | { files: string[] }) =>
      (await issuesOf(files, api)).filter((i) => i.ruleId.endsWith("/syntax")).map((i) => `${i.location.uri.slice(10)}:${i.location.range.start.line}`);
    assert.deepEqual(await at({ "file:///s/a.graphql": "type Query {\n  a: Int\n}\ntpye B { c: Int }\n" }, { files: ["file:///s/a.graphql"] }), ["a.graphql:4"]);
    assert.deepEqual(await at({ "file:///s/a.json": '{\n "openapi": "3.1.0",\n "info": { "title": "a" "version": "1" }\n}\n' }, { entry: "file:///s/a.json" }), ["a.json:3"]);
    assert.deepEqual(await at({ "file:///s/a.yaml": "openapi: 3.1.0\ninfo:\n  title: a\n  x: [1\npaths: {}\n" }, { entry: "file:///s/a.yaml" }), ["a.yaml:5"]);
    const main = SPEC("3.1.1").replace("#/components/schemas/Pet", "pet.yaml");
    assert.deepEqual(await at({ "file:///s/a.yaml": main, "file:///s/pet.yaml": 'type: object\ndescription: "A\n  pet\n' }, { entry: "file:///s/a.yaml" }).then((x) => x.map((s) => s.replace(/:.*/, ""))), ["pet.yaml"]);
  });
});

describe("apiward/likely-typo", () => {
  const typos = async (schema: string, version = "3.1.1") => {
    const text = `${SPEC(version)}    Other:\n${schema.replace(/^/gm, "      ")}\n`;
    return (await issuesOf({ "file:///s/a.yaml": text }, { entry: "file:///s/a.yaml" })).filter((i) => i.ruleId === "apiward/likely-typo").map((i) => i.message);
  };

  it("reports clear typos", async () => {
    assert.deepEqual(await typos("propreties: { a: {} }"), ['"propreties" has no meaning in a schema; did you mean "properties"?']);
    assert.deepEqual(await typos("tpye: string"), ['"tpye" has no meaning in a schema; did you mean "type"?']);
    assert.deepEqual(await typos('ref: "#/components/schemas/Pet"'), ['"ref" has no meaning in a schema; did you mean "$ref"?']);
    assert.deepEqual(await typos("type: string\nformat: datetime", "3.0.4"), ['"datetime" is not a known format; did you mean "date-time"?']);
    assert.deepEqual(await typos("type: object\nrequired: [details]\nproperties: { detail: {} }"), ['"details" is required, but there is no property with this name; did you mean "detail"?']);
  });

  it("still looks at a schema after one with thousands of names, and says when it is too much", async () => {
    const names = (letter: string) => Array.from({ length: 1000 }, (_, i) => `${letter}${letter}${letter}${i}`);
    const found = await typos(`properties:\n  a: { required: [${names("q").join()}], properties: { ${names("z").map((n) => `${n}: {}`).join()} } }\n  b: { required: [with_upload], properties: { with_uploads: {} } }`);
    assert.deepEqual(found, ["There are too many names in `required` that no property has to look for typos in all of them", '"with_upload" is required, but there is no property with this name; did you mean "with_uploads"?']);
  });

  it("leaves names that can be meant alone", async () => {
    for (const s of ["x-proprties: 1", "nullable: true", "uiHint: a", "kind: a", "names: [a]", "unit: a", "tags: [a]", "order: 1", "label: a", "parameter: a", "format: uuid4", "format: unix-time", "format: acme-id", "required: [id]\nproperties: { name: {} }", "required: [address1]\nproperties: { address2: {} }", "required: [item, items]\nproperties: { items: {} }"]) {
      assert.deepEqual(await typos(s), [], s);
    }
  });
});
