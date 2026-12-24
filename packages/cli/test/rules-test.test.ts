import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileSchema, parseJson } from "@apiward/engine";
import { describeService } from "../src/serve/description.ts";
import { sandboxUnsupported } from "../src/sandbox/index.ts";
import { contractOf } from "./contract.ts";

const contract = contractOf(describeService("x", true));

/** POST /v1/rules/test: what changed rules would mean, before they are in use. */

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "apiward-rules-test-"));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
type Json = any;

async function serve(files: Record<string, string>, ...args: string[]) {
  const dir = mkdtempSync(join(temp, "s-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const proc = spawn(process.execPath, [MAIN, "serve", "--port", "0", ...args], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  let url: string | undefined;
  for (let i = 0; i < 1000 && url === undefined && proc.exitCode === null; i++) {
    url = /listening on (http:\S+)/.exec(out)?.[1];
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(url !== undefined, out);
  return async (path: string, body?: unknown): Promise<{ status: number; body: Json }> => {
    const res = await fetch(url + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    contract.check({ method: body === undefined ? "GET" : "POST", target: path, ...(body === undefined ? {} : { request: { type: "application/json", body: JSON.stringify(body) } }), status: res.status, type: res.headers.get("content-type"), body: text });
    return { status: res.status, body: JSON.parse(text) };
  };
}

const spec = (operation = "") => `openapi: 3.0.3\ninfo: { title: A, version: "1" }\npaths: { /a: { get: { ${operation}responses: { "200": { description: OK } } } } }\n`;
const rule = (field: string, severity = "error") => `  acme/${field}: { severity: ${severity}, message: "Needs ${field}", given: "$.paths[*].get", then: { field: ${field}, function: truthy } }\n`;
const SUMMARY = `extends: []\nrules:\n${rule("summary")}`;
const both = spec("summary: s, description: d, ");
const summary = spec("summary: s, ");

describe("POST /v1/rules/test", () => {
  it("says who would start to fail, and changes nothing", async () => {
    const call = await serve({ ".apiward.yaml": SUMMARY });
    const before = (await call("/v1/rules")).body;
    const r = await call("/v1/rules/test", { rules: `${SUMMARY}${rule("description")}`, specs: [{ api: "good", spec: both }, { api: "orders", spec: summary }, { spec: spec() }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.pass, r.body.summary, r.body.rules], [false, { apis: 3, newlyFailing: 1, newlyPassing: 0, failing: 2 }, [{ ruleset: null, added: ["acme/description"], removed: [], mandatory: { added: [], removed: [] }, severity: [] }]]);
    assert.deepEqual(r.body.apis.map((a: Json) => [a.api, a.result, a.newIssues.map((i: Json) => i.rule)]), [
      ["good", "still-passes", []],
      ["orders", "newly-fails", ["acme/description"]],
      ["specs[2]", "still-fails", ["acme/description"]],
    ]);
    assert.equal(r.body.report, "✖ 1 of 3 APIs would start to fail\n\norders\n  1 error\n\nFail already, with the rules in use\n  specs[2]\n\nRules\n  + acme/description\n");
    const { components } = JSON.parse(JSON.stringify(describeService("x", false)));
    const schema = compileSchema({ $ref: "#/components/schemas/RulesTestResult", components }, { dialect: "2020-12", baseUri: "mem:///s.json" });
    assert.deepEqual(schema.validate(parseJson(JSON.stringify(r.body), "mem:///r.json").doc!.root).map((e) => `${e.instancePointer.join("/")}: ${e.message}`), []);
    assert.deepEqual((await call("/v1/rules")).body, before);
    assert.equal((await call("/v1/check", { spec: summary })).body.pass, true);
  });

  it("knows gates, severities and what passes again", async () => {
    const call = await serve({ ".apiward.yaml": `${SUMMARY}${rule("description")}` });
    const r = await call("/v1/rules/test", { rules: `${SUMMARY}${rule("description", "warn")}gate: { mandatory: [acme/summary, breaking-changes] }\n`, specs: [{ api: "orders", spec: summary }] });
    assert.deepEqual([r.body.pass, r.body.apis[0].result, r.body.rules[0].severity], [true, "newly-passes", [{ rule: "acme/description", from: "error", to: "warn" }]]);
    assert.equal(r.body.apis[0].newIssueCount, 0, "the place was found before too");
    assert.deepEqual(r.body.rules[0].mandatory, { added: ["acme/summary", "breaking-changes"], removed: [] });
    assert.match(r.body.report, /  mandatory: acme\/summary\n/);
    assert.match(r.body.report, /^✔ None of the 1 API would start to fail\n\nWould pass from now on\n  orders\n/);
    const off = await call("/v1/rules/test", { rules: `${SUMMARY}${rule("description")}gate: { mandatory: [acme/description] }\n`, specs: [{ api: "orders", spec: summary }] });
    assert.deepEqual(off.body.apis[0].after.reasons, ["acme/description failed in 1 place"]);
  });

  it("tries rule sets, new ones too, with the files they use", async () => {
    const config = "extends: []\nrulesets: { pay: { extends: [./pay.spectral.yaml] } }\napis: { orders: { ruleset: pay } }\n";
    const spectral = (field: string) => `rules: { own: { severity: error, given: $.info, then: { field: ${field}, function: truthy } } }\n`;
    const call = await serve({ ".apiward.yaml": config, "pay.spectral.yaml": spectral("title") });
    const files = {
      ".apiward.yaml": config.replace("} }\napis", "}, kong: { extends: [apiward:kong, ./pack] } }\napis"),
      "pay.spectral.yaml": spectral("x-owner"),
      "pack/apiward-pack.yaml": "name: p\nversion: 1.0.0\nrules: rules/*.yaml\n",
      "pack/rules/one.yaml": rule("summary").trim() + "\n",
    };
    const r = await call("/v1/rules/test", { rules: { files }, specs: [{ api: "orders", spec: both }, { ruleset: "kong", spec: spec() }, { ruleset: "gone", spec: both }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.apis.map((a: Json) => [a.ruleset, a.result, a.before === null]), [[null, "newly-fails", false], ["kong", "fails", true], ["gone", "fails", true]]);
    assert.ok(r.body.apis[1].newIssues.some((i: Json) => i.rule === "acme/summary") && r.body.apis[1].newIssues.some((i: Json) => i.rule === "kong/server"));
    assert.match(r.body.apis[2].after.reasons[0], /no rule set "gone"/);
    assert.ok(r.body.rules.some((x: Json) => x.ruleset === "kong" && x.added.includes("acme/summary")));
  });

  it("keeps the waivers of the service, unless others are sent", async () => {
    const waivers = "- rule: acme/description\n  api: orders\n  pointer: /paths\n  reason: Known\n";
    const call = await serve({ ".apiward.yaml": SUMMARY, ".apiward/waivers.yaml": waivers });
    const rules = `${SUMMARY}${rule("description")}`;
    const result = async (sent: unknown) => (await call("/v1/rules/test", { rules: sent, specs: [{ api: "orders", spec: summary }] })).body.apis[0].result;
    assert.equal(await result(rules), "still-passes");
    assert.equal(await result({ files: { ".apiward.yaml": rules, ".apiward/waivers.yaml": "[]\n" } }), "newly-fails");
  });

  it("says where the mistake is, and what can't be tried", async () => {
    const call = await serve({ ".apiward.yaml": SUMMARY });
    const specs = [{ spec: both }];
    const fails = async (rules: unknown, status: number, detail: RegExp, body: object = { rules, specs }) => {
      const r = await call("/v1/rules/test", body);
      assert.deepEqual([r.status, detail.test(r.body.detail)], [status, true], JSON.stringify(r.body));
    };
    await fails("rulez: {}\n", 422, /^the rules have a mistake: \.apiward\.yaml:1:8: .*rulez/);
    await fails(`${SUMMARY}gate: { mandatory: [acme/nope] }\n`, 422, /there is no rule "acme\/nope"/);
    await fails("extends: [npm:@acme/rules@^1]\n", 422, /packs from npm can't be tried here/);
    await fails({ files: { "a.yaml": "x" } }, 400, /no \.apiward\.yaml/);
    await fails({ files: { "../.apiward.yaml": "x" } }, 400, /relative to the folder/);
    await fails(undefined, 400, /"rules" is missing/);
    await fails("", 400, /unknown field "spec"/, { rules: SUMMARY, spec: both });
    await fails("", 400, /unknown field "base" in "specs\[0\]"/, { rules: SUMMARY, specs: [{ spec: both, base: both }] });
    await fails("", 400, /must be a list/, { rules: SUMMARY, specs: [] });
    await fails("", 422, /specs\[0\]\.spec/, { rules: SUMMARY, specs: [{ spec: "hello" }] });
  });

  it("never reads a file of the computer", async () => {
    const call = await serve({ ".apiward.yaml": SUMMARY, "secret.yaml": rule("summary") });
    const secret = join(temp, "secret.yaml");
    writeFileSync(secret, "rules: { top-secret: { given: $, then: { function: truthy } } }\n");
    mkdirSync(join(temp, "pack"));
    writeFileSync(join(temp, "pack/apiward-pack.yaml"), `name: top-secret\nversion: 1.0.0\nrules:\n${rule("summary")}`);
    const up = "../".repeat(12);
    const rooted = (path: string) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "").slice(1);
    for (const ref of [secret, `${up}${rooted(secret)}`, "./secret.yaml", join(temp, "pack"), `${up}${rooted(join(temp, "pack"))}`]) {
      const r = await call("/v1/rules/test", { rules: `extends: [${JSON.stringify(ref)}]\n`, specs: [{ spec: both }] });
      assert.equal(r.status, 422, ref);
      assert.match(r.body.detail, /not found|no apiward-pack\.yaml|is not a pack reference/);
    }
    const files = { ".apiward.yaml": "extends: [./a.spectral.yaml, ./p]\n", "a.spectral.yaml": `extends: ${JSON.stringify(secret)}\nrules: {}\n`, "p/apiward-pack.yaml": `name: p\nversion: 1.0.0\nrules: [${JSON.stringify(`${temp.replaceAll("\\", "/")}/*.yaml`)}, "${up}*/*.yaml"]\n` };
    const r = await call("/v1/rules/test", { rules: { files }, specs: [{ spec: both }] });
    // Not found (422), or on Windows, where C:\ looks like the scheme of a URL, left out with a note (200)
    assert.ok(r.status === 422 || r.body.notes.some((n: string) => /is not checked: rulesets from npm or a URL/.test(n)), JSON.stringify(r.body));
    assert.ok(!JSON.stringify(r.body).includes("top-secret"));
  });

  it("runs TypeScript rules that the service has, and no others", { skip: sandboxUnsupported() !== undefined }, async () => {
    const code = (message: string) => `export default { id: "acme/ts", severity: "error", why: "w", given: { type: "Operation" }, check(o: any, ctx: any) { if (!o.description) ctx.report({ message: "${message}" }); } };\n`;
    const config = "extends: []\nrules: { acme/ts: { module: ./ts.ts } }\n";
    const call = await serve({ ".apiward.yaml": config, "ts.ts": code("one") });
    const ask = (ts?: string) => call("/v1/rules/test", { rules: { files: { ".apiward.yaml": `${config}gate: { mandatory: [acme/ts] }\n`, ...(ts !== undefined ? { "ts.ts": ts } : {}) } }, specs: [{ spec: summary }, { spec: both }] });
    assert.deepEqual((await ask(code("one"))).body.apis?.map((a: Json) => a.result), ["still-fails", "still-passes"]);
    const other = await ask(code("two"));
    assert.deepEqual([other.status, /ts\.ts: new or changed rules in TypeScript.*can't bring code/.test(other.body.detail)], [422, true], JSON.stringify(other.body));
    assert.match((await ask()).body.detail, /ts\.ts: this file is needed too/);
  });

  it("uses the context that the service was started with", async () => {
    const call = await serve({ ".apiward.yaml": SUMMARY }, "--context", "ci");
    const rules = `extends: []\nrules:\n${rule("summary")}${rule("description", "{ dev: info, ci: error }")}`;
    assert.equal((await call("/v1/rules/test", { rules, specs: [{ spec: summary }] })).body.apis[0].result, "newly-fails");
  });
});
