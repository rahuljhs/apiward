import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { FormatPack, Rule } from "@apiward/engine";
import { explainApis } from "../src/explain-api.ts";
import { failedRules, gateFor } from "../src/gate.ts";
import { readConfig } from "../src/project.ts";
import { checkViews, host, packs, prepare } from "../src/runner.ts";
import { sandboxUnsupported } from "../src/sandbox/index.ts";

/** `apiward explain --api`: it must say what `check` does, and not what it should do. */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-explain-api-")));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
type Json = any;

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(temp, "p-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const run = (dir: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const json = (dir: string, ...args: string[]): Json => JSON.parse(run(dir, "explain", "--format", "json", ...args).out);

const CONFIG = `extends: [apiward:recommended, apiward:agents, ./standards]
rules:
  apiward/operation-description: { severity: { dev: info, ci: error } }
  apiward/error-responses: off
  oas3.0/path-params-declared: error
  traffic/not-covered: warn
  acme/title: warn
  acme/version: { message: No version, given: $, then: { field: info.version, function: truthy } }
gate: { mandatory: [specification, acme/*, traffic/*, breaking-changes] }
rulesets:
  gateway:
    extends: [apiward:kong]
    rules:
      acme/limit: { message: No limit, severity: error, given: $, then: { field: x-limit, function: truthy } }
    gate: { mandatory: [kong/*, acme/limit] }
  loose: {}
apis:
  orders:
    entry: specs/orders.yaml
    tools: { maxCharacters: 1 }
    rules:
      acme/title: hint
      other/off-here: off
      acme/own: { message: No contact, given: $, then: { field: info.contact, function: truthy } }
  gateway: { entry: specs/orders.yaml, ruleset: gateway }
  loose: { entry: specs/orders.yaml, ruleset: loose }
  shop: { files: ["schema/*.graphql"] }
  old: { entry: specs/old.yaml }
`;
const PACK = `name: acme-rules
version: 1.2.0
rules:
  acme/title: { message: No title, severity: error, given: $, then: { field: info.title, function: truthy } }
  other/off-here: { message: No title, severity: error, given: $, then: { field: info.title, function: truthy } }
  acme/types: { message: No types, severity: error, formats: [graphql], given: $, then: { field: a, function: truthy } }
  acme/only-31: { message: No title, versions: ["3.1"], formats: [openapi], given: $, then: { field: info.title, function: truthy } }
  apiward/operation-tags: info
`;
const SPEC = 'openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: { /a: { get: { operationId: list_a, responses: { "200": { description: OK } } } } }\n';
const FILES = {
  ".apiward.yaml": CONFIG,
  "standards/apiward-pack.yaml": PACK,
  "specs/orders.yaml": SPEC,
  "specs/old.yaml": SPEC.replace("3.1.0", "3.0.3"),
  "schema/a.graphql": "type Query { a: Int }\n",
};
const APIS = ["orders", "gateway", "loose", "shop", "old"];

/** Each rule reports once when it runs, so the result of a real check has all of them with their severities. */
async function whatRuns(dir: string, context: string) {
  let n = 0;
  const reporting = (rule: Rule): Rule => ({
    ...rule,
    create: (ctx) => ({
      visit: {},
      end: () => {
        const doc = ctx.graph.entry ?? ctx.graph.roots?.[0];
        assert.ok(doc);
        ctx.reportAt(doc, [], doc.root, `ran ${n++}`);
      },
    }),
  });
  const change = (rules: readonly Rule[] | undefined) => rules?.forEach((r) => Object.assign(r, { create: reporting(r).create }));
  const before = packs.map((p) => ({ ...p }));
  for (const p of packs) {
    const { compliance, recommended, optional } = p;
    const changed: Partial<FormatPack> = {
      compliance: (v) => compliance(v).map(reporting),
      ...(recommended ? { recommended: (v: string) => recommended(v).map(reporting) } : {}),
      ...(optional ? { optional: Object.fromEntries(Object.entries(optional).map(([name, rules]) => [name, (v: string) => rules(v).map(reporting)])) } : {}),
    };
    Object.assign(p, changed);
  }
  try {
    const config = await readConfig(join(dir, ".apiward.yaml"));
    const views = await prepare(config, [], { readOnly: true });
    for (const v of views) for (const api of v.run.apis) change(api.rules);
    const result = await checkViews(views, { host, context, order: config.apis.map((a) => a.id) }, (_, rules) => change(rules));
    return new Map(
      result.apis.map((a) => {
        const gate = gateFor(config, a.api);
        const issues = a.issues.filter((i) => i.message.startsWith("ran ") || i.ruleId === "apiward/tools-limit");
        return [a.api, { rules: issues.map((i) => `${i.ruleId} ${i.severity}`).sort(), mandatory: gate && failedRules(issues, gate).map((f) => f.rule).sort() }];
      }),
    );
  } finally {
    packs.forEach((p, i) => Object.assign(p, before[i]));
  }
}

describe("apiward explain --api", () => {
  const dir = project(FILES);

  for (const context of ["dev", "ci"]) {
    it(`lists the rules that check runs, with their severities and what is mandatory (${context})`, async () => {
      const files = sandboxUnsupported() !== undefined ? FILES : {
        ...FILES,
        ".apiward.yaml": CONFIG.replace("rules:\n", "rules:\n  acme/code: { module: ./rules/code.ts }\n"),
        "rules/code.ts": 'export default { id: "acme/code", why: "Because.", message: "x", given: { type: "Info" }, check: () => {} };\n',
      };
      const here = project(files);
      const { report, code } = await explainApis(await readConfig(join(here, ".apiward.yaml")), { names: APIS, format: "json", context, all: false });
      assert.equal(code, 0);
      const said = JSON.parse(report) as Json;
      const real = await whatRuns(here, context);
      assert.deepEqual(said.apis.map((a: Json) => a.api), APIS);
      for (const a of said.apis) {
        const checked = real.get(a.api);
        assert.ok(checked !== undefined && checked.rules.length > 10, a.api);
        assert.deepEqual(a.rules.map((r: Json) => `${r.id} ${r.severity}`).sort(), checked.rules, a.api);
        const mandatory = a.rules.filter((r: Json) => r.mandatory === true).map((r: Json) => r.id);
        assert.deepEqual(a.gate === null ? undefined : mandatory, checked.mandatory, a.api);
        if (a.gate !== null) assert.deepEqual([...new Set(a.gate.mandatory.filter((m: Json) => m.checkedBy === "check").flatMap((m: Json) => m.rules))].sort(), mandatory, a.api);
      }
    });
  }

  it("says where a severity and the rule itself come from", () => {
    const [orders] = json(dir, "--api", "orders").apis;
    const rule = (id: string) => [...orders.rules, ...orders.off].find((r: Json) => r.id === id);
    const line = (text: string) => CONFIG.split("\n").findIndex((l) => l.includes(text)) + 1;
    const pack = { kind: "pack", name: "acme-rules", file: "standards/apiward-pack.yaml" };
    // Set by the pack, then the project, then the API
    assert.deepEqual([rule("acme/title").severity, rule("acme/title").from, rule("acme/title").severityFrom], ["hint", pack, { kind: "api", file: ".apiward.yaml", line: line("acme/title: hint") }]);
    assert.deepEqual([rule("other/off-here").severity, rule("other/off-here").from], ["off", pack]);
    assert.deepEqual(rule("apiward/error-responses").severityFrom, { kind: "config", file: ".apiward.yaml", line: line("error-responses") });
    assert.deepEqual(rule("apiward/operation-description").byContext, { dev: "info", ci: "error" });
    assert.deepEqual(rule("apiward/operation-description").from, { kind: "built-in", name: "apiward:recommended" });
    assert.deepEqual(rule("apiward/operation-tags").severityFrom, { ...pack, line: 8 });
    assert.deepEqual([rule("acme/own").from, rule("acme/own").severityFrom], [{ kind: "api", file: ".apiward.yaml", line: line("acme/own") }, { kind: "rule" }]);
    assert.equal(rule("apiward/tools-limit").from.kind, "tools-limit");
    assert.equal(rule("oas3.1/path-params-declared").locked, true);
  });

  it("says what isn't for the format, and what a gate needs from other commands", () => {
    const { apis, notes } = json(dir, "--api", "shop", "--api", "orders");
    const [shop, orders] = apis;
    assert.deepEqual([shop.format, shop.files, shop.ruleset], ["graphql", ["schema/a.graphql"], null]);
    assert.deepEqual(orders.notApplicable, [
      { id: "acme/types", why: "format", needs: ["graphql"] },
      { id: "oas3.0/path-params-declared", why: "version", needs: ["3.0"] },
      { id: "traffic/not-covered", why: "verify", needs: ["apiward verify"] },
    ]);
    assert.deepEqual(shop.notApplicable.find((r: Json) => r.id === "oas3.0/path-params-declared"), { id: "oas3.0/path-params-declared", why: "format", needs: ["openapi"] });
    const entry = (api: Json, name: string) => api.gate.mandatory.find((m: Json) => m.entry === name);
    assert.deepEqual([entry(orders, "traffic/*").checkedBy, entry(orders, "traffic/*").applies, entry(shop, "traffic/*").applies, entry(orders, "breaking-changes").checkedBy], ["verify", true, false, "diff"]);
    assert.ok(entry(orders, "traffic/*").rules.includes("traffic/body-valid"));
    assert.deepEqual(notes, []);
    // A limit for tools and rules for traffic do nothing for a format that has neither, whatever is set
    const none = project({ ...FILES, ".apiward.yaml": "rules: { apiward/tools-limit: warn, traffic/not-covered: warn }\napis: { shop: { files: [schema/a.graphql], tools: { maxCharacters: 100 } } }\n" });
    const without = json(none, "--api", "shop").apis[0].notApplicable;
    for (const [id, part] of [["apiward/tools-limit", "tools"], ["traffic/not-covered", "traffic"]] as const) {
      const able = packs.filter((p) => p[part] !== undefined).map((p) => p.id);
      if (!able.includes("graphql")) assert.deepEqual(without.find((r: Json) => r.id === id), { id, why: "format", needs: able });
    }
    const kong = project({ ...FILES, ".apiward.yaml": "extends: [apiward:kong]\napis: { shop: { files: [schema/a.graphql] } }\n" });
    assert.deepEqual(json(kong, "--api", "shop").apis[0].packs, [{ name: "apiward:kong", kind: "built-in", rules: 0, severities: 0, applies: false }]);
    const { out } = run(kong, "explain", "--api", "shop");
    assert.match(out, /apiward:kong {2}no rules for GraphQL/);
    assert.match(out, /Notes about the config:\n {2}apiward:kong has no rules for GraphQL/);
    assert.match(out, /Gate: none, so errors and breaking changes fail/);
  });

  it("the text has the project's rules, and the rest with --all", () => {
    const { status, out, err } = run(dir, "explain", "--api", "orders", "--context", "ci");
    assert.equal(status, 0, err);
    assert.match(out, /^orders: OpenAPI 3\.1\.0\n {2}Description: specs\/orders\.yaml\n/);
    assert.match(out, /error {2}apiward\/operation-description +apiward:recommended; severity from \.apiward\.yaml:3 \(dev: info, ci: error\)/);
    assert.match(out, /hint +acme\/title +acme-rules \(standards\/apiward-pack\.yaml\); severity from \.apiward\.yaml:\d+/);
    assert.match(out, /Turned off:\n(?: {4}.*\n)* {4}apiward\/error-responses +apiward:recommended; severity from \.apiward\.yaml:4/);
    assert.match(out, /traffic\/\* +not known here: needs recorded traffic \(apiward verify\)/);
    assert.match(out, /breaking-changes +not known here: needs an earlier version/);
    assert.doesNotMatch(out, /oas3\.1\/path-params-declared/);
    assert.match(run(dir, "explain", "--api", "orders", "--all").out, /error {2}oas3\.1\/path-params-declared +specification\n/);
    assert.match(run(dir, "explain", "--api", "gateway").out, /Rule set: +gateway\n/);
  });

  it("with a rule ID, says what becomes of that rule", () => {
    const one = run(dir, "explain", "acme/title", "--api", "orders");
    assert.deepEqual([one.status, one.err], [0, ""]);
    assert.equal(one.out, "orders: acme/title runs as hint with the context dev\n  Rule:      acme-rules (standards/apiward-pack.yaml)\n  Severity:  from .apiward.yaml:22\n  Mandatory: yes\n");
    assert.equal(run(dir, "explain", "kong/security-enforced", "--api", "orders").out, "orders: kong/security-enforced doesn't run: needs apiward:kong in extends\n");
    const [api] = json(dir, "acme/title", "--api", "orders").apis;
    assert.deepEqual([api.rules.length, api.off, api.notApplicable], [1, [], []]);
    const typo = run(dir, "explain", "acme/titel", "--api", "orders");
    assert.deepEqual([typo.status, typo.out], [3, ""]);
    assert.match(typo.err, /orders has no rule acme\/titel; did you mean acme\/title\?/);
  });

  it("still says what it knows about a description that can't be read", () => {
    const broken = project({
      ...FILES,
      ".apiward.yaml": `${CONFIG}  gone: { entry: gone.yaml }\n  broken: { entry: broken.yaml }\n  later: { entry: later.yaml }\n  none: { files: ["no/*.graphql"] }\n`,
      "broken.yaml": 'openapi: 3.1.0\ninfo: { title: "A\n',
      "later.yaml": "openapi: 3.9.0\ninfo: {}\npaths: {}\n",
    });
    for (const [name, says] of [["gone", /file not found/], ["broken", /broken\.yaml:\d+: Unclosed/], ["later", /later\.yaml:\d+: .*3\.9\.0/], ["none", /no files matched/]] as const) {
      const text = run(broken, "explain", "--api", name);
      assert.equal(text.status, 3, name);
      assert.match(text.out, says);
      assert.match(text.out, /apiward:recommended/);
      assert.match(text.out, /Gate: only these fail/);
      const [api] = json(broken, "--api", name).apis;
      assert.deepEqual([api.rules, api.off, api.notApplicable, api.problems.length > 0], [null, null, null, true]);
      assert.equal(run(broken, "explain", "acme/title", "--api", name).status, 3);
    }
  });

  it("refuses what it can't answer", () => {
    const typo = run(dir, "explain", "--api", "ordres");
    assert.deepEqual([typo.status, typo.out], [3, ""]);
    assert.match(typo.err, /no API "ordres" in \.apiward\.yaml; did you mean orders\?/);
    assert.match(run(dir, "explain", "--api", "orders", "--format", "sarif").err, /unknown format for explain: sarif/);
    assert.match(run(project({}), "explain", "--api", "orders").err, /no \.apiward\.yaml found/);
    // The same mistake that stops check
    const gate = project({ ...FILES, ".apiward.yaml": CONFIG.replace("mandatory: [spec", "mandatory: [acme/nope, spec") });
    const [check, explain] = [run(gate, "check", "--api", "orders"), run(gate, "explain", "--api", "orders")];
    assert.deepEqual([explain.status, explain.err], [3, check.err]);
    assert.match(explain.err, /there is no rule "acme\/nope"/);
  });

  it("rules in TypeScript need the sandbox, as for check", () => {
    const code = project({ ...FILES, "rules/code.ts": 'export default { id: "acme/code", why: "Because.", message: "x", given: { type: "Info" }, check: () => {} };\n', ".apiward.yaml": "rules:\n  acme/code: { module: ./rules/code.ts }\napis: { a: { entry: specs/orders.yaml } }\n" });
    const r = run(code, "explain", "acme/code", "--api", "a");
    if (sandboxUnsupported() !== undefined) {
      assert.equal(r.status, 3);
      assert.match(r.err, /need a sandbox/);
      return;
    }
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /a: acme\/code runs as \w+ with the context dev\n {2}Rule: +rules\/code\.ts\n/);
  });

  it("a rule in TypeScript that a pack names in its rules is the pack's", { skip: sandboxUnsupported() }, () => {
    const at = project({ ...FILES, "standards/code.ts": 'export default { id: "acme/code", why: "Because.", message: "x", given: { type: "Info" }, check: () => {} };\n', "standards/apiward-pack.yaml": "name: acme-rules\nversion: 1.0.0\nrules: { acme/code: { module: ./code.ts } }\n", ".apiward.yaml": "extends: [./standards]\napis: { a: { entry: specs/orders.yaml } }\n" });
    const [api] = json(at, "--api", "a").apis;
    assert.deepEqual(api.rules.find((r: Json) => r.id === "acme/code").from, { kind: "pack", name: "acme-rules", file: "standards/apiward-pack.yaml" });
    assert.deepEqual(api.packs.map((p: Json) => [p.name, p.rules, p.applies]), [["acme-rules", 1, true]]);
  });

  it("knows whether the baseline and the waivers are there, and writes nothing but --output", () => {
    const here = project({ ...FILES, ".apiward/waivers.yaml": "[]\n" });
    const [api] = json(here, "--api", "orders").apis;
    assert.deepEqual([api.baseline, api.waivers], [{ file: ".apiward/baselines/orders.json", exists: false }, { file: ".apiward/waivers.yaml", exists: true }]);
    const r = run(here, "explain", "--api", "orders", "--format", "json", "--output", "policy.json");
    assert.equal(r.out, "");
    const written = JSON.parse(readFileSync(join(here, "policy.json"), "utf8"));
    assert.deepEqual([written.version, written.config, written.context], [1, ".apiward.yaml", "dev"]);
    assert.equal(existsSync(join(here, "apiward.lock")), false);
  });

  it("names can't control the terminal", () => {
    const config = 'extends: [./standards]\nrules: { "acme/\\e[2J": warn, acme/title: { severity: { dev: warn, "c\\x9bi": error } } }\napis: { a: { entry: "gone\\e[2J.yaml" }, b: { entry: specs/orders.yaml } }\n';
    const evil = project({ ...FILES, ".apiward.yaml": config });
    const refused = project({ ".apiward.yaml": 'apis: { "a\\e[31m": { entry: a.yaml } }\n' });
    const module = project({ ...FILES, ".apiward.yaml": 'rules: { acme/x: { module: "./\\e[2J.ts" } }\napis: { a: { entry: specs/orders.yaml } }\n' });
    const unsafe = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
    for (const [dir, says, ...args] of [
      [evil, /gone\\u001b\[2J\.yaml/, "--api", "a"],
      [evil, /c\\u009bi: error/, "--api", "b"],
      [evil, /c\\u009bi/, "--api", "b", "--format", "json"],
      [evil, /no API "a\\u001b/, "--api", "a\u001b[2J"],
      [evil, /b has no rule x\/\\u001b/, "x/\u001b[2J", "--api", "b"],
      [refused, /a\\u001b/, "--api", "a"],
      [module, /apiward: /, "--api", "a"],
    ] as const) {
      const { out, err } = run(dir, "explain", ...args);
      assert.match(out + err, says);
      assert.doesNotMatch(out + err, unsafe);
    }
    assert.deepEqual(json(evil, "--api", "b").apis[0].rules.find((r: Json) => r.id === "acme/title").byContext, { dev: "warn", "c\u009bi": "error" });
  });
});
