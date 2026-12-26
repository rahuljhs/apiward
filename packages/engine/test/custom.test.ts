import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { check, HostError, positionAt, type Host } from "../src/index.ts";
import { parseYaml } from "../src/syntax/yaml/index.ts";
import SLOW from "./fixtures/slow-patterns.json" with { type: "json" };
import { compileRules, runRuleTests, tier3Warnings, validateTier3Definition } from "../src/custom/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";
import { cpuTime } from "./cpu-time.ts";

const DIR = new URL("./fixtures/custom/", import.meta.url).href;
const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch {
      throw new HostError("not-found", uri);
    }
  },
};

function compile(rules: Record<string, unknown>) {
  const res = compileRules(rules, { baseUri: DIR, formats: ["openapi"] });
  assert.deepEqual(res.errors.map((e) => e.message), [], "no compile errors");
  return res.rules;
}

async function run(rules: Record<string, unknown>, file = "api.yaml") {
  const res = await check([{ id: "shop", entry: DIR + file }], { host: fileHost, packs: [openapiPack], rules: compile(rules), root: DIR });
  return res.issues.filter((i) => i.ruleId.startsWith("acme/")).map((i) => [i.ruleId, i.location.pointer, i.message]);
}

describe("custom rules: Tier 1", () => {
  it("selects keys with a trailing ~ and templates {{property}} and {{error}}", async () => {
    const issues = await run({
      "acme/kebab-paths": {
        category: "naming",
        given: "$.paths[*]~",
        then: { function: "casing", type: "kebab", separator: { char: "/", allowLeading: true } },
        message: "{{property}}: {{error}}",
      },
    });
    assert.deepEqual(issues, [["acme/kebab-paths", "/paths/~1Order_Items~1{itemId}", '/Order_Items/{itemId}: "/Order_Items/{itemId}" must be kebab case']]);
  });

  it("isn't kept busy by an expression that can be met in very many ways", async () => {
    const title = `a${"1".repeat(60)}!`;
    const text = JSON.stringify({ openapi: "3.1.0", info: { title, version: "1", [`x-${title}`]: 1, "x-a": "a".repeat(60) + "!" }, paths: { [`/${"a".repeat(60)}!`]: { get: { responses: {} } } } });
    const host: Host = { readText: async () => text };
    const found = async (rule: object) => {
      const start = cpuTime();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], rules: compile({ "acme/r": { message: "{{error}}", ...rule } }) });
      assert.ok(cpuTime() - start < 2000, JSON.stringify(rule));
      return issues.filter((i) => i.ruleId === "acme/r" || i.ruleId === "apiward/rule-crashed").map((i) => i.message);
    };
    const about = (then: object, given: unknown = "$.info") => found({ given, then });
    for (const type of ["camel", "pascal"]) assert.match((await about({ field: "title", function: "casing", type })).join(), /must be (camel|pascal) case$/);
    const a = "a".repeat(60) + "!";
    assert.deepEqual(await about({ field: "x-a", function: "pattern", match: SLOW.nested }), [`"${a}" must match the pattern "${SLOW.nested}"`]);
    assert.deepEqual(await about({ field: "x-a", function: "pattern", notMatch: `/${SLOW.nested}/i` }), []);
    assert.equal((await about({ function: "keys", pattern: SLOW.nested }, "$.paths")).length, 1);
    assert.deepEqual(await about({ function: "falsy" }, `$.info[?match(@, '${SLOW.nested.slice(1, -1)}')]`), []);
    assert.deepEqual(await about({ function: "falsy" }, { type: "PathItem", key: { match: `^/${SLOW.nested.slice(1)}` } }), []);

    // With a reference to a group, nobody can tell. The message of the rule would be false
    const unknown = `"${a}" can't be checked, because the regular expression /${SLOW.nestedReference}/ takes too long for it`;
    for (const key of ["match", "notMatch"]) assert.deepEqual(await found({ given: "$.info", then: { field: "x-a", function: "pattern", [key]: SLOW.nestedReference }, message: "Names must be short" }), [unknown]);
    assert.match((await about({ function: "truthy" }, { type: "PathItem", key: { match: `^/${SLOW.nestedReference.slice(1)}` } })).join(), /^Rule acme\/r crashed: what it selects can't be told, because the regular expression .* takes too long for "\/a+!"$/);
  });

  it("says when a schema takes too many steps, instead of checking for hours", async () => {
    const twice = (i: number) => ({ allOf: [{ $ref: `#/$defs/A${i + 1}` }, { $ref: `#/$defs/A${i + 1}` }] });
    const schema = { $ref: "#/$defs/A0", $defs: { ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`A${i}`, twice(i)])), A40: { type: "object" } } };
    const start = cpuTime();
    const issues = await run({ "acme/slow": { given: "$.info", then: { function: "schema", schema }, message: "{{error}}" } });
    assert.deepEqual(issues, [["acme/slow", "/info", "can't be checked completely, because the schema takes too many steps"]]);
    const other = await run({ "acme/slow": { given: "$.info", then: { function: "schema", schema }, message: "The info is wrong" } });
    assert.deepEqual(other, issues, "nothing is known to be wrong");
    assert.ok(cpuTime() - start < 3000);
  });

  it("can say how to fix what it finds", async () => {
    const rules = compile({ "acme/op-summary": { given: "$.paths[*][*]", then: { field: "summary", function: "truthy" }, message: "No summary", howToFix: "Add one." } });
    const { issues } = await check([{ id: "shop", entry: `${DIR}api.yaml` }], { host: fileHost, packs: [openapiPack], rules });
    assert.equal(issues.find((i) => i.ruleId === "acme/op-summary")?.howToFix, "Add one.");
  });

  it("applies field, follows $refs from the match, and reports missing fields at the parent", async () => {
    const issues = await run({
      "acme/op-summary": { given: "$.paths[*]['get','post']", then: { field: "summary", function: "truthy" }, message: "{{path}} needs a summary" },
      "acme/response-description": {
        given: "$.paths[*][*].responses[*]",
        then: { field: "description", function: "length", min: 1 },
        message: "Response description: {{error}}",
      },
    });
    assert.deepEqual(issues, [
      ["acme/op-summary", "/paths/~1orders/post", 'paths["/orders"].post.summary needs a summary'],
      ["acme/op-summary", "/paths/~1Order_Items~1{itemId}/get", 'paths["/Order_Items/{itemId}"].get.summary needs a summary'],
      ["acme/response-description", "/paths/~1Order_Items~1{itemId}/get/responses/200/description", "Response description: must have at least 1 character (has 0)"],
      ["acme/response-description", "/components/responses/Orders/description", "Response description: must have at least 1 character (has 0)"],
    ]);
  });

  it("semantic selectors follow $refs and filter by property and method", async () => {
    const issues = await run({
      "acme/snake-props": {
        given: { type: "Schema" },
        then: { field: "properties", function: "keys", pattern: "^[a-z]+([A-Z][a-z]+)*$" },
        message: "{{error}}",
      },
      "acme/query-camel": { given: { type: "Parameter", in: "query" }, then: { field: "name", function: "casing", type: "camel" }, message: "{{error}}" },
      "acme/get-has-description": { given: { type: "Operation", method: "get" }, then: { field: "description", function: "defined" }, message: "GET needs a description" },
    });
    assert.deepEqual(issues, [
      ["acme/get-has-description", "/paths/~1orders/get", "GET needs a description"],
      ["acme/query-camel", "/paths/~1orders/get/parameters/0/name", '"page_size" must be camel case'],
      ["acme/snake-props", "/components/schemas/Order/properties/total_amount", 'key "total_amount" must match ^[a-z]+([A-Z][a-z]+)*$'],
    ]);
  });

  it("unique reports repeats across the selection; xor, enumeration, schema, refTarget work", async () => {
    const issues = await run({
      "acme/op-id-unique": { given: "$.paths[*][*].operationId", then: { function: "unique" }, message: "operationId {{value}} {{error}}" },
      "acme/info": {
        given: "$.info",
        then: [
          { field: "title", function: "enumeration", values: ["Orders"] },
          { function: "schema", schema: { required: ["contact"] } },
        ],
        message: "info: {{error}}",
      },
      "acme/refs": { given: "$..schema", resolved: false, then: { function: "refTarget", allow: ["#/components/parameters/"] }, message: "{{error}}" },
    });
    assert.deepEqual(issues, [
      ["acme/info", "/info", 'info: missing required property "contact"'],
      ["acme/info", "/info/title", 'info: "Shop" must be one of: "Orders"'],
      ["acme/refs", "/paths/~1orders/post/requestBody/content/application~1json/schema", '$ref "#/components/schemas/Order" must point into #/components/parameters/'],
      ["acme/op-id-unique", "/paths/~1Order_Items~1{itemId}/get/operationId", 'operationId listOrders "listOrders" is not unique'],
    ]);
  });

  it("severity per context and formats are respected", async () => {
    const rules = compile({
      "acme/title": { severity: { dev: "off", ci: "error" }, given: "$.info", then: { field: "title", function: "falsy" }, message: "x" },
      "acme/graphql-only": { formats: ["openapi"], given: "$.info", then: { function: "falsy" }, message: "y" },
    });
    const dev = await check([{ id: "a", entry: DIR + "api.yaml" }], { host: fileHost, packs: [openapiPack], rules, context: "dev" });
    const ci = await check([{ id: "a", entry: DIR + "api.yaml" }], { host: fileHost, packs: [openapiPack], rules, context: "ci" });
    assert.deepEqual(dev.issues.filter((i) => i.ruleId === "acme/title").length, 0);
    assert.deepEqual(ci.issues.filter((i) => i.ruleId === "acme/title").map((i) => i.severity), ["error"]);
  });
});

describe("custom rules: compiling definitions", () => {
  it("splits overrides from rules and explains every problem, with positions from the config node", async () => {
    const text = await readFile(new URL("config.yaml", DIR), "utf8");
    const parsed = parseYaml(text, DIR + "config.yaml");
    const rulesNode = parsed.doc!.root.kind === "object" ? parsed.doc!.root.entries[0]!.value : undefined;
    const res = compileRules(rulesNode!, { baseUri: DIR + "config.yaml" });
    assert.deepEqual(res.rules.map((r) => r.meta.id), ["acme/kebab-paths"]);
    assert.deepEqual([...res.overrides], [["apiward/operation-description", { dev: "info", ci: "warn" }]]);
    const msgs = res.errors.map((e) => [e.pointer.join("/"), e.message]);
    assert.equal(msgs.length, 4, JSON.stringify(msgs, null, 1));
    assert.match(msgs[0]![1]!, /@property is a JSONPath-Plus extension/);
    assert.match(msgs[1]![1]!, /unknown function "nope"; built-in functions are: truthy/);
    assert.match(msgs[2]![1]!, /missing "message"/);
    assert.match(msgs[3]![1]!, /oas3.1\/path-params-declared: spec-compliance rules can't be turned off/);
    const fnErr = res.errors[1]!;
    assert.deepEqual(fnErr.pointer, ["rules", "acme/broken", "then", "function"]);
    assert.equal(positionAt(parsed.doc!, fnErr.node!.range.start).line, 13);
  });

  it("rejects reserved namespaces, bad severities, bad regexes and Tier 2 fields", () => {
    const res = compileRules(
      {
        "apiward/mine": { given: "$", then: { function: "truthy" }, message: "m" },
        "acme/a": { given: "$", then: { function: "pattern", match: "([" }, message: "m", severity: "loud" },
        "acme/b": { given: "$", assert: "x == 1", then: { function: "truthy" }, message: "m" },
        "acme/c": { given: "$.x~.y", then: { function: "truthy" }, message: "m" },
      },
      { baseUri: DIR },
    );
    const text = res.errors.map((e) => e.message).join("\n");
    assert.match(text, /"apiward\/" namespace is reserved/);
    assert.match(text, /"match" is not a valid regular expression/);
    assert.match(text, /severity must be one of/);
    assert.match(text, /Tier 2 expressions \("assert"\)/);
    assert.match(text, /"~" is only allowed at the end/);
    assert.equal(res.rules.length, 0);
  });
});

describe("custom rules: rule tests", () => {
  it("runs pass and fail fixtures and explains mismatches", async () => {
    const res = compileRules(
      {
        "acme/kebab-paths": {
          given: "$.paths[*]~",
          then: { function: "casing", type: "kebab", separator: { char: "/", allowLeading: true } },
          message: "{{property}} is not kebab-case",
          tests: { pass: ["good.yaml"], fail: [{ file: "bad.yaml", expect: [{ pointer: "/paths/~1Orders_Old" }] }] },
        },
        "acme/wrong-expectation": {
          given: "$.paths[*]~",
          then: { function: "casing", type: "kebab", separator: { char: "/", allowLeading: true } },
          message: "{{property}} is not kebab-case",
          tests: { pass: ["bad.yaml"], fail: [{ file: "bad.yaml", expect: [{ pointer: "/paths/~1orders" }] }] },
        },
      },
      { baseUri: DIR + "config.yaml" },
    );
    const [ok, wrong] = await Promise.all(res.rules.map((r) => runRuleTests(r, { host: fileHost, packs: [openapiPack] })));
    assert.equal(ok!.ok, true, JSON.stringify(ok));
    assert.equal(wrong!.ok, false);
    assert.deepEqual(wrong!.cases.map((c) => c.problems), [
      ["unexpected issue at /paths/~1Orders_Old: /Orders_Old is not kebab-case"],
      ["expected an issue at /paths/~1orders, got none there", "unexpected issue at /paths/~1Orders_Old: /Orders_Old is not kebab-case"],
    ]);
  });
});

describe("custom rules: patterns in a JSONPath", () => {
  const rule = (given: unknown, field?: string) => ({ "acme/a": { given, then: { function: "truthy", ...(field === undefined ? {} : { field }) }, message: "M" } });
  const compiled = (...args: Parameters<typeof rule>) => {
    const { rules, errors, warnings } = compileRules(rule(...args), { baseUri: DIR });
    return [rules.length, errors.map((e) => [e.pointer.join("/"), e.message]), warnings.map((w) => [w.pointer.join("/"), w.message])] as const;
  };
  it("refuses one that can never match, in given and in field", () => {
    const [rules, errors, warnings] = compiled("$..properties[?search(key(@), '\\\\w+')]");
    assert.deepEqual([rules, errors.length, warnings], [0, 1, []]);
    assert.equal(errors[0]![0], "rules/acme/a/given");
    assert.match(errors[0]![1]!, /^acme\/a: "\$\.\.properties.*search\(\) can never match with the pattern '\\w\+': it isn't a valid I-Regexp/);
    assert.match(compiled("$", "$.a[?match(@, '(?i)a')]")[1][0]![1]!, /^acme\/a: then|"field": match\(\) can never match/);
  });
  it("warns about anchors, and the rule still works", () => {
    const [rules, errors, warnings] = compiled(["$.info", "$..properties[?search(key(@), '^am')]"]);
    assert.deepEqual([rules, errors, warnings.length], [1, [], 1]);
    assert.equal(warnings[0]![0], "rules/acme/a/given");
    assert.match(warnings[0]![1]!, /"\^" in the pattern '\^am' is an ordinary character here.*match\(key\(@\), 'am\.\*'\)/);
    assert.equal(compiled("$", "$.a[?match(@, 'a$')]")[2][0]![0], "rules/acme/a/then/field");
    assert.deepEqual(compiled("$..properties[?match(key(@), 'am.*')]"), [1, [], []]);
  });
  it("says the same about rules in TypeScript", () => {
    const definition = (given: unknown) => ({ id: "acme/a", given });
    assert.match(validateTier3Definition(definition("$[?match(@, '\\\\d')]")) ?? "", /can never match/);
    assert.equal(validateTier3Definition(definition("$[?match(@, '^a')]")), undefined);
    assert.match(tier3Warnings(definition("$[?match(@, '^a')]")).join(), /^acme\/a: .*ordinary character/);
    assert.deepEqual(tier3Warnings(definition({ type: "Operation" })), []);
  });
});
