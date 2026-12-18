/**
 * Expressiveness check (FR-RU): real Spectral rulesets from public API style
 * guides (vendor/rulesets-*), translated to Tier 1, run on real specs. Every
 * vendored rule is accounted for: translated, or why not.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { check, HostError, type Host } from "../src/index.ts";
import { parseYaml } from "../src/syntax/yaml/index.ts";
import { compileRules } from "../src/custom/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";

const ROOT = new URL("../../../", import.meta.url);
const FIXTURE = new URL("./fixtures/custom/translated-rulesets.yaml", import.meta.url);
const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch {
      throw new HostError("not-found", uri);
    }
  },
};

const RULESETS: Record<string, string> = {
  adidas: "vendor/rulesets-adidas/adidas-spectral.yaml",
  azure: "vendor/rulesets-azure/spectral.yaml",
  do: "vendor/rulesets-digitalocean/ruleset.yml",
};

const JS_FUNCTION = "custom JavaScript function: becomes a Tier 3 rule";
const OAS2 = "Swagger 2.0 only (format not supported yet)";
/** Rules not translated to Tier 1, and why. */
const NOT_TIER1: Record<string, string> = {
  "adidas-definitions-camelCase-alphanumeric": OAS2,
  "adidas-properties-camelCase-alphanumeric": OAS2,
  "adidas-request-GET-no-body": OAS2,
  "adidas-oas2-protocol-https-only": OAS2,
  "adidas-oas2-request-support-json": OAS2,
  "adidas-oas2-example-exists-in-parameters": OAS2,
  "adidas-oas2-response-success-hal": OAS2,
  "adidas-oas2-response-error-problem": OAS2,
  "adidas-oas3-response-success-hal-body": "validates against a remote schema URL ($ref to an external HAL schema); needs remote refs (FR-IN-9, opt-in)",
  "adidas-oas3-response-error-problem": "validates against a remote schema URL; needs remote refs (FR-IN-9, opt-in)",
  "az-additional-properties-and-properties": "needs @object() (JSONPath-Plus) to select every schema object; use { type: Schema } once a `properties`+`additionalProperties` check exists (xor misses the 'both absent' case)",
  "az-additional-properties-object": "filters on @property (the member name); no RFC 9535 equivalent at arbitrary depth",
  "az-api-version-enum": OAS2,
  "az-boolean-naming-convention": JS_FUNCTION,
  "az-consistent-response-body": JS_FUNCTION,
  "az-datetime-naming-convention": JS_FUNCTION,
  "az-delete-response-codes": "uses ^ (parent) to select operations by method; expressible as { type: Operation, method: delete } + schema on responses, but the original's schema relies on Spectral's property-order semantics",
  "az-error-code-response-header": OAS2,
  "az-error-response": JS_FUNCTION,
  "az-formdata": OAS2,
  "az-header-disallowed": OAS2,
  "az-lro-extension": OAS2,
  "az-lro-put-response-codes": "rule is OAS2/OAS3 but the 202-on-PUT check depends on x-ms-long-running semantics; same shape as lro-get (translatable), omitted as a duplicate pattern",
  "az-lro-response-codes": "uses ^ (parent) after a @property filter",
  "az-lro-response-headers": JS_FUNCTION,
  "az-lro-response-schema": JS_FUNCTION,
  "az-204-no-response-body": OAS2,
  "az-ms-enum-descriptions": "schema options in the vendored file reference definitions we would need to inline; translatable with function: schema",
  "az-operation-id": JS_FUNCTION,
  "az-operation-security": JS_FUNCTION,
  "az-pagination-parameters": JS_FUNCTION,
  "az-pagination-response": JS_FUNCTION,
  "az-parameter-default-not-allowed": OAS2,
  "az-parameter-description": OAS2,
  "az-parameter-names-convention": JS_FUNCTION,
  "az-parameter-names-unique": JS_FUNCTION,
  "az-parameter-order": JS_FUNCTION,
  "az-patch-content-type": JS_FUNCTION,
  "az-path-parameter-names": JS_FUNCTION,
  "az-path-parameter-schema": JS_FUNCTION,
  "az-post-201-response": OAS2,
  "az-property-default-not-allowed": JS_FUNCTION,
  "az-put-request-and-response-body": JS_FUNCTION,
  "az-readonly-in-response-schema": JS_FUNCTION,
  "az-request-body-not-allowed": OAS2,
  "az-request-body-optional": OAS2,
  "az-request-body-type": OAS2,
  "az-schema-names-convention": OAS2,
  "az-schema-type-and-format": JS_FUNCTION,
  "az-security-definitions": JS_FUNCTION,
  "az-security-requirements": JS_FUNCTION,
  "az-success-response-body": OAS2,
  "az-unused-definition": JS_FUNCTION,
  "az-version-policy": JS_FUNCTION,
  "ratelimit-headers": "filters on @property.match() (the path) with a JS regex; Tier 3, or { type: Response } without the path exclusion",
  "properties-must-include-examples": JS_FUNCTION,
  "headers-must-include-examples": JS_FUNCTION,
  "endpoint-ref-must-be-file": "matches $ref members of path items; translatable as $.paths.*['$ref'] + pattern, omitted (DO's split-file layout only)",
  "common-responses-unauthorized": "excludes paths by @property.match(); needs a filter on an ancestor key (Tier 3)",
  "common-responses-not-found": "selects by the path containing a parameter (@property.match on an ancestor key); Tier 3",
  "array-properties-must-have-items-with-type": JS_FUNCTION,
  "array-params-must-have-items-with-type": JS_FUNCTION,
  "operationid-must-follow-new-naming-conventions": JS_FUNCTION,
  "parameter-key-must-be-snake-cased": "same as schema-key-must-be-snake-cased (translated) for components.parameters",
  "example-key-must-be-snake-cased": "same as schema-key-must-be-snake-cased (translated) for components.examples",
  "response-key-must-be-snake-cased": "same as schema-key-must-be-snake-cased (translated) for components.responses",
  "schema-properties-must-have-type": JS_FUNCTION,
  "oas3-operation-security-scopes-defined": "schema function with a schema that compares against components (cross-reference); Tier 3",
};

async function loadTranslated() {
  const text = await readFile(FIXTURE, "utf8");
  const parsed = parseYaml(text, FIXTURE.href);
  const root = parsed.doc!.root;
  const rulesNode = root.kind === "object" ? root.entries.find((e) => e.key === "rules")!.value : root;
  return compileRules(rulesNode, { baseUri: FIXTURE.href, formats: ["openapi"] });
}

/** Rule IDs defined (not just re-severitied) in a Spectral ruleset file. */
async function spectralRuleIds(path: string): Promise<string[]> {
  const text = await readFile(new URL(path, ROOT), "utf8");
  const doc = parseYaml(text, path).doc!;
  const rules = doc.root.kind === "object" ? doc.root.entries.find((e) => e.key === "rules")?.value : undefined;
  if (rules?.kind !== "object") return [];
  return rules.entries.filter((e) => e.value.kind === "object").map((e) => e.key);
}

describe("custom rules: real Spectral rulesets", () => {
  it("every vendored rule is translated or explained", async () => {
    const { rules, errors } = await loadTranslated();
    assert.deepEqual(errors.map((e) => e.message), []);
    const translatedSources = new Set(rules.map((r) => r.meta.docs.split("#")[1]));
    const unaccounted: string[] = [];
    let total = 0;
    for (const path of Object.values(RULESETS)) {
      for (const id of await spectralRuleIds(path)) {
        total++;
        if (!translatedSources.has(id) && NOT_TIER1[id] === undefined) unaccounted.push(`${path}#${id}`);
      }
    }
    assert.deepEqual(unaccounted, []);
    const jsOnly = Object.values(NOT_TIER1).filter((r) => r === JS_FUNCTION).length;
    const oas2 = Object.values(NOT_TIER1).filter((r) => r === OAS2).length;
    // Recorded for the report: translated / Tier 3 / Swagger 2 / other.
    console.log(`rulesets: ${total} rules · ${rules.length} Tier 1 · ${jsOnly} need Tier 3 (JS functions) · ${oas2} Swagger 2.0 only · ${Object.keys(NOT_TIER1).length - jsOnly - oas2} other`);
    assert.ok(rules.length >= 30);
  });

  it("runs the translated rules on the Petstore-style fixture with expected findings", async () => {
    const { rules } = await loadTranslated();
    const res = await check([{ id: "shop", entry: new URL("./fixtures/custom/api.yaml", import.meta.url).href }], {
      host: fileHost,
      packs: [openapiPack],
      rules,
    });
    const ids = new Set(res.issues.map((i) => i.ruleId));
    for (const expected of ["adidas/paths-kebab-case", "azure/path-case-convention", "azure/default-response", "do/common-responses-server-error", "azure/version-convention"]) {
      assert.ok(ids.has(expected), `${expected} fires`);
    }
    assert.equal(res.issues.filter((i) => i.ruleId === "apiward/rule-crashed").length, 0);
  });

  const github = new URL("bench/specs/github.json", ROOT);
  it("adds < 300 ms for 20+ Tier 1 rules on the GitHub spec", { skip: !existsSync(github) && "run npm run bench:fetch" }, async () => {
    const { rules } = await loadTranslated();
    const api = [{ id: "github", entry: github.href }];
    const opts = { host: fileHost, packs: [openapiPack] };
    await check(api, opts); // warm up (parse caches are per run, JIT is not)
    const time = async (r: typeof rules) => {
      const runs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        const res = await check(api, { ...opts, rules: r });
        runs.push(performance.now() - t);
        if (r.length > 0) assert.equal(res.issues.filter((x) => x.ruleId === "apiward/rule-crashed").length, 0);
      }
      return runs.sort((a, b) => a - b)[1]!;
    };
    // The two "every property" Azure rules flag ~52k properties in this spec; their
    // cost is per issue (reporting), measured separately below.
    const FLOOD = new Set(["azure/property-description", "azure/property-names-convention"]);
    const twenty = rules.filter((r) => !FLOOD.has(r.meta.id)).slice(0, 20);
    const base = await time([]);
    const withTwenty = await time(twenty);
    const withAll = await time(rules);
    const res = await check(api, { ...opts, rules });
    const counts = new Map<string, number>();
    for (const i of res.issues) if (!i.ruleId.startsWith("oas")) counts.set(i.ruleId, (counts.get(i.ruleId) ?? 0) + 1);
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    console.log(`github: base ${base.toFixed(0)} ms; 20 rules +${(withTwenty - base).toFixed(0)} ms; all ${rules.length} rules +${(withAll - base).toFixed(0)} ms for ${total} findings`);
    console.log(`github findings: ${[...counts].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(", ")}`);
    assert.ok(withTwenty - base < 300, `20 rules added ${withTwenty - base} ms`);
  });
});
