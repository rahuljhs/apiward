import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileSchema, parseJson } from "@apiward/engine";
import { describeService } from "../src/serve/description.ts";

/** `gate:` in the config: which rules decide, for the service and for the commands. */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "apiward-gate-"));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
type Json = any;

const env = { ...process.env, NO_COLOR: "1" };
const folder = (config: string) => {
  const dir = mkdtempSync(join(temp, "p-"));
  writeFileSync(join(dir, ".apiward.yaml"), config);
  return dir;
};
const run = (dir: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

async function serve(config: string) {
  const dir = folder(config);
  const proc = spawn(process.execPath, [MAIN, "serve", "--port", "0"], { cwd: dir, env });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  let url: string | undefined;
  for (let i = 0; i < 1000 && url === undefined && proc.exitCode === null; i++) {
    await new Promise((r) => setTimeout(r, 20));
    url = /listening on (http:\S+)/.exec(out)?.[1];
  }
  assert.ok(url !== undefined, out);
  const call = async (path: string, body?: unknown): Promise<{ status: number; body: Json }> => {
    const res = await fetch(url + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { dir, call, output: () => out };
}

const follows = (name: string, value: unknown) => {
  const { components } = JSON.parse(JSON.stringify(describeService("x", false)));
  const schema = compileSchema({ $ref: `#/components/schemas/${name}`, components } as never, { dialect: "2020-12", baseUri: "mem:///s" });
  assert.deepEqual(schema.validate(parseJson(JSON.stringify(value), "mem:///v.json").doc!.root).map((e) => `${e.instancePointer.join("/")}: ${e.message}`), []);
};

const spec = (options: { summary?: boolean; audit?: boolean; max?: number; extra?: string; waive?: boolean } = {}) => `openapi: 3.1.0
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    get:
${options.summary === false ? "" : "      summary: List orders\n"}${options.audit ? "      x-audit: true\n" : ""}${options.waive ? "      x-apiward-waive: [{ rule: acme/summary, reason: we like it this way }]\n" : ""}      parameters:
        - { name: limit, in: query, schema: { type: integer, maximum: ${options.max ?? 10} } }
      responses: { "200": { description: OK } }
${options.extra ?? ""}`;

const RULES = `extends: []
rules:
  acme/summary: { severity: warn, message: "Operations need a summary", given: "$.paths[*].get", then: { field: summary, function: truthy } }
  acme/audit: { severity: warn, message: "Operations say whether they are audited", given: "$.paths[*].get", then: { field: x-audit, function: truthy } }
  acme/contact: { severity: error, message: "Say who owns it", given: "$.info", then: { field: contact, function: truthy } }
`;

describe("gate: JUnit", () => {
  it("fails the mandatory rules, whatever their severity, and nothing else", () => {
    const dir = folder(`${RULES}gate: { mandatory: [acme/summary] }\napis: { orders: { entry: openapi.yaml } }\n`);
    writeFileSync(join(dir, "openapi.yaml"), spec({ summary: false }));
    const { status, out } = run(dir, "check", "--format", "junit");
    assert.equal(status, 1);
    assert.deepEqual([...out.matchAll(/<failure type="([^"]+)"/g)].map((m) => m[1]), ["acme/summary"]);
    assert.match(out, /<skipped message="error: Say who owns it">/);
  });
});

describe("gate: the service", () => {
  it("takes the rules of apiward:kong, and says so when the pack is missing", () => {
    const config = (extend: string) => `extends: [${extend}]\ngate: { mandatory: [kong/*] }\napis: { orders: { entry: openapi.yaml } }\n`;
    const dir = folder(config("apiward:kong"));
    const spec = (plugin: string) =>
      `openapi: 3.0.3\ninfo: { title: A, version: "1" }\nservers: [{ url: "https://a.internal" }]\nsecurity: [{ key: [] }]\n${plugin}components: { securitySchemes: { key: { type: apiKey, in: header, name: x-key } } }\npaths:\n  /a: { get: { responses: { "200": { description: OK } } } }\n`;
    writeFileSync(join(dir, "openapi.yaml"), spec(""));
    const open = run(dir, "check");
    assert.equal(open.status, 1);
    assert.match(open.out, /No Kong plugin checks "key", so Kong lets everyone use GET \/a +kong\/security-enforced/);
    writeFileSync(join(dir, "openapi.yaml"), spec("x-kong-plugin-key-auth: { config: { key_names: [x-key] } }\n"));
    assert.equal(run(dir, "check").status, 0);
    const missing = folder(config("apiward:recommended"));
    writeFileSync(join(missing, "openapi.yaml"), spec(""));
    assert.match(run(missing, "check").err, /"kong\/\*" isn't in use; add apiward:kong to extends/);
    writeFileSync(join(missing, ".apiward.yaml"), config("apiward:kongg"));
    assert.match(run(missing, "check").err, /unknown built-in pack "apiward:kongg" \(available: apiward:recommended, apiward:kong, apiward:agents, apiward:secrets\)/);
    assert.match(run(dir, "explain", "kong/server").out, /localhost/);
  });

  it("reads the plugins in decK files, and never passes a file that it can't read", () => {
    const config = (more = "", extend = "apiward:kong") => `extends: [${extend}]\napis: { orders: { entry: openapi.yaml, kong: [kong/plugins.yaml]${more} } }\n`;
    const dir = folder(config());
    writeFileSync(
      join(dir, "openapi.yaml"),
      'openapi: 3.0.3\ninfo: { title: Orders, version: "1" }\nservers: [{ url: "https://a.internal" }]\nsecurity: [{ key: [] }]\ncomponents: { securitySchemes: { key: { type: apiKey, in: header, name: x-key } } }\npaths:\n  /a: { get: { responses: { "200": { description: OK } } } }\n',
    );
    const plugins = (text: string) => writeFileSync(join(dir, "kong", "plugins.yaml"), text);
    const gone = run(dir, "check");
    assert.equal(gone.status, 3);
    assert.match(gone.out + gone.err, /file not found: .*kong\/plugins\.yaml/);
    mkdirSync(join(dir, "kong"));
    plugins("plugins: [{ name: key-auth }]\n");
    assert.deepEqual([run(dir, "check").status, run(dir, "check").out.includes("security-enforced")], [0, false]);
    plugins("plugins:\n  - name: key-auth\n    service: order\n");
    const wrong = run(dir, "check");
    assert.equal(wrong.status, 1);
    assert.match(wrong.out, /kong\/plugins\.yaml/);
    assert.match(wrong.out, /This API has no service "order" in Kong; did you mean "orders"\?/);
    writeFileSync(join(dir, ".apiward.yaml"), config(", gate: { mandatory: [kong/tags] }"));
    plugins("plugins: [\n");
    assert.equal(run(dir, "check").status, 1, "also when the gate doesn't name the rule");
    writeFileSync(join(dir, ".apiward.yaml"), config("", ""));
    assert.match(run(dir, "check").err, /apis\.orders\.kong does nothing without apiward:kong in extends/);
    writeFileSync(join(dir, ".apiward.yaml"), "apis: { shop: { files: [a.graphql], kong: [kong/plugins.yaml] } }\n");
    assert.match(run(dir, "check").err, /apis\.shop\.kong: only for an API with an entry/);
  });

  it("reads decK files for leaked credentials too, without apiward:kong", async () => {
    const token = "ghp_" + "k3Vx9QmT2bLr7YwN" + "c5HsJ8dFg4ZpR6uKa1Ee";
    const written = (version: string) => `openapi: ${version}\ninfo: { title: Orders, version: "1" }\npaths: {}\n`;
    const api = written("3.0.3");
    const plugins = `plugins: [{ name: x, config: { key: ${token}, own: acme_t5r8k2m9 } }]\n`;
    const own = '{ acme/token: { secret: "acme_[a-z0-9]{8}" } }';
    for (const [set, inApi, rule] of [["extends: [apiward:secrets]", "", "secrets/known-token"], [`rules: ${own}`, "", "acme/token"], ["extends: []", `, rules: ${own}`, "acme/token"]] as const) {
      const config = `${set.startsWith("extends") ? "" : "extends: []\n"}${set}\napis: { orders: { entry: openapi.yaml, kong: [plugins.yaml]${inApi} }, other: { entry: openapi.yaml } }\n`;
      const dir = folder(config);
      writeFileSync(join(dir, "openapi.yaml"), api);
      writeFileSync(join(dir, "plugins.yaml"), plugins);
      const { out, err } = run(dir, "check");
      assert.ok(out.includes(rule), out + err);
      assert.doesNotMatch(out + err, /does nothing/);
      const s = await serve(config);
      const without = await s.call("/v1/check", { api: "orders", spec: api });
      assert.deepEqual(without.body.notChecked, ["kong"], rule);
      const sent = await s.call("/v1/check", { api: "orders", spec: api, kong: plugins });
      assert.deepEqual([sent.status, sent.body.notChecked, sent.body.issues.map((i: any) => `${i.file} ${i.rule}`)], [200, [], [`plugins.yaml ${rule}`]]);
    }
    // One that doesn't run reads nothing
    for (const more of ["severity: off", "formats: [graphql]", 'versions: ["3.1"]', "severity: { dev: error, nightly: off }"]) {
      const config = `context: nightly\nextends: []\nrules: { acme/token: { secret: "acme_[a-z0-9]{8}", ${more} } }\napis: { orders: { entry: openapi.yaml, kong: [plugins.yaml] } }\n`;
      const dir = folder(config);
      writeFileSync(join(dir, "openapi.yaml"), api);
      writeFileSync(join(dir, "plugins.yaml"), plugins);
      assert.match(run(dir, "check").err, /apis\.orders\.kong does nothing without apiward:kong in extends/);
      const s = await serve(config);
      assert.equal((await s.call("/v1/check", { api: "orders", spec: api, kong: plugins })).status, 400, more);
      assert.deepEqual((await s.call("/v1/check", { api: "orders", spec: api })).body.notChecked, [], more);
      // It does for another version, or in another context
      const other = await s.call("/v1/check", { api: "orders", spec: written("3.1.0"), kong: plugins });
      assert.equal(other.status, more.startsWith("versions") ? 200 : 400, more);
      if (more.includes("nightly")) assert.doesNotMatch(run(dir, "check", "--context", "dev").err, /does nothing/);
    }
  });

  it("takes decK files in a request", async () => {
    const s = await serve("extends: []\nrulesets: { kong: { extends: [apiward:kong] } }\napis: { orders: { ruleset: kong, kong: [only-for-check.yaml] } }\n");
    const api = 'openapi: 3.0.3\ninfo: { title: Orders, version: "1" }\nservers: [{ url: "https://a.internal" }]\nsecurity: [{ key: [] }]\ncomponents: { securitySchemes: { key: { type: apiKey, in: header, name: x-key } } }\npaths:\n  /a: { get: { responses: { "200": { description: OK } } } }\n';
    const found = (r: { body: any }) => (r.body.issues ?? r.body.check.issues).filter((i: any) => i.rule.startsWith("kong/")).map((i: any) => `${i.file} ${i.rule}`);
    const without = await s.call("/v1/check", { api: "orders", spec: api });
    assert.deepEqual([found(without), without.body.notChecked], [["openapi.yaml kong/security-enforced"], ["kong"]]);
    follows("CheckResult", without.body);
    const said = await s.call("/v1/precheck", { api: "orders", spec: api });
    assert.deepEqual([said.body.pass, said.body.notChecked], [true, ["breaking-changes", "kong"]]);
    assert.match(said.body.report, /Kong's plugins were not checked: this API has only-for-check\.yaml, and the request has no "kong"/);
    assert.deepEqual((await s.call("/v1/check", { api: "orders", spec: api, kong: "plugins: []\n" })).body.notChecked, []);
    assert.deepEqual(found(await s.call("/v1/check", { api: "orders", spec: api, kong: "plugins: [{ name: key-auth }]\n" })), []);
    const typo = await s.call("/v1/check", { api: "orders", spec: api, kong: "plugins: [{ name: key-auth }, { name: corss }]\n" });
    assert.deepEqual(found(typo), ["only-for-check.yaml kong/plugin-name"], "so that waivers for this file count");
    const wrong = await s.call("/v1/precheck", { ruleset: "kong", spec: api, kong: { files: { "global.yaml": "plugins: [{ name: key-auth }]\n", "own.yaml": "plugins: [{ name: cors, service: order }]\n" } } });
    assert.deepEqual([wrong.body.pass, found(wrong)], [false, ["own.yaml kong/plugin-scope"]]);
    follows("PrecheckResult", wrong.body);
    const refused = async (body: unknown, status: number, message: RegExp) => {
      const r = await s.call("/v1/check", body);
      assert.equal(r.status, status);
      assert.match(r.body.detail, message);
    };
    await refused({ spec: api, kong: "plugins: []" }, 400, /"kong" needs rules with apiward:kong or apiward:secrets in extends, or a rule with "secret", that run for this description; name a rule set/);
    await refused({ ruleset: "kong", spec: api, kong: { "plugins.yaml": "" } }, 400, /"kong" must be the text of a decK file/);
    await refused({ ruleset: "kong", spec: api, kong: { files: { "openapi.yaml": "plugins: []" } } }, 400, /"openapi\.yaml" is in "spec" and in "kong"/);
    await refused({ ruleset: "kong", spec: "type Query { a: Int }", kong: "plugins: []" }, 422, /only for OpenAPI/);
  });

  it("says which of several decK files are missing", async () => {
    const s = await serve("extends: []\nrulesets: { kong: { extends: [apiward:kong] } }\napis: { orders: { ruleset: kong, kong: [kong/all.yaml, 100%.yaml] } }\n");
    const api = 'openapi: 3.0.3\ninfo: { title: Orders, version: "1" }\nservers: [{ url: "https://a.internal" }]\npaths: {}\n';
    const none = await s.call("/v1/precheck", { api: "orders", spec: api });
    assert.match(none.body.report, /not checked: this API has kong\/all\.yaml, 100%\.yaml, and/);
    const one = await s.call("/v1/precheck", { api: "orders", spec: api, kong: { files: { "kong/all.yaml": "plugins: []\n" } } });
    assert.ok(one.body.notChecked.includes("kong"));
    assert.match(one.body.report, /not all checked: this API also has 100%\.yaml, and "kong" in the request doesn't/);
    const both = await s.call("/v1/precheck", { api: "orders", spec: api, kong: { files: { "kong/all.yaml": "plugins: []\n", "100%.yaml": "plugins: []\n" } } });
    assert.ok(!both.body.notChecked.includes("kong"));
  });

  it("only fails for mandatory rules, also when they are warnings, and reports the rest", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [acme/summary, specification] }\n`);
    const good = await s.call("/v1/precheck", { spec: spec({ max: 5 }), base: spec() });
    assert.deepEqual([good.body.pass, good.body.reasons, good.body.advice, good.body.notChecked], [true, [], [], []]);
    assert.equal(good.body.check.summary.errors, 1, "acme/contact is still reported");
    assert.deepEqual([good.body.diff.summary.breaking, good.body.diff.summary.failing, good.body.diff.pass], [1, 0, true]);
    assert.deepEqual(good.body.gate, { mandatory: ["acme/summary", "specification"], failed: [] });

    const bad = await s.call("/v1/precheck", { spec: spec({ summary: false, extra: "tags: 1\n" }) });
    assert.equal(bad.body.pass, false);
    assert.deepEqual(bad.body.reasons, ["acme/summary failed in 1 place", "oas3.1/schema-valid failed in 1 place"]);
    assert.deepEqual(bad.body.gate.failed, ["acme/summary", "oas3.1/schema-valid"]);
    assert.equal((await s.call("/v1/check", { spec: spec({ summary: false }) })).body.pass, false);
    assert.equal((await s.call("/v1/diff", { spec: spec({ max: 5 }), base: spec() })).body.pass, true);
    for (const r of [good, bad]) follows("PrecheckResult", r.body);

    const rules = await s.call("/v1/rules");
    assert.deepEqual(rules.body.gate, { mandatory: ["acme/summary", "specification"], acceptBreaking: false, requireBase: false });
    follows("RuleList", rules.body);
  });

  it("never passes what can't be read", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [] }\n`);
    assert.equal((await s.call("/v1/precheck", { spec: spec({ summary: false, max: 1 }), base: spec() })).body.pass, true);
    const broken = await s.call("/v1/precheck", { spec: spec({ extra: "x: [1\n" }) });
    assert.deepEqual([broken.body.pass, broken.body.reasons], [false, ["yaml/syntax failed in 1 place"]]);
    assert.equal((await s.call("/v1/precheck", { spec: spec(), base: spec({ extra: "x: [1\n" }) })).body.pass, false);
  });

  it("doesn't let a description excuse itself, but lets the owner", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [acme/*] }\nwaivers: accepted.yaml\n`);
    const request = { api: "old", spec: spec({ summary: false, audit: true, waive: true, extra: "" }).replace("version: 1.0.0", "version: 1.0.0, contact: { name: Us }") };
    assert.deepEqual((await s.call("/v1/precheck", request)).body.reasons, ["acme/summary failed in 1 place"]);
    const own = await serve(`${RULES}gate: { mandatory: [acme/*] }\nwaivers: accepted.yaml\n`);
    writeFileSync(join(own.dir, "accepted.yaml"), "- { rule: acme/summary, api: old, pointer: '', reason: Frozen }\n");
    let pass = false;
    for (let i = 0; i < 200 && !pass; i++) {
      await new Promise((r) => setTimeout(r, 50));
      pass = (await own.call("/v1/precheck", request)).body.pass;
    }
    assert.ok(pass, own.output());
  });

  it("takes a reason for intended breaking changes, if the owner allows it", async () => {
    const open = await serve(`${RULES}gate: { mandatory: [breaking-changes], acceptBreaking: true }\n`);
    const change = { spec: spec({ max: 5 }), base: spec() };
    const no = await open.call("/v1/precheck", change);
    assert.deepEqual([no.body.pass, no.body.reasons, no.body.gate.failed], [false, ["1 breaking change"], ["breaking-changes"]]);
    assert.match(no.body.advice[0], /deprecate first.*"acceptBreaking"/);
    const yes = await open.call("/v1/precheck", { ...change, acceptBreaking: "Agreed with all clients" });
    assert.deepEqual([yes.body.pass, yes.body.reasons, yes.body.diff.summary.accepted], [true, [], 1]);
    assert.deepEqual(yes.body.diff.changes[0].accepted, { by: "request", reason: "Agreed with all clients" });
    for (const r of [no, yes]) follows("PrecheckResult", r.body);
    assert.equal((await open.call("/v1/precheck", { ...change, acceptBreaking: "  " })).status, 400);
    assert.equal((await open.call("/v1/precheck", { ...change, acceptBreaking: true })).status, 400);
    const first = await open.call("/v1/precheck", { spec: spec() });
    assert.deepEqual([first.body.pass, first.body.advice, first.body.notChecked, no.body.notChecked], [true, [], ["breaking-changes"], []]);
    follows("PrecheckResult", first.body);

    for (const gate of ["gate: { mandatory: [breaking-changes] }\n", ""]) {
      const r = await (await serve(RULES.replace("severity: error", "severity: warn") + gate)).call("/v1/precheck", { ...change, acceptBreaking: "Please" });
      assert.ok(r.body.reasons.includes("1 breaking change"), "off unless the owner allows it");
    }
    const strict = await serve(`${RULES}gate: { mandatory: [breaking-changes], acceptBreaking: false }\n`);
    const refused = await strict.call("/v1/precheck", { ...change, acceptBreaking: "Please" });
    assert.deepEqual([refused.body.pass, refused.body.reasons], [false, ["1 breaking change"]]);
    assert.match(refused.body.advice.join(), /doesn't accept breaking changes on request/);
    assert.doesNotMatch(refused.body.advice.join(), /or send the reason/);
  });

  it("can insist on a previous version", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [breaking-changes], requireBase: true }\n`);
    const without = await s.call("/v1/precheck", { api: "orders", spec: spec() });
    assert.deepEqual([without.status, without.body.pass, without.body.reasons, without.body.gate.failed, without.body.notChecked], [200, false, ['"base" is missing, so breaking changes could not be checked'], ["breaking-changes"], ["breaking-changes"]]);
    assert.match(without.body.report, /^✖ orders did not pass\n\nBreaking changes were not checked: .*"base"\n  Send the previous version as "base"\. For the first version/);
    follows("PrecheckResult", without.body);
    assert.equal((await s.call("/v1/precheck", { spec: spec(), base: spec() })).body.pass, true, "the first version");
    assert.equal((await s.call("/v1/check", { spec: spec() })).body.pass, true);
  });

  it("gives an API a gate of its own, without naming files", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [acme/summary] }\napis:\n  payments:\n    gate: { mandatory: [acme/summary, acme/audit] }\n`);
    assert.equal((await s.call("/v1/precheck", { spec: spec() })).body.pass, true);
    assert.deepEqual((await s.call("/v1/precheck", { api: "payments", spec: spec() })).body.reasons, ["acme/audit failed in 1 place"]);
    assert.equal((await s.call("/v1/precheck", { api: "payments", spec: spec({ audit: true }) })).body.pass, true);
  });

  it("picks up a changed list, and keeps the last good one when a name is wrong", async () => {
    const s = await serve(`${RULES}gate: { mandatory: [acme/summary] }\n`);
    const passes = async () => (await s.call("/v1/precheck", { spec: spec() })).body.pass;
    assert.equal(await passes(), true);
    writeFileSync(join(s.dir, ".apiward.yaml"), `${RULES}gate: { mandatory: [acme/audit] }\n`);
    for (let i = 0; i < 200 && (await passes()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await passes(), false);
    writeFileSync(join(s.dir, ".apiward.yaml"), `${RULES}gate: { mandatory: [acme/summry] }\n`);
    let mistakes: string[] = [];
    for (let i = 0; i < 200 && mistakes.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      mistakes = (await s.call("/v1/rules")).body.mistakes;
    }
    assert.match(mistakes.join(), /gate\.mandatory: there is no rule "acme\/summry"/);
    assert.equal(await passes(), false);
  });
});

describe("gate: the commands", () => {
  const project = (gate: string, text = spec()) => {
    const dir = folder(`${RULES}${gate}\napis:\n  orders: { entry: openapi.yaml }\n`);
    writeFileSync(join(dir, "openapi.yaml"), text);
    return dir;
  };

  it("decide the exit code of check and say so", () => {
    const passing = run(project("gate: { mandatory: [acme/summary] }"), "check");
    assert.equal(passing.status, 0, passing.err);
    assert.match(passing.out, /✖ 1 error.*\n✔ orders: no mandatory rule fails\n$/);
    const failing = run(project("gate: { mandatory: [acme/audit] }"), "check");
    assert.equal(failing.status, 1);
    assert.match(failing.out, /✖ orders: mandatory rules fail: acme\/audit \(1\)\n$/);
    assert.equal(run(project(""), "check").status, 1, "without a gate, errors decide");
  });

  it("decide the exit code of diff", () => {
    for (const [gate, status] of [["gate: { mandatory: [acme/summary] }", 0], ["gate: { mandatory: [breaking-changes] }", 2], ["", 2]] as const) {
      const dir = project(gate);
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
      git("init", "-q");
      git("add", ".");
      git("commit", "-qm", "first");
      writeFileSync(join(dir, "openapi.yaml"), spec({ max: 5 }));
      const r = run(dir, "diff", "--base", "HEAD");
      assert.equal(r.status, status, r.out + r.err);
      assert.match(r.out, /1 breaking/);
    }
  });

  it("refuse a list that would not work as it looks", () => {
    const cases: [string, RegExp][] = [
      ["gate: { mandatory: [acme/nothing] }", /\.apiward\.yaml.*gate\.mandatory: there is no rule "acme\/nothing"/],
      ["gate: { mandatory: [other/*] }", /there is no rule "other\/\*"/],
      ["gate: { mandatory: [apiward/operation-description] }", /isn't in use; add apiward:recommended to extends/],
      ["gate: { mandatory: [acme/summary], acceptbreaking: true }", /acceptbreaking/],
      ["gate: { acceptBreaking: true }", /mandatory/],
      ["gate: { mandatory: [acme/summary], requireBase: true }", /gate\.requireBase: this needs breaking-changes in mandatory/],
    ];
    for (const [gate, message] of cases) {
      const r = run(project(gate), "check");
      assert.equal(r.status, 3, gate);
      assert.match(r.err, message);
    }
    const off = folder(`${RULES.replace("acme/summary: { severity: warn", "acme/summary: { severity: off")}gate: { mandatory: [acme/summary] }\napis:\n  orders: { entry: openapi.yaml }\n`);
    writeFileSync(join(off, "openapi.yaml"), spec());
    assert.match(run(off, "check").err, /"acme\/summary" is turned off, so it can't be mandatory/);
    // A wildcard leaves out what is off by default, but not what the project turned off
    const agents = (rules: string, entry: string) => {
      const at = folder(`extends: [apiward:agents]\n${rules}gate: { mandatory: ["${entry}"] }\napis:\n  orders: { entry: openapi.yaml }\n`);
      writeFileSync(join(at, "openapi.yaml"), spec());
      return run(at, "check").err;
    };
    assert.doesNotMatch(agents("", "agents/*"), /mandatory/);
    assert.match(agents("", "agents/list-can-be-narrowed"), /"agents\/list-can-be-narrowed" is turned off/);
    assert.match(agents("rules: { agents/list-has-limit: off }\n", "agents/*"), /"agents\/list-has-limit" is turned off/);
    const offHere = folder(`${RULES}gate: { mandatory: [acme/summary] }\napis:\n  orders: { entry: openapi.yaml, rules: { acme/summary: off } }\n`);
    writeFileSync(join(offHere, "openapi.yaml"), spec());
    assert.match(run(offHere, "check").err, /"acme\/summary" is turned off for orders/);
    assert.match(run(folder("apis:\n  orders: { status: active }\n"), "check").err, /apis\.orders: needs entry/);
  });
});
