import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { check, exitCode, HostError, type Host } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

const FIXTURES = new URL("./fixtures/recommended/", import.meta.url).href;

const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch {
      throw new HostError("not-found", uri);
    }
  },
};

async function run(fixture: string, recommended = true) {
  // property-description is off by default; turn it on so its behaviour is covered too.
  const overrides = new Map([["apiward/property-description", "info" as const]]);
  const result = await check([{ id: fixture, entry: FIXTURES + fixture }], { host: fileHost, packs: [openapiPack], root: FIXTURES, recommended, overrides });
  const rec = result.issues.filter((i) => i.ruleId.startsWith("apiward/") && i.ruleId !== "apiward/yaml-ambiguous-scalar");
  return {
    result,
    rec,
    /** [rule, pointer] pairs of recommended findings, sorted. */
    pairs: rec.map((i) => [i.ruleId, i.location.pointer] as const).sort((a, b) => (a[0] + " " + a[1] < b[0] + " " + b[1] ? -1 : 1)),
    messages: rec.map((i) => i.message),
  };
}

describe("apiward:recommended (OpenAPI)", () => {
  it("is opt-in: rules don't run unless recommended is requested", async () => {
    const { rec } = await run("bad.yaml", false);
    assert.deepEqual(rec, []);
  });

  it("finds nothing in a complete spec (3.1, refs, discriminator mapping, security: [], localhost)", async () => {
    const { pairs, result } = await run("good.yaml");
    assert.deepEqual(pairs, []);
    assert.equal(result.issues.length, 0, result.issues.map((i) => `${i.ruleId} ${i.message}`).join("\n"));
  });

  it("reports each missing piece in an incomplete spec at a precise location", async () => {
    const { pairs, result } = await run("bad.yaml");
    const compliance = result.issues.filter((i) => !i.ruleId.startsWith("apiward/"));
    // /pets/{id} vs /pets/{petId} is a spec violation, reported by compliance, not by apiward/path-duplicate
    assert.deepEqual(compliance.map((i) => i.ruleId), ["oas3.0/path-templates-unique"]);
    assert.deepEqual(pairs, [
      ["apiward/deprecated-operation-explained", "/paths/~1pets~1{petId}/delete"],
      ["apiward/error-responses", "/paths/~1pets~1/get"],
      ["apiward/error-responses", "/paths/~1pets~1{id}/get"],
      ["apiward/info-contact", "/info/title"],
      ["apiward/info-description", "/info/title"],
      ["apiward/info-license", "/info/title"],
      ["apiward/media-type-schema", "/paths/~1pets~1/get/responses/200/content/application~1json"],
      ["apiward/no-apikey-in-query", "/components/securitySchemes/key/in"],
      ["apiward/operation-description", "/paths/~1pets~1/get"],
      ["apiward/operation-id", "/paths/~1pets~1/get"],
      ["apiward/operation-tags", "/paths/~1pets~1{id}~1photo/post"],
      ["apiward/operation-tags", "/paths/~1pets~1{petId}/delete"],
      ["apiward/parameter-description", "/paths/~1pets~1/get/parameters/0/name"],
      ["apiward/path-trailing-slash", "/paths/~1pets~1"],
      ["apiward/property-description", "/components/schemas/Pet/properties/name"],
      ["apiward/request-body-content", "/paths/~1pets~1{id}~1photo/post/requestBody/content"],
      ["apiward/schema-example", "/components/schemas/Orphan"],
      ["apiward/schema-example", "/components/schemas/Orphan2"],
      ["apiward/schema-example", "/components/schemas/Pet"],
      ["apiward/security-defined", "/paths/~1pets~1/get"],
      ["apiward/security-defined", "/paths/~1pets~1{id}~1photo/post"],
      ["apiward/security-defined", "/paths/~1pets~1{petId}/delete"],
      ["apiward/server-https", "/servers/0/url"],
      ["apiward/success-response", "/paths/~1pets~1{petId}/delete"],
      ["apiward/tag-unused", "/tags/1/name"],
      ["apiward/tags-defined", "/paths/~1pets~1/get/tags/1"],
      ["apiward/unused-components", "/components/schemas/Orphan"],
      ["apiward/unused-components", "/components/schemas/Orphan2"],
      ["apiward/unused-components", "/components/schemas/Pet"],
    ]);
  });

  it("explains findings in plain language", async () => {
    const { messages } = await run("bad.yaml");
    for (const expected of [
      "GET /pets/{id} documents no 4xx (client error) responses, only \"default\"",
      "GET /pets/ documents no error responses (4xx)",
      'Tag "ghost" is not declared in the top-level tags list',
      "components.schemas.Orphan is not used by any operation",
      'Server URL "http://api.acme.io" uses http instead of https',
      "DELETE /pets/{petId} is deprecated without saying why or what replaces it (add a description, an x-sunset date or a Sunset response header)",
    ]) {
      assert.ok(messages.includes(expected), `missing: ${expected}\n${messages.join("\n")}`);
    }
  });

  it("reports missing security once per API when nothing declares any", async () => {
    const { pairs, messages } = await run("no-security.json");
    assert.deepEqual(pairs, [["apiward/security-defined", ""]]);
    assert.match(messages[0] ?? "", /No operation declares security/);
  });

  it("doesn't report unused components in a components-only library document", async () => {
    const { pairs } = await run("library.yaml");
    assert.deepEqual(pairs, []);
  });

  it("warnings and infos don't fail the run", async () => {
    const { result, rec } = await run("bad.yaml");
    assert.ok(rec.every((i) => i.severity === "warn" || i.severity === "info"));
    // the only error is the compliance finding (path-templates-unique); without it the run passes
    const errors = result.issues.filter((i) => i.severity === "error");
    assert.deepEqual(errors.map((i) => i.ruleId), ["oas3.0/path-templates-unique"]);
    assert.equal(exitCode({ ...result, issues: result.issues.filter((i) => i.severity !== "error") }), 0);
  });

  it("rule metadata: apiward/ namespace, not locked, why and docs anchor", () => {
    for (const version of ["3.0.3", "3.1.0"]) {
      const rules = openapiPack.recommended?.(version) ?? [];
      assert.ok(rules.length >= 20);
      const ids = new Set<string>();
      for (const r of rules) {
        assert.match(r.meta.id, /^apiward\/[a-z0-9-]+$/);
        assert.ok(!ids.has(r.meta.id), `duplicate ${r.meta.id}`);
        ids.add(r.meta.id);
        assert.notEqual(r.meta.locked, true);
        assert.ok(r.meta.why.length > 30, r.meta.id);
        assert.ok(r.meta.docs.endsWith(`#${r.meta.id.replace("/", "")}`), r.meta.docs);
        assert.ok(["warn", "info", "off"].includes(String(r.meta.severity)), r.meta.id);
      }
    }
  });
});
