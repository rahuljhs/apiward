import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileSchema, parseJson } from "@apiward/engine";
import { sandboxUnsupported } from "../src/sandbox/index.ts";
import { describeService } from "../src/serve/description.ts";

/** `rulesets:` in the config: for an API that names one, and for a request to the service that does. */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "apiward-rulesets-"));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
type Json = any;
const env = { ...process.env, NO_COLOR: "1" };

const CONFIG = `extends: []
rules:
  acme/summary: { severity: error, message: No summary, given: "$.paths[*][*]", then: { field: summary, function: truthy } }
rulesets:
  kong:
    extends: [apiward:kong]
    rules:
      acme/limit: { severity: warn, message: No rate limit, given: $, then: { field: x-kong-plugin-rate-limiting, function: truthy } }
    gate: { mandatory: [specification, acme/limit] }
  loose: {}
`;
const SPEC = (extra = "", summary = "") => `openapi: 3.0.3
info: { title: A, version: "1" }
servers: [{ url: "https://a.internal" }]
security: [{ key: [] }]
components: { securitySchemes: { key: { type: apiKey, in: header, name: k } } }
${extra}paths:
  /a: { get: { ${summary}responses: { "200": { description: OK } } } }
`;
const LIMIT = "x-kong-plugin-rate-limiting: { config: { minute: 5 } }\n";

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(temp, "p-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const run = (dir: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const APIS = "apis:\n  gateway: { entry: gateway.yaml, ruleset: kong }\n  backend: { entry: openapi.yaml }\n";
const found = (dir: string, ...args: string[]) => {
  const result = JSON.parse(run(dir, "check", "--format", "json", ...args).out) as Json;
  const list = (api: string) => result.issues.filter((i: Json) => i.api === api).map((i: Json) => i.ruleId).sort();
  return { backend: list("backend"), gateway: list("gateway"), order: result.apis.map((a: Json) => a.id ?? a.api) };
};

describe("rule sets in a project", () => {
  it("each API gets its own rules and nothing else", () => {
    const dir = project({ ".apiward.yaml": CONFIG + APIS, "openapi.yaml": SPEC(), "gateway.yaml": SPEC() });
    const all = found(dir);
    assert.deepEqual([all.backend, all.gateway, all.order], [["acme/summary"], ["acme/limit", "kong/security-enforced"], ["gateway", "backend"]]);
    assert.deepEqual(found(dir, "--api", "gateway").backend, []);
    assert.deepEqual(found(dir, "--api", "backend").backend, ["acme/summary"]);
    assert.match(run(dir, "check", "--api", "nope").err, /no API named "nope"/);
  });

  it("the gate of the rule set decides, unless the API has its own", () => {
    const files = { "openapi.yaml": SPEC("", "summary: S, "), "gateway.yaml": SPEC() };
    const dir = project({ ".apiward.yaml": CONFIG + APIS, ...files });
    const failed = run(dir, "check");
    assert.equal(failed.status, 1);
    assert.match(failed.out, /✖ gateway: mandatory rules fail: acme\/limit \(1\)/);
    assert.doesNotMatch(failed.out, /backend: /);
    writeFileSync(join(dir, "gateway.yaml"), SPEC(LIMIT));
    assert.equal(run(dir, "check").status, 0);
    writeFileSync(join(dir, ".apiward.yaml"), CONFIG + APIS.replace("ruleset: kong", "ruleset: kong, gate: { mandatory: [kong/*] }"));
    assert.match(run(dir, "check").out, /✖ gateway: mandatory rules fail: kong\/security-enforced/);
  });

  it("baselines record what the rule set finds", () => {
    const dir = project({ ".apiward.yaml": CONFIG + APIS, "openapi.yaml": SPEC(), "gateway.yaml": SPEC() });
    assert.equal(run(dir, "baseline").status, 0);
    assert.match(readFileSync(join(dir, ".apiward/baselines/gateway.json"), "utf8"), /acme\/limit/);
    assert.equal(run(dir, "check").status, 0);
  });

  it("points at mistakes", () => {
    const at = (config: string) => run(project({ ".apiward.yaml": config, "openapi.yaml": SPEC(), "gateway.yaml": SPEC() }), "check").err;
    assert.match(at(CONFIG + APIS.replace("kong", "kongg")), /\.apiward\.yaml:12:\d+: apis\.gateway\.ruleset: there is no rule set "kongg" \(there are kong, loose\)/);
    assert.match(at(`extends: []\n${APIS}`), /there is no rule set "kong" \(add it under rulesets\)/);
    assert.match(at(CONFIG.replace("apiward:kong]", "apiward:king]") + APIS), /unknown built-in pack "apiward:king"/);
    assert.match(at(CONFIG.replace("given: $, then", "given: 5, then") + APIS), /\.apiward\.yaml:8:/);
    assert.match(at(CONFIG.replace("specification, acme/limit", "acme/limits") + APIS), /rulesets\.kong\.gate\.mandatory: there is no rule "acme\/limits"/);
    assert.match(at(CONFIG.replace("specification, acme/limit", "acme/summary") + APIS), /there is no rule "acme\/summary"/, "a rule from outside the set");
    assert.match(at(CONFIG.replace("loose: {}", "loose: { rule: {} }") + APIS), /rulesets\.loose: property "rule" is not allowed/);
  });

  it("locks the npm packs of every rule set", () => {
    const pack = (name: string) => ({
      [`node_modules/${name}/package.json`]: `{ "name": "${name}", "version": "1.2.0" }`,
      [`node_modules/${name}/apiward-pack.yaml`]: `name: ${name}\nversion: 1.2.0\nrules:\n  ${name}/one: { severity: warn, message: M, given: $, then: { field: x-a, function: truthy } }\n`,
    });
    const config = 'extends: ["npm:alpha@^1"]\nrulesets:\n  gw: { extends: ["npm:beta@^1", "npm:alpha@^1"] }\n  other: { extends: ["npm:beta@^1"] }\napis:\n  backend: { entry: openapi.yaml }\n  gateway: { entry: gateway.yaml, ruleset: gw }\n';
    const dir = project({ ".apiward.yaml": config, "openapi.yaml": SPEC(), "gateway.yaml": SPEC(), ...pack("alpha"), ...pack("beta") });
    const all = found(dir);
    assert.deepEqual([all.backend, all.gateway], [["alpha/one"], ["alpha/one", "beta/one"]]);
    const lock = readFileSync(join(dir, "apiward.lock"), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(lock).packs), ["npm:alpha@^1", "npm:beta@^1"]);
    rmSync(join(dir, "apiward.lock"));
    assert.equal(run(dir, "lock").status, 0);
    assert.equal(readFileSync(join(dir, "apiward.lock"), "utf8"), lock);
    writeFileSync(join(dir, "node_modules/beta/apiward-pack.yaml"), pack("beta")["node_modules/beta/apiward-pack.yaml"]!.replace("message: M", "message: N"));
    assert.match(run(dir, "check").err, /beta changed since apiward\.lock/);
  });

  const SPECTRAL = `extends: [./base.yaml]
functions: [own]
rules:
  must-have-owner: { severity: error, given: $.info, then: { field: x-owner, function: truthy } }
  scripted: { given: $, then: { function: own } }
`;
  const BASE = "rules:\n  paths-kebab: { severity: warn, message: '{{property}}', given: '$.paths[*]~', then: { function: pattern, functionOptions: { match: '^[a-z/-]+$' } } }\n";
  const spectral = (extend: string, more: Record<string, string> = {}, gate = "") =>
    project({
      ".apiward.yaml": `extends: []\nrulesets:\n  pay: { extends: ${extend}${gate} }\napis:\n  backend: { entry: openapi.yaml }\n  gateway: { entry: gateway.yaml, ruleset: pay }\n`,
      "openapi.yaml": SPEC(),
      "gateway.yaml": SPEC().replace("/a:", "/A_b:"),
      "rules/payments.spectral.yaml": SPECTRAL,
      "rules/base.yaml": BASE,
      ...more,
    });

  it("uses a Spectral ruleset as it is, with what it extends, and names what it can't use", () => {
    const dir = spectral("[./rules/payments.spectral.yaml]");
    const all = found(dir);
    assert.deepEqual([all.backend, all.gateway], [[], ["payments/must-have-owner", "payments/paths-kebab"]]);
    assert.match(run(dir, "check").err, /rules\/payments\.spectral\.yaml: scripted is not checked: /);
    writeFileSync(join(dir, "rules/base.yaml"), BASE.replace("[a-z/-]", "[A-Za-z/_-]"));
    assert.deepEqual(found(dir).gateway, ["payments/must-have-owner"], "nothing is copied");
    // A mandatory rule that can't be checked must not pass
    assert.match(run(spectral("[./rules/payments.spectral.yaml]", {}, ", gate: { mandatory: [payments/scripted] }"), "check").err, /there is no rule "payments\/scripted"/);
  });

  it("a Spectral ruleset with spectral:oas doesn't turn off what apiward:recommended adds", () => {
    const files = { "rules/.spectral.yaml": "extends: spectral:oas\nrules: { operation-description: error, own: { given: $, then: { field: x-a, function: truthy } } }\n" };
    const alone = found(spectral("[./rules/.spectral.yaml]", files)).gateway;
    const both = found(spectral("[apiward:recommended, ./rules/.spectral.yaml]", files)).gateway;
    assert.ok(alone.includes("spectral/own") && alone.includes("spectral/operation-description") && alone.includes("apiward/info-contact"));
    assert.match(run(spectral("[./rules/.spectral.yaml]", files), "check").err, /^apiward: rules\/\.spectral\.yaml: Apiward has no equivalent for \d+ of Spectral's own rules: [^\n]+\n$/);
    assert.ok(!alone.includes("apiward/error-responses") && both.includes("apiward/error-responses"), `${alone} / ${both}`);
  });

  it("runs a Spectral rule only on the versions it is for", () => {
    const rule = (format: string) => `{ formats: [${format}], given: $, severity: error, then: { field: x-a, function: truthy } }`;
    const files = { "rules/payments.spectral.yaml": `rules:\n  two: ${rule("oas2")}\n  three: ${rule("oas3")}\n  one: ${rule("oas3_1")}\n  any: ${rule("oas2, oas3")}\n` };
    const of = (entry: string) => found(spectral("[./rules/payments.spectral.yaml]", { ...files, "gateway.yaml": entry })).gateway;
    assert.deepEqual(of('swagger: "2.0"\ninfo: { title: A, version: "1" }\npaths: {}\n').sort(), ["payments/any", "payments/two"]);
    assert.deepEqual(of('openapi: 3.0.3\ninfo: { title: A, version: "1" }\npaths: {}\n').sort(), ["payments/any", "payments/three"]);
    assert.deepEqual(of('openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: {}\n').sort(), ["payments/any", "payments/one", "payments/three"]);
  });

  it("says what is wrong with a Spectral ruleset", () => {
    const err = (extend: string, files: Record<string, string> = {}) => run(spectral(extend, files), "check").err;
    assert.match(err("[./rules/none.yaml]"), /ruleset not found: rules\/none\.yaml/);
    assert.match(err("[./rules/x.yaml]", { "rules/x.yaml": "rules: [" }), /rules\/x\.yaml/);
    assert.match(err("[./rules/x.yaml]", { "rules/x.yaml": "rules:\n  acme/one: warn\n" }), /has Apiward rules; put it in a folder/);
    assert.match(err("[./rules/payments.spectral.yaml, ./payments.yaml]", { "payments.yaml": BASE }), /would both be called "payments\/…"; rename one/);
    assert.equal(run(spectral("[./pack/apiward-pack.yaml]", { "pack/apiward-pack.yaml": "name: p\nversion: 1.0.0\nrules: {}\n" }), "check", "--api", "gateway").status, 0);
  });

  it("without rule sets, everything stays as it was", () => {
    const dir = project({ ".apiward.yaml": `extends: []\napis: { backend: { entry: openapi.yaml } }\n`, "openapi.yaml": SPEC() });
    assert.equal(run(dir, "check").status, 0);
    assert.equal(existsSync(join(dir, "apiward.lock")), false);
  });
});

describe("rule sets in the service", () => {
  const follows = (name: string, value: unknown) => {
    const { components } = JSON.parse(JSON.stringify(describeService("x", false)));
    const schema = compileSchema({ $ref: `#/components/schemas/${name}`, components } as never, { dialect: "2020-12", baseUri: "mem:///s" });
    assert.deepEqual(schema.validate(parseJson(JSON.stringify(value), "mem:///v.json").doc!.root).map((e) => `${e.instancePointer.join("/")}: ${e.message}`), []);
  };
  async function serve(files: Record<string, string>) {
    const proc = spawn(process.execPath, [MAIN, "serve", "--port", "0"], { cwd: project(files), env });
    running.push(proc);
    let out = "";
    for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
    let url: string | undefined;
    for (let i = 0; i < 1000 && url === undefined && proc.exitCode === null; i++) {
      await new Promise((r) => setTimeout(r, 20));
      url = /listening on (http:\S+)/.exec(out)?.[1];
    }
    assert.ok(url !== undefined, out);
    return async (path: string, body?: unknown, type = "application/json"): Promise<{ status: number; body: Json }> => {
      const res = await fetch(url + path, body === undefined ? {} : { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
  }
  const rules = (body: Json) => (body.check ?? body).issues.map((i: Json) => i.rule).sort();

  it("a request names one, or the API has one", async () => {
    const call = await serve({ ".apiward.yaml": `${CONFIG}apis:\n  orders-gateway: { ruleset: kong }\n  orders: { rules: { acme/summary: warn } }\n` });
    const general = await call("/v1/precheck", { spec: SPEC() });
    assert.deepEqual([general.body.pass, rules(general.body), general.body.rules.ruleset, general.body.gate], [false, ["acme/summary"], null, null]);
    for (const request of [{ ruleset: "kong" }, { api: "orders-gateway" }, { api: "orders-gateway", ruleset: "kong" }, { api: "orders", ruleset: "kong" }]) {
      const r = await call("/v1/precheck", { spec: SPEC(), ...request });
      assert.deepEqual([r.body.pass, rules(r.body), r.body.rules.ruleset, r.body.reasons], [false, ["acme/limit", "kong/security-enforced"], "kong", ["acme/limit failed in 1 place"]], JSON.stringify(request));
      follows("PrecheckResult", r.body);
    }
    assert.equal((await call("/v1/precheck", { spec: SPEC(LIMIT), ruleset: "kong" })).body.pass, true);
    assert.deepEqual(rules((await call("/v1/check", { spec: SPEC(), ruleset: "loose" })).body), []);
    assert.deepEqual(rules((await call("/v1/check?ruleset=kong", SPEC(), "application/yaml")).body), ["acme/limit", "kong/security-enforced"]);
    // Breaking changes aren't mandatory in this one
    const without = SPEC(LIMIT).replace("/a:", "/b:");
    assert.equal((await call("/v1/diff", { spec: without, base: SPEC(LIMIT) })).body.pass, false);
    assert.equal((await call("/v1/diff", { spec: without, base: SPEC(LIMIT), ruleset: "kong" })).body.pass, true);
  });

  it("lists changed descriptions with a rule set for agents", async () => {
    const call = await serve({ ".apiward.yaml": "rulesets:\n  agents: { extends: [apiward:agents] }\n" });
    const spec = (summary: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/a": { get: { summary, responses: { 200: { description: "ok" } } } } } });
    assert.deepEqual((await call("/v1/diff", { base: spec("Old"), spec: spec("New") })).body.changes, []);
    const { body } = await call("/v1/diff", { base: spec("Old"), spec: spec("New"), ruleset: "agents" });
    assert.deepEqual([body.pass, body.changes.map((c: Json) => [c.kind, c.text])], [true, [["description-changed", { before: "Old", after: "New" }]]]);
    follows("DiffReport", body);
  });

  it("refuses what it doesn't know, and what the config decided otherwise", async () => {
    const call = await serve({ ".apiward.yaml": `${CONFIG}apis:\n  orders-gateway: { ruleset: kong }\n` });
    const detail = async (body: Json, path = "/v1/check") => {
      const r = await call(path, { spec: SPEC(), ...body });
      return `${r.status} ${r.body.detail}`;
    };
    assert.match(await detail({ ruleset: "king" }), /^400 there is no rule set "king"; this service has kong, loose$/);
    assert.match(await detail({ api: "orders-gateway", ruleset: "loose" }), /^400 the API "orders-gateway" uses the rule set "kong" here; leave "ruleset" out$/);
    assert.match(await detail({ ruleset: "kong" }, "/v1/upgrade"), /^400 unknown field "ruleset"/);
    const general = await call("/v1/rules");
    assert.deepEqual([general.body.rulesets, general.body.ruleset, general.body.gate, general.body.apis], [["kong", "loose"], null, null, ["orders-gateway"]]);
    assert.ok(general.body.rules.some((r: Json) => r.id === "acme/summary") && !general.body.rules.some((r: Json) => r.id.startsWith("kong/")));
    const kong = await call("/v1/rules?ruleset=kong");
    assert.deepEqual(kong.body.gate.mandatory, ["specification", "acme/limit"]);
    assert.ok(kong.body.rules.some((r: Json) => r.id === "kong/server") && !kong.body.rules.some((r: Json) => r.id === "acme/summary"));
    for (const r of [general, kong]) follows("RuleList", r.body);
    assert.equal((await call("/v1/rules?ruleset=king")).status, 404);
  });

  it("only gives a rule set to the APIs it is for", async () => {
    const call = await serve({ ".apiward.yaml": `${CONFIG.replace("    gate:", '    onlyFor: ["*-gateway", "shop.v?"]\n    gate:')}apis:\n  listed: { ruleset: kong }\n` });
    const ask = async (request: object) => {
      const r = await call("/v1/precheck", { spec: SPEC(LIMIT), ...request });
      return r.status === 200 ? r.body.report.split("\n")[0] : `${r.status} ${r.body.detail}`;
    };
    assert.equal(await ask({ api: "orders-gateway", ruleset: "kong" }), "✔ orders-gateway passed (rule set kong)");
    assert.equal(await ask({ api: "listed" }), "✔ listed passed (rule set kong)");
    assert.equal(await ask({ api: "shop.v?", ruleset: "kong" }), "✔ shop.v? passed (rule set kong)");
    assert.equal(await ask({ api: "orders", ruleset: "kong" }), '400 the rule set "kong" is only for *-gateway, shop.v? here; "orders" uses the general rules, so leave "ruleset" out');
    for (const api of ["orders-gateway-2", "shopxv1", "shop.v1"]) assert.match(await ask({ api, ruleset: "kong" }), /^400/);
    assert.match(await ask({ ruleset: "kong" }), /^400 .*; name the API in "api"$/);
    assert.match(await ask({ api: "orders", ruleset: "loose" }), /^✔/);
  });

  it("takes a Spectral ruleset, and says what it leaves out", async () => {
    const call = await serve({
      ".apiward.yaml": "extends: []\nrulesets:\n  pay: { extends: [./pay.spectral.yaml] }\n",
      "pay.spectral.yaml": "extends: ./base.yaml\nfunctions: [own]\nrules:\n  scripted: { given: $, then: { function: own } }\n",
      "base.yaml": "rules:\n  owner: { severity: error, given: $.info, then: { field: x-owner, function: truthy } }\n",
    });
    const r = await call("/v1/precheck", { spec: SPEC(), ruleset: "pay" });
    assert.deepEqual([r.body.pass, rules(r.body)], [false, ["pay/owner"]]);
    assert.match((await call("/v1/rules")).body.notes[0], /^pay\.spectral\.yaml: scripted is not checked/);
  });

  it("runs TypeScript rules of a rule set", { skip: Number(process.versions.node.split(".")[0]) < 26 }, async () => {
    const call = await serve({
      ".apiward.yaml": "extends: []\nrulesets:\n  strict: { rules: { acme/ts: { module: ./ts.ts } } }\n",
      "ts.ts": 'export default { id: "acme/ts", severity: "error", why: "W", given: { type: "Operation" }, check(_o: any, ctx: any) { ctx.report({ message: "M" }); } };\n',
    });
    assert.deepEqual(rules((await call("/v1/check", { spec: SPEC() })).body), []);
    assert.deepEqual(rules((await call("/v1/check", { spec: SPEC(), ruleset: "strict" })).body), ["acme/ts"]);
  });
});

describe("severities for rules that aren't there", () => {
  const SIMPLE = SPEC();
  const notes = (config: string, files: Record<string, string> = {}, ...args: string[]) => {
    const r = run(project({ ".apiward.yaml": `${config}apis: { a: { entry: a.yaml } }\n`, "a.yaml": SIMPLE, ...files }), "check", ...args);
    return { status: r.status, told: (r.out + r.err).split("\n").filter((l) => /there is no rule|does nothing/.test(l)).map((l) => l.replace(/^[\s!]*(?:apiward: )?/, "")) };
  };

  it("suggests the right name, and doesn't fail", () => {
    assert.deepEqual(notes("extends: []\nrules: { openapi/pattern-portabel: error, apiward/pattern-portabel: error }\n"), {
      status: 0,
      told: [
        'rules in .apiward.yaml: there is no rule "openapi/pattern-portabel", so this does nothing',
        'rules in .apiward.yaml: there is no rule "apiward/pattern-portabel", so this does nothing; did you mean apiward/pattern-portable?',
      ],
    });
  });
  it("says which pack a rule needs, unless the rule is turned off", () => {
    const need = ["rules in .apiward.yaml: \"agents/list-has-limit\" does nothing without apiward:agents in extends"];
    assert.deepEqual(notes("extends: []\nrules: { agents/list-has-limit: error, agents/error-has-code: off }\n").told, need);
    assert.deepEqual(notes("extends: [apiward:agents]\nrules: { agents/list-has-limit: error }\n").told, []);
    assert.deepEqual(notes("extends: []\nrules: { apiward/pattern-portable: error }\n").told, ['rules in .apiward.yaml: "apiward/pattern-portable" does nothing without apiward:recommended in extends']);
  });
  it("knows the project's own rules, also those of an API that isn't checked", () => {
    const own = "acme/x: { severity: warn, message: X, given: $, then: { field: x, function: truthy } }";
    const files = { "a.yaml": SIMPLE, "b.yaml": SIMPLE, ".apiward.yaml": `extends: []\nrules: { acme/x: error, acme/y: warn }\napis:\n  a: { entry: a.yaml, rules: { acme/z: warn } }\n  b: { entry: b.yaml, rules: { ${own} } }\n` };
    const r = run(project(files), "check", "--api", "a");
    const told = r.out + r.err;
    assert.doesNotMatch(told, /"acme\/x"/);
    assert.match(told, /rules in \.apiward\.yaml: there is no rule "acme\/y"/);
    assert.match(told, /apis\.a\.rules in \.apiward\.yaml: there is no rule "acme\/z"/);
    const named = run(project(files), "check", "a.yaml", "--config", ".apiward.yaml");
    assert.doesNotMatch(named.out + named.err, /"acme\/x"/);
    assert.match(named.out + named.err, /there is no rule "acme\/y"/);
  });
  it("looks at rule sets and packs in a folder", () => {
    const pack = { "pack/apiward-pack.yaml": "name: acme\nversion: 1.0.0\nrules: { apiward/operation-idd: warn, agents/list-has-limit: warn }\n" };
    assert.deepEqual(notes("extends: [apiward:recommended, ./pack]\nrulesets: { strict: { rules: { kong/tags: error } } }\n", pack).told, [
      'rules in apiward-pack.yaml of acme: there is no rule "apiward/operation-idd", so this does nothing; did you mean apiward/operation-id?',
      'rulesets.strict.rules in .apiward.yaml: "kong/tags" does nothing without apiward:kong in rulesets.strict.extends',
    ]);
  });
  it("waits for the rules in TypeScript of a pack", { skip: sandboxUnsupported() ?? false }, () => {
    const pack = {
      "pack/apiward-pack.yaml": "name: acme\nversion: 1.0.0\nruleFiles: [rules/*.ts]\n".replace("ruleFiles", "rules"),
      "pack/rules/a.ts": 'export default { id: "acme/typed", severity: "warn", message: "x", given: "$.info", check() {} };\n',
    };
    const { told } = notes("extends: [./pack]\nrules: { acme/typed: error, acme/tiped2: error }\n", pack);
    assert.deepEqual(told, ['rules in .apiward.yaml: there is no rule "acme/tiped2", so this does nothing; did you mean acme/typed?']);
    const many = Array.from({ length: 25 }, (_, i) => `acme/t${i}`);
    const files = Object.fromEntries(many.map((id, i) => [`pack/rules/t${i}.ts`, pack["pack/rules/a.ts"].replace("acme/typed", id)]));
    assert.deepEqual(notes(`extends: [./pack]\nrules: { ${many.map((id) => `${id}: error`).join(", ")}, acme/other: error }\n`, { ...pack, ...files }).told, ['rules in .apiward.yaml: there is no rule "acme/other", so this does nothing']);
  });
});

describe("warnings about the config, for programs", () => {
  const dir = project({ ".apiward.yaml": "extends: []\nrules: { acme/x: error }\napis: { a: { entry: a.yaml } }\n", "a.yaml": SPEC(), "good.yaml": "extends: []\napis: { a: { entry: a.yaml } }\n" });
  const note = 'rules in .apiward.yaml: there is no rule "acme/x", so this does nothing';

  it("are in the JSON and SARIF reports", () => {
    assert.deepEqual(JSON.parse(run(dir, "check", "--format", "json").out).configWarnings, [note]);
    assert.deepEqual(JSON.parse(run(dir, "check", "--format", "json", "--config", "good.yaml").out).configWarnings, []);
    const sarif = (...args: string[]) => JSON.parse(run(dir, "check", "--format", "sarif", ...args).out).runs[0].invocations;
    assert.deepEqual(sarif(), [{ executionSuccessful: true, toolConfigurationNotifications: [{ level: "warning", message: { text: note } }] }]);
    assert.equal(sarif("--config", "good.yaml"), undefined);
  });
  it("don't include what Apiward can't take from a Spectral ruleset", () => {
    const spectral = project({ ".apiward.yaml": "extends: [./.spectral.yaml]\napis: { a: { entry: a.yaml } }\n", ".spectral.yaml": 'extends: ["spectral:oas"]\n', "a.yaml": SPEC() });
    const r = run(spectral, "check", "--strict-config", "--format", "json");
    assert.match(r.err, /no equivalent/);
    assert.deepEqual(JSON.parse(r.out).configWarnings, []);
    assert.notEqual(r.status, 3, r.err);
  });
  it("are found with --base too, when no API changed", { skip: sandboxUnsupported() ?? false }, () => {
    const files = {
      ".apiward.yaml": "extends: [./pack]\nrules: { acme/typed: error, acme/other: error }\napis: { a: { entry: a.yaml } }\n",
      "a.yaml": SPEC(),
      "pack/apiward-pack.yaml": "name: acme\nversion: 1.0.0\nrules: [rules/*.ts]\n",
      "pack/rules/a.ts": 'export default { id: "acme/typed", severity: "warn", message: "x", given: "$.info", check() {} };\n',
    };
    const repo = project(files);
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x");
    const r = run(repo, "check", "--base", "HEAD", "--strict-config", "--format", "json");
    assert.match(r.err, /1 API was not checked/);
    assert.deepEqual(JSON.parse(r.out).configWarnings, ['rules in .apiward.yaml: there is no rule "acme/other", so this does nothing']);
    assert.equal(r.status, 3);
  });
  it("name rule sets that have no rules for any API", () => {
    const files = { "a.graphql": "type Query { a: Int }\n", "a.yaml": "extends: [apiward:kong]\napis: { shop: { files: [a.graphql] } }\n", "both.yaml": "extends: [apiward:kong, apiward:agents]\napis: { shop: { files: [a.graphql] }, other: { entry: api.yaml } }\n", "agents.yaml": "extends: [apiward:recommended, apiward:agents]\napis: { shop: { files: [a.graphql] } }\n" };
    const at = mkdtempSync(join(tmpdir(), "apiward-sets-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
    writeFileSync(join(at, "api.yaml"), "openapi: 3.1.0\ninfo: { title: A, version: '1' }\npaths: {}\n");
    const warnings = (config: string) => JSON.parse(run(at, "check", "--format", "json", "--config", config).out).configWarnings;
    assert.deepEqual(warnings("a.yaml"), ["apiward:kong has no rules for GraphQL, so it does nothing for shop"]);
    assert.deepEqual([warnings("both.yaml"), warnings("agents.yaml")], [[], []]);
    assert.equal(run(at, "check", "--strict-config", "--config", "a.yaml").status, 3);
    // A pack from npm is for all teams, and this project can't change it; one in a folder it can
    const pack = (folder: string, name: string) => {
      mkdirSync(join(at, folder), { recursive: true });
      writeFileSync(join(at, folder, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
      writeFileSync(join(at, folder, "apiward-pack.yaml"), `name: "${name}"\nversion: 1.0.0\nextends: [apiward:kong]\n`);
    };
    pack("node_modules/@acme/all", "@acme/all");
    pack("team", "team");
    for (const [name, ref] of [["npm.yaml", "npm:@acme/all"], ["team.yaml", "./team"]]) writeFileSync(join(at, name as string), `extends: ["${ref}"]\napis: { shop: { files: [a.graphql] } }\n`);
    assert.deepEqual([warnings("npm.yaml").length, warnings("team.yaml").length], [0, 1]);
    rmSync(at, { recursive: true, force: true });
  });
  it("fail with --strict-config, after the report", () => {
    assert.equal(run(dir, "check").status, 0);
    const strict = run(dir, "check", "--strict-config", "--format", "json");
    assert.equal(strict.status, 3);
    assert.deepEqual(JSON.parse(strict.out).configWarnings, [note]);
    assert.match(strict.err, /--strict-config: 1 warning about the config, so this fails/);
    assert.equal(run(dir, "check", "--strict-config", "--config", "good.yaml").status, 0);
    assert.equal(run(dir, "check", "--strict-config", "a.yaml").status, 0, "without a config, there is nothing wrong in it");
    assert.match(run(dir, "check", "--strict-config", "--watch").err, /nothing to fail/);
  });
});
