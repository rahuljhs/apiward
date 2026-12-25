import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileRules, parseJsonPath, parseYaml, queryJsonPath, toValue } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { BUILT_IN } from "../../format-openapi/src/spectral/builtin.ts";
import { convertFile as convertRuleset } from "../src/spectral.ts";
import { translatePath, Unsupported } from "../../format-openapi/src/spectral/jsonpath.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const VENDOR = fileURLToPath(new URL("../../../vendor/", import.meta.url));
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })));

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "apiward-spectral-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const path = (s: string) => {
  const t = translatePath(s);
  const parsed = parseJsonPath(t.path);
  assert.ok(!("error" in parsed), `${t.path}: ${"error" in parsed ? parsed.error.message : ""}`);
  return t.path + (t.keys ? "~" : "");
};

describe("import spectral: selectors", () => {
  const cases: [string, string][] = [
    ["$.paths.*.*", "$.paths[*][*]"],
    ["$.paths[*][get,put]", "$.paths[*]['get', 'put']"],
    ["$..x-internal", "$..['x-internal']"],
    ["$.paths[*].get.responses.202", "$.paths[*].get.responses['202']"],
    ["$.paths[*]~", "$.paths[*]~"],
    ["$.paths[*].put^~", "$.paths[?@.put]~"],
    // JSONPath-Plus reads .[ as ..[ (checked with Spectral 6.17)
    ["$.paths.[*].requestBody", "$.paths..[*].requestBody"],
    ["$.paths[*].responses[?(@property == '202')]^", "$.paths[*][?key(@) == 'responses' && @[?key(@) == '202']]"],
    ["$..parameters[?(@ && @.in == 'query')]", "$..parameters[?@.in == 'query']"],
    ["$..[?(@.deprecated)]", "$..[?@.deprecated == true]"],
    ["$..[?(@.type === 'array' && !@.maxItems)]", "$..[?@.type == 'array' && !(@.maxItems && @.maxItems != false && @.maxItems != null && @.maxItems != '' && @.maxItems != 0)]"],
    ["$..[?(@.items === undefined)]", "$..[?!@.items]"],
    ["$.paths[?(!@property.match(/^\\/v2\\//))]", "$.paths[?!match(key(@), '/v2/.*')]"],
    ["$.paths[?(@property.match(/\\d+$/))]", "$.paths[?match(key(@), '.*[0-9]+')]"],
    ["$..content[?(@property.indexOf('json') === -1)]", "$..content[?!search(key(@), 'json')]"],
    ["$..[?(@.enum && @.enum.length > 3)]", "$..[?@.enum && length(@.enum) > 3]"],
    ["$..[?(@object() && @.x)]", "$..[?type(@) == 'object' && @.x && @.x != false && @.x != null && @.x != '' && @.x != 0]"],
    ["$..[?((@.a == 1 || @.b == 2) && @.c == 3)]", "$..[?(@.a == 1 || @.b == 2) && @.c == 3]"],
  ];
  for (const [from, to] of cases) it(from, () => assert.equal(path(from), to));

  it("compares names with numbers as status codes", () => {
    const doc = parseYaml('{ "200": a, "404": b, "503": c, "4XX": d, default: e }', "file:///x").doc!;
    const keys = (s: string) => queryJsonPath(path(s), doc.root).map((m) => m.path[0]);
    assert.deepEqual(keys("$[?(@property >= 400)]"), ["404", "503"]);
    assert.deepEqual(keys("$[?(@property >= 400 && @property < 500)]"), ["404"]);
    assert.deepEqual(keys("$[?(@property == 200)]"), ["200"]);
    assert.deepEqual(keys("$[?(@property != 200)]"), ["404", "503", "4XX", "default"]);
  });

  for (const bad of ["$.paths[?(@path.match(/x/))]", "$..[?(@parentProperty == 'x')]", "$.x[(@.length-1)]", "$..[?(@property.match(/a(?=b)/))]", "$..[?(@property.match(/a|^b$/i))]", "$..[?(Object.keys(@).length)]", "$^", "paths"]) {
    it(`refuses ${bad}`, () => assert.throws(() => translatePath(bad), Unsupported));
  }
});

describe("import spectral: rulesets", () => {
  const recommendedRules = openapiPack.recommended!("3.1.0").map((r) => r.meta.id);
  const convert = (files: Record<string, string>) => convertRuleset(join(project(files), Object.keys(files)[0]!), { namespace: "acme", recommendedRules });
  const reasons = (c: ReturnType<typeof convert>) => Object.fromEntries(c.skipped.map((s) => [s.rule, s.reason]));

  it("turns typed-enum into both rules that do this, with its severity", () => {
    const c = convert({ "r.yaml": "extends: [[spectral:oas, off]]\nrules: { typed-enum: error }\n" });
    assert.deepEqual(["enum-values-valid", "schema-satisfiable"].map((r) => c.rules.get(`apiward/${r}`)), ["error", "error"]);
    assert.ok(c.builtIn.includes("typed-enum"));
  });

  it("every real rule is converted or has a reason", () => {
    const counts: Record<string, number> = {};
    for (const [name, file] of Object.entries({ adidas: "rulesets-adidas/adidas-spectral.yaml", azure: "rulesets-azure/spectral.yaml", digitalocean: "rulesets-digitalocean/ruleset.yml" })) {
      const c = convertRuleset(join(VENDOR, file), { namespace: "x", recommendedRules });
      counts[name] = new Set(c.converted.values()).size;
      const { rules } = toValue(parseYaml(readFileSync(join(VENDOR, file), "utf8"), file).doc!.root) as { rules: Record<string, unknown> };
      const own = Object.keys(rules).filter((r) => typeof rules[r] === "object");
      const known = new Set([...c.converted.values(), ...c.skipped.map((s) => s.rule)]);
      assert.deepEqual(own.filter((r) => !known.has(r)), []);
    }
    assert.deepEqual(counts, { adidas: 14, azure: 39, digitalocean: 10 });
  });

  it("every built-in mapping points to a rule that exists, and every definition compiles", () => {
    const compliance = new Set(openapiPack.compliance("3.1.0").map((r) => r.meta.id.split("/")[1]));
    for (const [name, b] of Object.entries(BUILT_IN)) {
      for (const rule of [b.recommended ?? []].flat()) assert.ok(recommendedRules.includes(`apiward/${rule}`), name);
      if (b.compliance !== undefined) assert.ok(compliance.has(b.compliance), name);
      if (b.definition !== undefined) assert.deepEqual(compileRules({ "x/y": b.definition }, { baseUri: "file:///x" }).errors, [], name);
    }
  });

  it("keeps Spectral's choice of built-in rules", () => {
    const c = convert({ "r.yaml": "extends: spectral:oas\nrules:\n  info-contact: off\n  tag-description: true\n  oas3-schema: off\n  operation-tags: error\n" });
    assert.equal(c.rules.get("apiward/info-contact"), "off");
    assert.equal(c.rules.get("apiward/operation-tags"), "error");
    assert.equal(c.rules.get("apiward/security-defined"), "off"); // Spectral has no such rule
    assert.ok(c.rules.has("acme/tag-description"));
    assert.ok(!c.rules.has("acme/license-url"));
    assert.match(c.notes.join(), /oas3-schema is off.*always runs/);
    const off = convert({ "r.yaml": "extends: [[spectral:oas, off]]\nrules:\n  a: { given: $, then: { function: truthy } }\n" });
    assert.equal(off.recommended, false);
    assert.deepEqual([...off.rules.keys()], ["acme/a"]);
  });

  it("follows local rulesets, aliases and severities", () => {
    const c = convert({
      "main.yaml": 'extends: [[./base.yaml, all]]\nrules:\n  one: hint\n  two: off\n  gone: warn\n',
      "base.yaml":
        'aliases: { Op: ["$.paths[*][get,post]"], Sum: ["#Op.summary"] }\nrules:\n  one: { given: "#Sum", severity: 0, then: { function: truthy } }\n  two: { given: $, then: { function: truthy } }\n  three: { given: $, recommended: false, then: { function: truthy } }\n',
    });
    const one = c.rules.get("acme/one") as { given: string; severity: string };
    assert.equal(one.given, "$.paths[*]['get', 'post'].summary");
    assert.equal(one.severity, "hint");
    assert.equal((c.rules.get("acme/two") as { severity: string }).severity, "off");
    assert.equal((c.rules.get("acme/three") as { severity: string }).severity, "warn");
    assert.match(reasons(c)["gone"]!, /wasn't imported/);
  });

  it("turns @key into a selector, and says why a rule can't be converted", () => {
    const c = convert({
      "r.yaml": `functions: [mine]
extends: ["@acme/rules"]
overrides: [{ files: ["a.yaml"], rules: {} }]
rules:
  keys: { given: $.paths, then: { field: "@key", function: pattern, functionOptions: { match: "^/" } } }
  both: { given: $.info, then: [{ field: "@key", function: casing, functionOptions: { type: camel } }, { field: title, function: truthy }] }
  js: { given: $, then: { function: mine } }
  two: { given: $, formats: [oas2], then: { function: truthy } }
  three: { given: $, formats: [oas3.0, oas3_1], then: { function: truthy } }
  any: { given: $, formats: [oas2, oas3], then: { function: truthy } }
  async: { given: $, formats: [asyncapi2], then: { function: truthy } }
  remote: { given: $, then: { function: schema, functionOptions: { schema: { $ref: "https://example.com/s.json" } } } }
  tuple: { given: $, then: { function: schema, functionOptions: { schema: { items: [{}] } } } }
  wrong: { given: $, then: { function: casing, functionOptions: { type: nope } } }
`,
    });
    assert.equal((c.rules.get("acme/keys") as { given: string }).given, "$.paths[*]~");
    assert.ok(c.rules.has("acme/both") && c.rules.has("acme/both-keys"));
    const r = reasons(c);
    assert.match(r["js"]!, /JavaScript function mine/);
    const versions = (name: string) => (c.rules.get(`acme/${name}`) as { versions?: string[] }).versions;
    assert.deepEqual([versions("two"), versions("three"), versions("any")], [["2.0"], ["3.0", "3.1"], undefined]);
    assert.match(r["async"]!, /asyncapi2/);
    assert.match(r["remote"]!, /example\.com/);
    assert.match(r["tuple"]!, /prefixItems/);
    assert.match(r["wrong"]!, /"type" must be one of/);
    assert.match(r["extends: @acme/rules"]!, /not downloaded/);
    assert.match(r["overrides"]!, /1 entry/);
  });
});

describe("import spectral: command", () => {
  const ruleset = `extends: [[spectral:oas, off]]
rules:
  op-summary: { message: "{{property}} {{error}}", given: "$.paths[*][get,post]", severity: error, then: { field: summary, function: truthy } }
  error-body: { given: "$.paths[*][*].responses[?(@property >= 400)]", severity: error, message: "errors need a problem body", then: { field: content, function: schema, functionOptions: { schema: { type: object, required: [application/problem+json], properties: { application/problem+json: { type: object, properties: { schema: { type: object, required: [title] } } } } } } } }
`;
  // Split over files: the rules must see through $ref, as Spectral does
  const files = {
    ".spectral.yaml": ruleset,
    "api/openapi.yaml": 'openapi: 3.0.3\ninfo: { title: T, version: "1" }\npaths:\n  /a: { $ref: paths/a.yaml }\n',
    "api/paths/a.yaml":
      'get:\n  responses:\n    "200": { description: ok }\n    "400": { $ref: ../shared.yaml#/Bad }\npost:\n  summary: s\n  responses:\n    "400": { $ref: ../shared.yaml#/Bad }\n    "500": { description: no body }\n',
    "api/shared.yaml": "Bad:\n  description: bad\n  content:\n    application/problem+json:\n      schema: { $ref: '#/Problem' }\nProblem:\n  type: object\n",
  };

  it("writes a pack and a config, and the rules find the same problems as Spectral", () => {
    const dir = project(files);
    const r = cli(dir, "import", "spectral", "--namespace", "acme");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /2 rules converted[\s\S]*Wrote \.apiward\.yaml with 1 API/);
    const check = cli(dir, "check", "--format", "json");
    assert.equal(check.code, 1, check.err + check.out);
    const issues = (JSON.parse(check.out) as { issues: { ruleId: string; location: { uri: string; pointer: string } }[] }).issues;
    assert.deepEqual(
      issues.filter((i) => i.ruleId.startsWith("acme/")).map((i) => `${i.ruleId} ${i.location.uri.split("/api/")[1]}#${i.location.pointer}`).sort(),
      ["acme/error-body paths/a.yaml#/post/responses/500", "acme/error-body shared.yaml#/Problem", "acme/op-summary paths/a.yaml#/get"],
    );
  });

  it("never edits an existing config or overwrites a pack without --force", () => {
    const dir = project({ ...files, ".apiward.yaml": "# mine\napis:\n  a: { entry: api/openapi.yaml }\n" });
    const r = cli(dir, "import", "spectral");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /add the pack to extends: in \.apiward\.yaml[\s\S]*- \.\/spectral-rules/);
    assert.match(readFileSync(join(dir, ".apiward.yaml"), "utf8"), /^# mine/);
    const again = cli(dir, "import", "spectral");
    assert.equal(again.code, 3);
    assert.match(again.err, /already exists/);
    assert.equal(cli(dir, "import", "spectral", "--force").code, 0);
  });

  it("explains what it can't read", () => {
    const dir = project({ ".spectral.js": "throw new Error('must not run')", "bad.yaml": "rules: [", "a.yaml": "extends: ./a.yaml" });
    for (const [args, message] of [
      [[], /never runs a ruleset's code/],
      [["bad.yaml"], /bad\.yaml:\d+:\d+/],
      [["a.yaml"], /cycle/],
      [["none.yaml"], /not found/],
      [["a.yaml", "--namespace", "apiward"], /can't be used as a namespace/],
    ] as const) {
      const r = cli(dir, "import", "spectral", ...args);
      assert.equal(r.code, 3);
      assert.match(r.err, message);
    }
  });
});
