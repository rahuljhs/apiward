import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { check, HostError, MemoryHost, type Host } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

/**
 * Conformance (FR-SC): the OpenAPI Initiative's own schema test documents, the
 * spec-rule fixtures in fixtures/conformance/, and citation anchors checked
 * against the published spec HTML.
 */

const OAI = new URL("../../../vendor/oai-tests/", import.meta.url);
const FIXTURES = new URL("./fixtures/conformance/", import.meta.url).href;

const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new HostError(code === "ENOENT" ? "not-found" : "io", uri);
    }
  },
};

async function issuesOf(uri: string) {
  const result = await check([{ id: "t", entry: uri }], { host: fileHost, packs: [openapiPack] });
  return result.issues;
}

/**
 * OAI pass documents are tests for the *schema* only; some are excerpts that
 * break semantic MUSTs the schema can't express. Each exclusion names the rule
 * and why the finding is correct.
 */
const PASS_EXPECTED_ERRORS: Readonly<Record<string, readonly string[]>> = {
  // Links to operationIds / an operationRef path that the excerpt doesn't define ("existing, resolvable").
  "v3.1/pass/link-object-examples.yaml": ["oas3.1/link-target-valid", "oas3.1/link-target-valid", "oas3.1/link-target-valid"],
  "v3.2/pass/link-object-examples.yaml": ["oas3.2/link-target-valid", "oas3.2/link-target-valid", "oas3.2/link-target-valid"],
  "v3.2/pass/path_item_servers_parameters.yaml": ["oas3.2/link-target-valid"],
  // defaultMapping "Bar": the document has no such schema.
  "v3.2/pass/mega.yaml": ["oas3.2/discriminator-mapping-valid"],
  // Names a security scheme in a file "otherapi" that isn't part of the excerpt.
  "v3.2/pass/operation-object-example.yaml": ["oas3.2/security-schemes-defined"],
  // components.links.ThingLink → operationId "getThing", which no operation defines.
  "v3.1/pass/path_item_servers_parameters.yaml": ["oas3.1/link-target-valid"],
};

function listYaml(dir: string): string[] {
  return readdirSync(new URL(dir, OAI))
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => dir + f);
}

describe("conformance: OAI schema tests", () => {
  for (const file of [...listYaml("v3.0/pass/"), ...listYaml("v3.1/pass/"), ...listYaml("v3.2/pass/")]) {
    it(`${file} passes`, async () => {
      const issues = await issuesOf(new URL(file, OAI).href);
      const errors = issues.filter((i) => i.severity === "error");
      assert.deepEqual(
        errors.map((i) => i.ruleId),
        PASS_EXPECTED_ERRORS[file] ?? [],
        errors.map((i) => `${i.ruleId} ${i.location.pointer}: ${i.message}`).join("\n"),
      );
      assert.ok(!issues.some((i) => i.ruleId === "apiward/rule-crashed"));
    });
  }
  for (const file of [...listYaml("v3.1/fail/"), ...listYaml("v3.2/fail/")]) {
    it(`${file} fails`, async () => {
      const issues = await issuesOf(new URL(file, OAI).href);
      assert.ok(issues.some((i) => i.severity === "error"), "expected at least one error");
      assert.ok(!issues.some((i) => i.ruleId === "apiward/rule-crashed"));
    });
  }
});

async function run(fixture: string) {
  const issues = await issuesOf(FIXTURES + fixture);
  return {
    issues: issues.map((i) => [i.ruleId, i.location.uri.slice(FIXTURES.length), i.location.pointer]),
    messages: issues.map((i) => i.message),
  };
}

describe("conformance: spec rules beyond the official schema", () => {
  for (const family of ["3.0", "3.1"] as const) {
    it(`parameters, servers, paths, components, discriminator (${family})`, async () => {
      const f = `params-${family}.yaml`;
      const r = (rule: string, pointer: string) => [`oas${family}/${rule}`, f, pointer];
      const op = "/paths/~1a~1{id}/get";
      const { issues, messages } = await run(f);
      assert.deepEqual(issues, [
        r("server-variables-valid", "/servers/0/url"),
        r("server-variables-valid", "/servers/0/variables/env/default"),
        r("server-variables-valid", "/servers/0/variables/emptyenum/enum"),
        r("parameter-schema-or-content", `${op}/parameters/1/content`),
        r("parameter-style-valid", `${op}/parameters/2/style`),
        r("examples-valid", `${op}/parameters/3/example`),
        r("example-xor-examples", `${op}/parameters/3/examples`),
        r("examples-valid", `${op}/parameters/3/examples/a/value`),
        r("parameter-schema-or-content", `${op}/parameters/4`),
        r("parameter-schema-or-content", `${op}/parameters/5/content`),
        r("ignored-headers", `${op}/parameters/6/name`),
        r("parameters-unique", `${op}/parameters/7`),
        r("ignored-headers", `${op}/responses/200/headers/Content-Type`),
        r("path-templates-unique", "/paths/~1a~1{other}"),
        r("component-names-valid", "/components/schemas/bad name"),
        // 3.1 validates Schema Objects against the OAS dialect (like OAI's schema-base)
        ...(family === "3.1" ? [r("schema-valid", "/components/schemas/bad name/type")] : []),
        r("discriminator-property-required", "/components/schemas/Pet/discriminator/propertyName"),
      ]);
      assert.ok(messages.includes('Server URL uses {missing} but "variables" doesn\'t define "missing"'), messages.join("\n"));
      assert.ok(messages.some((m) => m.startsWith('Duplicate parameter "id" in path')));
      assert.ok(messages.includes('Path "/a/{other}" is identical to "/a/{id}" (only the variable names differ)'));
    });
  }

  it("server variable enum rules are warnings in 3.0 (SHOULD) and errors in 3.1 (MUST)", () => {
    const sev = (v: string) => openapiPack.compliance(v).find((r) => r.meta.id.endsWith("/server-variables-valid"))?.meta.severity;
    assert.equal(sev("3.0.3"), "warn");
    assert.equal(sev("3.1.0"), "error");
  });

  it("links, runtime expressions, callbacks, encoding and discriminator mapping", async () => {
    const f = "links-3.1.yaml";
    const r = (rule: string, pointer: string) => [`oas3.1/${rule}`, f, pointer];
    const links = "/paths/~1users~1{id}/get/responses/200/links";
    const post = "/paths/~1users~1{id}/post";
    const { issues, messages } = await run(f);
    assert.deepEqual(issues, [
      r("link-target-valid", `${links}/missingOp/operationId`),
      r("link-target-valid", `${links}/both/operationRef`),
      r("link-target-valid", `${links}/neither`),
      r("link-target-valid", `${links}/notOperation/operationRef`),
      r("runtime-expressions-valid", `${links}/badExpr/parameters/id`),
      r("runtime-expressions-valid", `${links}/badExpr/parameters/h`),
      r("runtime-expressions-valid", `${links}/badExpr/parameters/embedded`),
      r("encoding-ignored", `${post}/requestBody/content/application~1json/encoding`),
      r("encoding-keys-defined", `${post}/requestBody/content/multipart~1form-data/encoding/missing`),
      r("runtime-expressions-valid", `${post}/callbacks/onEvent/{$request.bdy#~1callbackUrl}~1x`),
      r("discriminator-mapping-valid", "/components/schemas/Animal/discriminator/mapping/bird"),
      r("discriminator-placement", "/components/schemas/Loose/properties/inner/discriminator"),
      r("discriminator-property-required", "/components/schemas/Loose/properties/inner/discriminator/propertyName"),
    ]);
    assert.ok(messages.some((m) => m.startsWith('Invalid runtime expression "$foo"')), messages.join("\n"));
  });

  it("validates parts in other files against the definition for what they are", async () => {
    const { issues, messages } = await run("fragments-3.0.yaml");
    assert.deepEqual(issues, [
      ["oas3.0/parameter-style-valid", "parts.yaml", "/LimitParam/in"],
      ["oas3.0/schema-valid", "parts.yaml", "/OkResponse/descriptin"],
      ["oas3.0/schema-valid", "parts.yaml", "/OkResponse"],
    ]);
    assert.ok(messages.includes('OkResponse: missing required property "description"'), messages.join("\n"));
  });

  it("schemas in other files are validated as strictly as in the entry file", async () => {
    for (const version of ["3.0.3", "3.1.0", "3.2.0"]) {
      const host = new MemoryHost({
        "mem:///api.yaml": `openapi: ${version}\ninfo: { title: T, version: 1.0.0 }\npaths: {}\ncomponents: { schemas: { A: { $ref: "part.yaml#/S" } } }\n`,
        "mem:///part.yaml": "S: { type: strin, properties: { x: { type: nope }, ok: { type: string } } }\n",
      });
      const result = await check([{ id: "t", entry: "mem:///api.yaml" }], { host, packs: [openapiPack] });
      assert.deepEqual(result.issues.map((i) => `${i.location.uri}#${i.location.pointer}`), ["mem:///part.yaml#/S/type", "mem:///part.yaml#/S/properties/x/type"], version);
    }
  });

  it("3.1 Schema Objects are validated against the OAS dialect", async () => {
    const { issues, messages } = await run("strict-3.1.yaml");
    assert.deepEqual(
      issues.map((i) => i[2]),
      ["/components/schemas/A/type", "/components/schemas/A/minLength", "/components/schemas/B/properties/x/items", "/components/schemas/B/discriminator"],
    );
    assert.ok(messages[0]?.includes('must be one of: "array", "boolean"'), messages[0]);
  });

  it("other JSON Schema dialects are checked loosely and reported as info", async () => {
    const { issues } = await run("dialect-3.1.yaml");
    assert.deepEqual(issues, [
      ["oas3.1/schema-dialect-supported", "dialect-3.1.yaml", "/jsonSchemaDialect"],
      ["oas3.1/schema-dialect-supported", "dialect-3.1.yaml", "/components/schemas/B/$schema"],
    ]);
  });
});

describe("conformance: citations", () => {
  const anchors = {
    "v2.0": new Set(readFileSync(new URL("anchors/v2.0.ids", OAI), "utf8").split("\n")),
    "v3.0.4": new Set(readFileSync(new URL("anchors/v3.0.4.ids", OAI), "utf8").split("\n")),
    "v3.2.1": new Set(readFileSync(new URL("anchors/v3.2.1.ids", OAI), "utf8").split("\n")),
    "v3.1.1": new Set(readFileSync(new URL("anchors/v3.1.1.ids", OAI), "utf8").split("\n")),
  };
  for (const version of ["2.0", "3.0.4", "3.1.1", "3.2.1"] as const) {
    it(`every rule's docs link points to an existing section of OpenAPI ${version}`, () => {
      const rules = openapiPack.compliance(version).filter((r) => /^(oas|swagger2)/.test(r.meta.id));
      assert.ok(rules.length >= (version === "2.0" ? 12 : 20));
      for (const r of rules) {
        const m = /^https:\/\/spec\.openapis\.org\/oas\/(v2\.0|v3\.[012]\.\d)#(.+)$/.exec(r.meta.docs);
        assert.ok(m, `${r.meta.id}: ${r.meta.docs}`);
        assert.equal(m[1], `v${version}`, r.meta.id);
        assert.ok(anchors[`v${version}`].has(m[2] as string), `${r.meta.id}: #${m[2]} is not an anchor in ${m[1]}`);
      }
    });
  }
});
