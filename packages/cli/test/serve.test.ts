import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, compileSchema, MemoryHost, parseJson } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { mostText, precheckBatch, type BatchItem } from "../src/serve/batch.ts";
import { describeService } from "../src/serve/description.ts";
import { OPERATIONS } from "../src/serve/operations.ts";
import { serviceOf } from "../src/serve/rules.ts";
import { sandboxUnsupported } from "../src/sandbox/index.ts";
import { contractOf } from "./contract.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SAMPLES = fileURLToPath(new URL("../../web/samples/", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-serve-test-")));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

type Json = any;
const contract = contractOf(describeService("x", true));
let n = 0;

async function start(files: Record<string, string> = {}, args: string[] = [], env: Record<string, string> = {}) {
  const dir = join(temp, String(n++));
  mkdirSync(dir);
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  const proc = spawn(process.execPath, [MAIN, "serve", "--port", "0", ...args], { cwd: dir, env: { ...process.env, NO_COLOR: "1", ...env } });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  const until = async (pattern: RegExp) => {
    for (let i = 0; i < 1000; i++) {
      const m = pattern.exec(out);
      if (m) return m;
      if (proc.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${pattern} did not come (exit code ${proc.exitCode}): ${out}`);
  };
  const url = (await until(/listening on (http:\S+)/))[1] as string;
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; type: string | null; body: Json; headers: Headers }> => {
    const raw = typeof body === "string";
    const res = await fetch(url + path, body === undefined ? { headers } : { method: "POST", headers: { "content-type": raw ? "application/yaml" : "application/json", ...headers }, body: raw ? body : JSON.stringify(body) });
    const text = await res.text();
    const type = new Headers(headers).get("content-type") ?? (raw ? "application/yaml" : "application/json");
    contract.check({ method: body === undefined ? "GET" : "POST", target: path, ...(body === undefined ? {} : { request: { type, body: raw ? body : JSON.stringify(body) } }), status: res.status, type: res.headers.get("content-type"), body: text });
    return { status: res.status, type: res.headers.get("content-type"), body: JSON.parse(text), headers: res.headers };
  };
  return { dir, proc, write, until, url, call, output: () => out };
}

const spec = (extra = "", max = 10) => `openapi: 3.1.0
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    get:
      operationId: listOrders
      parameters:
        - { name: limit, in: query, schema: { type: integer, maximum: ${max} } }
      responses: { "200": { description: OK } }
${extra}`;
const RULE = `extends: []
rules:
  acme/summary:
    severity: error
    message: "Operations need a summary"
    given: "$.paths[*].get"
    then: { field: summary, function: truthy }
`;

/** Everything for each part, again and again, for a description that asks for it. Each level takes many times longer. */
const slowRule = (levels: number) => {
  const all = Array.from({ length: levels }).reduce<string>((inner) => `count($..*[?${inner}]) > 0`, "count($..*) > 0");
  return `extends: []\nrules:\n  acme/slow: { given: "$.info[?$.info['x-slow'] == true && ${all}]", then: { function: truthy }, message: "Slow" }\n`;
};
const slow = spec().replace("info: {", "info: { x-slow: true,");

describe("apiward serve: without a config", () => {
  let s: Awaited<ReturnType<typeof start>>;
  before(async () => void (s = await start()));
  const doc = describeService("x", false) as Json;
  /** The answer has the shape that the description promises. */
  const follows = (name: string, value: unknown) => {
    const strict = JSON.parse(JSON.stringify(doc.components));
    const schema = compileSchema({ $ref: `#/components/schemas/${name}`, components: strict } as never, { dialect: "2020-12", baseUri: "mem:///s" });
    const errors = schema.validate(parseJson(JSON.stringify(value), "mem:///v.json").doc!.root);
    assert.deepEqual(errors.map((e) => `${e.instancePointer.join("/")}: ${e.message}`), []);
    // Nothing undocumented either
    const known = new Set<string>();
    const collect = (x: Json): void => {
      if (x?.$ref) return collect(strict.schemas[x.$ref.split("/").at(-1)]);
      for (const p of Object.keys(x?.properties ?? {})) known.add(p);
      for (const a of x?.allOf ?? []) collect(a);
    };
    collect(strict.schemas[name]);
    assert.deepEqual(Object.keys(value as object).filter((k) => !known.has(k)), []);
  };

  it("checks the playground's samples, sent as they are", async () => {
    for (const [file, version] of [["parcels-2.0.yaml", "2.0"], ["petstore-3.0.yaml", "3.0.3"]] as const) {
      const r = await s.call("/v1/check?api=shop", readFileSync(join(SAMPLES, file), "utf8"));
      assert.deepEqual([r.status, r.body.pass, r.body.api], [200, false, { name: "shop", format: "openapi", version }]);
      assert.ok(r.body.issues.length > 5 && r.body.issues.every((i: Json) => i.file === "openapi.yaml" && i.line > 0));
      follows("CheckResult", r.body);
    }
  });

  it("gives SARIF when asked", async () => {
    const r = await s.call("/v1/check", readFileSync(join(SAMPLES, "petstore-3.0.yaml"), "utf8"), { accept: "application/sarif+json" });
    assert.equal(r.type, "application/sarif+json");
    assert.equal(r.body.version, "2.1.0");
    assert.equal(r.body.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "openapi.yaml");
  });

  it("answers the question before a deployment", async () => {
    const good = await s.call("/v1/precheck", { spec: spec("", 10), base: spec("", 10) });
    assert.deepEqual([good.body.pass, good.body.reasons, good.body.diff.changes], [true, [], []]);
    const worse = await s.call("/v1/precheck", { spec: spec("", 5), base: spec("", 10) });
    assert.deepEqual([worse.status, worse.body.pass, worse.body.reasons, worse.body.check.pass], [200, false, ["1 breaking change"], true]);
    assert.equal(worse.body.diff.changes[0].after.line, 8);
    const first = await s.call("/v1/precheck", { spec: spec() });
    assert.deepEqual([first.body.pass, first.body.diff], [true, null]);
    const broken = await s.call("/v1/precheck", { spec: spec("x: [1\n"), base: spec() });
    assert.equal(broken.body.pass, false);
    assert.ok(broken.body.reasons.length >= 1);
    const brokenBase = await s.call("/v1/precheck", { spec: spec(), base: spec("x: [1\n") });
    assert.equal(brokenBase.body.pass, false, "what can't be compared doesn't pass");
    for (const r of [good, worse, first, broken, brokenBase]) follows("PrecheckResult", r.body);
  });

  it("compares and upgrades", async () => {
    const d = await s.call("/v1/diff", { spec: spec("", 5), base: spec("", 10) });
    assert.deepEqual([d.body.pass, d.body.summary.failing, d.body.changes[0].kind], [false, 1, "constraint-tightened"]);
    assert.equal(d.body.changes[0].details.field, "maximum");
    follows("DiffResult", d.body);
    const u = await s.call("/v1/upgrade", { spec: readFileSync(join(SAMPLES, "parcels-2.0.yaml"), "utf8"), to: "3.1" });
    assert.deepEqual([u.body.from, u.body.to, Object.keys(u.body.files), u.body.changesForClients], ["2.0", "3.1.0", ["openapi.yaml"], []]);
    follows("UpgradeResult", u.body);
    assert.equal((await s.call("/v1/upgrade?to=3.2", spec())).body.to, "3.2.0");
    const large = { openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: { allOf: Array.from({ length: 2100 }, () => ({ type: "object" })) } } } } } } } } };
    const l = await s.call("/v1/upgrade", { spec: JSON.stringify(large), to: "3.1" });
    assert.match(l.body.remarks.map((r: { message: string }) => r.message).join(), /could not be compared with the old one: .* more than 2000 parts/);
    follows("UpgradeResult", l.body);
    assert.equal((await s.call("/v1/upgrade", { spec: spec(), to: "3.0" })).status, 422);
  });

  it("compares a backend with its gateway", async () => {
    const gateway = spec("", 20).replace("/orders:", "/shop/orders:") + "  /shop/old:\n    get: { responses: { '200': { description: OK } } }\n";
    const r = await s.call("/v1/compare", { backend: spec("", 10), gateway });
    assert.deepEqual([r.status, r.body.pass, r.body.gatewayPrefix, r.body.summary], [200, false, "/shop", { shared: 1, withoutBackend: 1, notPublished: 0, breaking: 1, outsidePrefix: 0 }]);
    assert.equal(r.body.withoutBackend[0].operation, "GET /shop/old");
    const fine = await s.call("/v1/compare", { backend: spec(), gateway: spec().replace("/orders:", "/shop/orders:"), gatewayPrefix: "/shop" });
    assert.equal(fine.body.pass, true);
    const apart = await s.call("/v1/compare", { backend: spec(), gateway: spec().replace("/orders:", "/bills:") });
    assert.equal(apart.body.pass, false);
    assert.match(apart.body.problems[0], /no operation in common/);
    for (const x of [r, fine, apart]) follows("GatewayResult", x.body);
    assert.equal((await s.call("/v1/compare", { backend: spec(), gateway, gatewayPrefix: "shop/" })).status, 400);
    assert.equal((await s.call("/v1/compare", { backend: spec() })).status, 400);
    assert.equal((await s.call("/v1/compare", { backend: "type Query { a: Int }", gateway: "type Query { a: Int }" })).status, 422);
  });

  it("takes several files, finds where to start, and names them as they were sent", async () => {
    const files = { "my specs/api.yaml": spec('components: { schemas: { A: { $ref: "../shared/a.yaml#/A" } } }\n'), "shared/a.yaml": "A: { type: strng }\n" };
    const r = await s.call("/v1/check", { spec: { files } });
    assert.deepEqual([...new Set(r.body.issues.filter((i: Json) => i.severity === "error").map((i: Json) => `${i.file}:${i.line}`))], ["shared/a.yaml:1"]);
    assert.doesNotMatch(JSON.stringify(r.body), /mem:/);
    assert.equal((await s.call("/v1/check", { spec: { files: { "a.yaml": spec(), "b.yaml": spec() } } })).status, 400);
    assert.equal((await s.call("/v1/check", { spec: { files: { "a.yaml": spec(), "b.yaml": spec() }, entry: "b.yaml" } })).body.issues[0].file, "b.yaml");
  });

  it("takes GraphQL, as one text or several files", async () => {
    const one = await s.call("/v1/diff", { base: "type Query { a: Int, b: Int }", spec: "type Query { a: Int }" });
    assert.deepEqual([one.body.pass, one.body.changes.length], [false, 1]);
    const two = await s.call("/v1/check", { spec: { files: { "q.graphql": "type Query { a: Thing }", "t.graphql": "type Thing { id: ID }" } } });
    assert.deepEqual([two.body.api.format, two.body.summary.errors], ["graphql", 0]);
    assert.equal((await s.call("/v1/diff", { base: "type Query { a: Int }", spec: spec() })).status, 422);
  });

  it("never reads files or addresses that a description names", async () => {
    const r = await s.call("/v1/check", spec(`components: { schemas: { A: { $ref: "${pathToFileURL(MAIN).href}" }, B: { $ref: "../../../../etc/hosts" }, C: { $ref: "${s.url}/openapi.json" } } }\n`));
    assert.equal(r.status, 200);
    assert.ok(r.body.issues.filter((i: Json) => i.rule === "oas3.1/ref-resolvable").length >= 2, JSON.stringify(r.body.issues));
    assert.doesNotMatch(s.output(), /GET \/openapi\.json/);
  });

  it("says what is wrong with a request", async () => {
    const cases: [string, unknown, number, string, RegExp, Record<string, string>?][] = [
      ["/v1/precheck", { spec: spec(), bsae: spec() }, 400, "UNKNOWN_FIELD", /unknown field "bsae"; precheck takes spec, base, api/],
      ["/v1/check?apii=x", spec(), 400, "UNKNOWN_FIELD", /unknown field "apii"/],
      ["/v1/check?apii=x", { spec: spec() }, 400, "UNKNOWN_FIELD", /unknown field "apii"/],
      ["/v1/check", {}, 400, "MISSING_FIELD", /"spec" is missing/],
      ["/v1/check", [], 400, "INVALID_REQUEST", /send a JSON object/],
      ["/v1/check", { spec: { openapi: "3.1.0" } }, 400, "INVALID_FIELD", /as text/],
      ["/v1/check", { spec: { files: { "../a.yaml": "" } } }, 400, "INVALID_FIELD", /relative path/],
      ["/v1/check", { spec: { files: { "a.yaml": 1 } } }, 400, "INVALID_FIELD", /text of the file/],
      ["/v1/check", { spec: { files: { "a.yaml": spec() }, entry: "toString" } }, 400, "INVALID_FIELD", /name of one of its files/],
      ["/v1/diff", { spec: spec() }, 400, "MISSING_FIELD", /"base" is missing/],
      ["/v1/check", { spec: {} }, 400, "MISSING_FIELD", /"files" is missing in "spec"/],
      ["/v1/rules/test", { specs: [{ spec: spec() }] }, 400, "MISSING_FIELD", /"rules" is missing/],
      ["/v1/rules/test", { rules: "gate: {}" }, 400, "MISSING_FIELD", /"specs" is missing/],
      ["/v1/rules/test", { rules: "gate: {}", specs: [] }, 400, "INVALID_FIELD", /must be a list/],
      ["/v1/rules/test", { rules: { files: {}, x: 1 }, specs: [] }, 400, "UNKNOWN_FIELD", /unknown field "x" in "rules"/],
      ["/v1/rules/test", { rules: {}, specs: [] }, 400, "MISSING_FIELD", /"files" is missing in "rules"/],
      ["/v1/upgrade", "openapi: 3.0.3\ninfo: [\npaths: {}\n", 422, "DESCRIPTION_UNREADABLE", /can't be read/],
      ["/v1/upgrade", "openapi: '3.0'\ninfo: { title: A, version: '1' }\npaths: {}\n", 422, "DESCRIPTION_UNREADABLE", /three numbers/],
      ["/v1/upgrade", "openapi: 3.9.0\ninfo: { title: A, version: '1' }\npaths: {}\n", 422, "DESCRIPTION_NOT_SUPPORTED", /can't read yet/],
      ["/v1/upgrade", { spec: spec().replace(/^openapi: .*/, "openapi: 3.2.0"), to: "3.2" }, 422, "UPGRADE_NOT_POSSIBLE", /already/],
      ["/v1/check", "hello", 422, "DESCRIPTION_UNREADABLE", /not an OpenAPI/],
      ["/v1/check", "{", 400, "INVALID_REQUEST", /not valid JSON/, { "content-type": "application/json" }],
      ["/v1/check", "a=1", 415, "UNSUPPORTED_CONTENT_TYPE", /application\/yaml/, { "content-type": "application/x-www-form-urlencoded" }],
      ["/v1/nothing", "a", 404, "NOT_FOUND", /nothing at/],
      ["/v1/toString", "a", 404, "NOT_FOUND", /nothing at/],
      ["/v1/rules", "a", 405, "METHOD_NOT_ALLOWED", /takes GET/],
      ["/v1/check", undefined, 405, "METHOD_NOT_ALLOWED", /takes POST/],
    ];
    for (const [path, body, status, code, detail, headers] of cases) {
      const r = await s.call(path, body, headers);
      assert.deepEqual([r.status, r.type], [status, "application/problem+json"], `${path} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.detail, detail);
      assert.equal(r.body.code, code);
      follows("Problem", r.body);
    }
  });

  it("lists its rules, and is healthy", async () => {
    const r = await s.call("/v1/rules");
    follows("RuleList", r.body);
    assert.equal(r.body.next, null);
    const all = r.body.rules.map((x: Json) => x.id);
    const pages: string[] = [];
    for (let after = ""; ; ) {
      const page = (await s.call(`/v1/rules?limit=7${after}`)).body;
      follows("RuleList", page);
      pages.push(...page.rules.map((x: Json) => x.id));
      if (page.next === null) break;
      assert.equal(page.rules.length, 7);
      after = `&after=${encodeURIComponent(page.next)}`;
    }
    assert.deepEqual(pages, all);
    assert.deepEqual((await s.call("/v1/rules?after=zzz")).body.rules, []);
    for (const wrong of ["limit=0", "limit=1001", "limit=x", "limit=", "after="]) assert.deepEqual([(await s.call(`/v1/rules?${wrong}`)).status, (await s.call(`/v1/rules?${wrong}`)).body.code], [400, "INVALID_FIELD"], wrong);
    assert.ok(r.body.rules.some((x: Json) => x.source === "recommended") && r.body.rules.some((x: Json) => x.source === "built-in"));
    follows("Health", (await s.call("/health")).body);
    assert.equal((await s.call("/openapi.json")).body.openapi, "3.1.0");
  });

  it("only answers to localhost without a token", async () => {
    const status = await new Promise((resolve, reject) => httpRequest(`${s.url}/v1/rules`, { headers: { host: "evil.test" } }, (res) => (res.resume(), resolve(res.statusCode))).on("error", reject).end());
    assert.equal(status, 403);
  });

  it("answers many requests at the same time, each with its own result", async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => s.call("/v1/diff", { spec: spec("", i + 1), base: spec("", i + 2) })));
    answers.forEach((a, i) => assert.match(a.body.changes[0].message, new RegExp(`from ${i + 2} to ${i + 1}$`)));
  });

  // Windows has no signal to ask a process to stop: kill() ends it at once, and Ctrl-C is the way there
  it("finishes what it is doing when it is told to stop", { skip: process.platform === "win32" }, async () => {
    const last = s.call("/v1/check", spec());
    await new Promise((r) => setTimeout(r, 5));
    s.proc.kill("SIGTERM");
    assert.equal((await last).status, 200);
    if (s.proc.exitCode === null) await new Promise((r) => s.proc.on("exit", r));
    assert.equal(s.proc.exitCode, 0, s.output());
  });
});

describe("apiward serve: a team's rules", () => {
  it("uses the folder's rules, per API too, and what its waivers accept", async () => {
    const s = await start(
      {
        "rules/.apiward.yaml": `${RULE}apis:\n  old: { entry: not-here.yaml, rules: { acme/summary: warn } }\n`,
        "rules/.apiward/waivers.yaml": '- { change: constraint-tightened, api: accepted, subject: "*", reason: Nobody uses it }\n',
      },
      ["--config", "rules"],
    );
    const pass = async (api: string) => (await s.call("/v1/check", { spec: spec(), api })).body.pass;
    assert.deepEqual([await pass("new"), await pass("old")], [false, true]);
    const diff = async (api: string) => (await s.call("/v1/diff", { spec: spec("", 5), base: spec("", 10), api })).body;
    assert.deepEqual([(await diff("other")).pass, (await diff("accepted")).pass, (await diff("accepted")).changes[0].accepted], [false, true, { by: "waiver", reason: "Nobody uses it" }]);
    const rules = (await s.call("/v1/rules")).body;
    assert.deepEqual(rules.rules.filter((r: Json) => r.source === "custom").map((r: Json) => [r.id, r.severity]), [["acme/summary", "error"]]);
    assert.deepEqual([rules.apis, rules.rules.some((r: Json) => r.source === "recommended")], [["old"], false]);
  });

  it("picks up new rules, and keeps the last good ones when there is a mistake", async () => {
    // Everything for each part, again and again, if the description asks for it
    const all = Array.from({ length: 9 }).reduce<string>((inner) => `count($..*[?${inner}]) > 0`, "count($..*) > 0");
    const RULES = `${RULE}  acme/slow: { given: "$.info[?$.info['x-slow'] == true && ${all}]", then: { function: truthy }, message: "Slow" }\n`;
    const s = await start({ ".apiward.yaml": RULES }, ["--timeout", "2", "--workers", "1"]);
    const errors = async () => (await s.call("/v1/check", spec())).body.summary.errors;
    const state = async () => (await s.call("/health")).body.rules;
    const { revision } = await state();
    assert.equal(await errors(), 1);

    s.write(".apiward.yaml", RULES.replace("truthy", "no-such-function"));
    await s.until(/have a mistake[^]*no-such-function/);
    assert.deepEqual([await errors(), await state()], [1, { revision, upToDate: false }]);
    assert.match((await s.call("/v1/rules")).body.mistakes[0], /^\.apiward\.yaml:\d+:\d+: .*no-such-function/);

    // Also in a worker that starts while the mistake is there
    const slow = spec().replace("info: {", "info: { x-slow: true,");
    const stopped = await s.call("/v1/check", slow);
    assert.deepEqual([stopped.status, stopped.type], [504, "application/problem+json"]);
    assert.equal(await errors(), 1);

    s.write(".apiward.yaml", RULES.replace("severity: error", "severity: warn"));
    await s.until(/Rules loaded again/);
    assert.equal(await errors(), 0);
    assert.notEqual((await state()).revision, revision);
    s.write(".apiward.yaml", RULES);
    await s.until(/Rules loaded again[^]*Rules loaded again/);
    assert.deepEqual(await state(), { revision, upToDate: true }, "the same rules have the same revision");
  });

  it("runs rules in TypeScript, from the copy it took", { skip: sandboxUnsupported() }, async () => {
    const rule = (word: string) => `export default { id: "acme/title", category: "naming", severity: "error", why: "w", docs: "https://acme.test", given: "$.info", check(value: { title: string }, ctx: any) { if (value.title !== "${word}") ctx.report({ message: "not ${word}" }); } };\n`;
    const s = await start({ ".apiward.yaml": "extends: []\nrules:\n  acme/title: { module: ./title.ts }\n", "title.ts": rule("Shop") });
    const messages = async () => (await s.call("/v1/check", spec())).body.issues.map((i: Json) => i.message);
    assert.deepEqual(await messages(), ["not Shop"]);
    s.write("title.ts", "export default {");
    await s.until(/have a mistake[^]*title\.ts/);
    assert.deepEqual(await messages(), ["not Shop"]);
    s.write("title.ts", rule("Orders"));
    await s.until(/Rules loaded again/);
    assert.deepEqual(await messages(), []);
  });

  it("doesn't start with rules that have a mistake", async () => {
    await assert.rejects(start({ ".apiward.yaml": "rulez: {}\n" }), /exit code 3\).*rulez/s);
    await assert.rejects(start({}, ["--port", "x"]), /--port must be a whole number/);
    await assert.rejects(start({}, ["--config", "nowhere"]), /config file not found/);
  });
});

describe("apiward serve: protection", () => {
  it("asks for the token, except for its health and description", async () => {
    const s = await start({}, [], { APIWARD_TOKEN: "secret-1" });
    for (const authorization of ["", "Bearer wrong", "Basic secret-1"]) {
      const r = await s.call("/v1/check", spec(), { authorization });
      assert.deepEqual([r.status, r.headers.get("www-authenticate")], [401, "Bearer"]);
    }
    assert.equal((await s.call("/v1/check", spec(), { authorization: "Bearer secret-1" })).status, 200);
    assert.deepEqual([(await s.call("/health")).status, (await s.call("/openapi.json")).body.security], [200, [{ token: [] }]]);
    assert.doesNotMatch(s.output(), /secret-1/);
  });

  it("refuses what is too large, whether or not the size was announced", async () => {
    const s = await start({}, ["--max-body", "1"]);
    const large = "x".repeat(1024 * 1024 + 1);
    const announced = await fetch(`${s.url}/v1/check`, { method: "POST", headers: { "content-type": "application/yaml" }, body: large }).then((r) => r.status, () => 413);
    assert.equal(announced, 413);
    const status = await new Promise((resolve, reject) => {
      const req = httpRequest(`${s.url}/v1/check`, { method: "POST", headers: { "content-type": "application/yaml", "transfer-encoding": "chunked" } }, (res) => (res.resume(), resolve(res.statusCode)));
      req.on("error", reject);
      req.write(large);
      req.end();
    });
    assert.equal(status, 413);
    assert.equal((await s.call("/v1/check", spec())).status, 200);
  });

  it("survives a description that is nested very deeply", async () => {
    const s = await start();
    const r = await s.call("/v1/check", { spec: `{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{},"x-a":${"[".repeat(200_000)}${"]".repeat(200_000)}}` });
    assert.ok(r.status === 200 || r.status === 422, JSON.stringify(r.body).slice(0, 300));
    assert.equal((await s.call("/v1/check", spec())).status, 200);
  });
});

describe("apiward serve: the report of a precheck", () => {
  it("says what failed, where, and what to do", async () => {
    const s = await start({ ".apiward.yaml": `${RULE}gate: { mandatory: [acme/summary, breaking-changes] }\n` });
    const r = await s.call("/v1/precheck", { api: "orders", spec: spec("", 5), base: spec("", 10) });
    assert.match(r.body.report, /^✖ orders did not pass\n\nacme\/summary\n  openapi\.yaml:\d+:\d+  Operations need a summary\n\nBreaking changes\n  openapi\.yaml:\d+:\d+  .*from 10 to 5\n  If it is intended, /);
    const paths = Array.from({ length: 12 }, (_, i) => `  /x${i}: { get: { responses: { "200": { description: OK } } } }`).join("\n");
    assert.match((await s.call("/v1/precheck", { spec: `${spec()}${paths}\n` })).body.report, /^✖ The API did not pass\n\nacme\/summary\n(?:  openapi.*\n){10}  … and 3 more\n/);
    const fine = await s.call("/v1/precheck", { spec: spec().replace("operationId", "summary: List\n      operationId") });
    assert.equal(fine.body.report, '✔ The API passed\n\nBreaking changes were not checked: there was no previous version in "base"\n');
  });
  it("says that rules for recorded requests weren't checked", async () => {
    const s = await start({ ".apiward.yaml": `${RULE}gate: { mandatory: [traffic/*] }\n` });
    const r = await s.call("/v1/precheck", { spec: spec() });
    assert.deepEqual([r.body.pass, r.body.notChecked], [true, ["traffic"]]);
    assert.match(r.body.report, /traffic\/\* can only be checked with recorded requests: see apiward verify/);
    assert.deepEqual((await s.call("/v1/check", { spec: spec() })).body.notChecked, ["traffic"]);
  });
});

describe("apiward serve: a batch of prechecks", () => {
  const outcomes = (body: Json) => body.results.map((r: Json) => r.problem?.code ?? r.pass);
  /** For a request that isn't in the contract, and must not be. The answer is. */
  const callWrongly = async (url: string, body: unknown) => {
    const res = await fetch(`${url}/v1/precheck/batch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    contract.check({ method: "POST", target: "/v1/precheck/batch", status: res.status, type: res.headers.get("content-type"), body: text });
    return { status: res.status, body: JSON.parse(text) as Json };
  };

  it("answers each item as a precheck of its own does, in order, with one revision", async () => {
    const s = await start({ ".apiward.yaml": `${RULE}gate: { mandatory: [breaking-changes], acceptBreaking: true }\nrulesets: { strict: { extends: [], gate: { mandatory: [specification] } } }\n` });
    const items = [
      { api: "orders", spec: spec("", 5), base: spec("", 10) },
      { api: "refunds", spec: spec("", 5), base: spec("", 10), acceptBreaking: "Nobody uses it" },
      { spec: { files: { "a.yaml": spec() } }, ruleset: "strict" },
    ];
    const r = await s.call("/v1/precheck/batch", { items });
    assert.deepEqual([r.status, r.body.pass, r.body.summary], [200, false, { apis: 3, passed: 2, failed: 1, unchecked: 0 }]);
    assert.deepEqual(r.body.results.map((x: Json) => x.api), ["orders", "refunds", null]);
    assert.equal(r.body.revision, (await s.call("/health")).body.rules.revision);
    for (const [i, item] of items.entries()) assert.deepEqual(r.body.results[i].result, (await s.call("/v1/precheck", item)).body);
    assert.match(r.body.report, /^✖ 1 of 3 APIs did not pass\n\n✖ orders did not pass\n[^]*\n\n✔ refunds passed\n[^]*\n\nitems\[2\]: ✔ The API passed/);
    await s.until(/POST \/v1\/precheck\/batch 200 fail \d+ ms/);

    const good = await s.call("/v1/precheck/batch", { items: items.slice(1) });
    assert.deepEqual([good.status, good.body.pass, good.body.report.split("\n")[0]], [200, true, "✔ 2 of 2 APIs passed"]);
  });

  it("keeps the other results when an item can't be checked", async () => {
    const s = await start();
    const deep = `{"openapi":"3.1.0","info":{"title":"t","version":"1"},"paths":{},"x-a":${"[".repeat(200_000)}${"]".repeat(200_000)}}`;
    const bad = [{ api: "text", spec: "Not a description" }, { api: "typo", spec: spec(), bas: spec() }, { api: 5, spec: spec() }, { api: "none" }, "text", null, { spec: spec(), ruleset: "nope" }];
    const { status, body } = await callWrongly(s.url, { items: [{ api: "first", spec: spec() }, ...bad, { spec: deep }, { api: "last", spec: spec() }] });
    assert.deepEqual([status, body.pass], [200, false]);
    assert.deepEqual(outcomes(body).toSpliced(8, 1), [true, "DESCRIPTION_UNREADABLE", "UNKNOWN_FIELD", "INVALID_FIELD", "MISSING_FIELD", "INVALID_REQUEST", "INVALID_REQUEST", "UNKNOWN_RULESET", true]);
    assert.deepEqual(body.results.map((r: Json) => r.api), ["first", "text", "typo", null, "none", null, null, null, null, "last"]);
    // The same problem as for a request of its own
    assert.deepEqual(body.results[1].problem, (await s.call("/v1/precheck", bad[0])).body);
    assert.match(body.report, /\n✖ text was not checked\n\nthe text in "spec" is not/);
    assert.match(body.report, /\n✖ items\[3\] was not checked\n\n"api" must be a text\n/);
  });

  it("refuses what isn't a batch, and one with too many items before it looks at them", async () => {
    const s = await start({ ".apiward.yaml": slowRule(9) }, ["--max-batch", "2", "--max-body", "1", "--timeout", "10"]);
    const code = async (body: unknown) => {
      const r = await callWrongly(s.url, body);
      return [r.status, r.body.code];
    };
    assert.deepEqual(await code([]), [400, "INVALID_REQUEST"]);
    assert.deepEqual(await code({}), [400, "MISSING_FIELD"]);
    for (const items of [[], {}, "text"]) assert.deepEqual(await code({ items }), [400, "INVALID_FIELD"]);
    assert.deepEqual(await code({ items: [{ spec: spec() }], api: "orders" }), [400, "UNKNOWN_FIELD"]);
    const many = await callWrongly(s.url, { items: [{ spec: slow }, { spec: slow }, { spec: slow }] });
    assert.deepEqual([many.status, many.body.code], [413, "TOO_LARGE"], "and not a timeout");
    assert.match(many.body.detail, /a batch can have 2 items, and this one has 3/);
    const large = await callWrongly(s.url, { items: [{ spec: "x".repeat(1024 * 1024) }] }).then((r) => r.status, () => 413);
    assert.equal(large, 413);
    assert.equal((await s.call("/openapi.json")).body.paths["/v1/precheck/batch"].post.requestBody.content["application/json"].schema.properties.items.maxItems, 2);
    assert.equal((await s.call("/v1/precheck/batch", { items: [{ spec: spec() }, { spec: spec() }] })).status, 200);
    await assert.rejects(start({}, ["--max-batch", "0"]), /--max-batch must be a whole number from 1 to 1000/);
  });

  it("has the time and the one worker of a single request, and keeps what was done", async () => {
    const s = await start({ ".apiward.yaml": slowRule(9) }, ["--timeout", "3", "--workers", "2"]);
    const from = performance.now();
    const batch = s.call("/v1/precheck/batch", { items: [{ api: "a", spec: spec() }, { api: "b", spec: slow }, { api: "c", spec: slow }, { api: "d", spec: spec() }] });
    await new Promise((r) => setTimeout(r, 300));
    // The other worker is free for others
    assert.equal((await s.call("/v1/precheck", { spec: spec() })).status, 200);
    assert.ok(performance.now() - from < 2900, "it didn't wait for the batch");
    const { status, body } = await batch;
    assert.ok(performance.now() - from < 5900, "not the time limit for each item");
    assert.deepEqual([status, body.pass, body.summary], [200, false, { apis: 4, passed: 1, failed: 0, unchecked: 3 }]);
    assert.deepEqual(outcomes(body), [true, "TIMEOUT", "NOT_REACHED", "NOT_REACHED"]);
    assert.match(body.results[2].problem.detail, /stopped at items\[1\]/);
    assert.equal((await s.call("/v1/precheck/batch", { items: [{ spec: spec() }] })).body.pass, true);
  });

  it("leaves no process of a rule in TypeScript behind that never ends", { skip: sandboxUnsupported() || process.platform === "win32" }, async () => {
    const endless = 'export default { id: "acme/endless", category: "naming", severity: "error", why: "w", docs: "https://acme.test", given: "$.info", check(value: { title: string }) { while (value.title === "Endless") {} } };\n';
    const s = await start({ ".apiward.yaml": "extends: []\nrules:\n  acme/endless: { module: ./endless.ts }\n", "endless.ts": endless }, ["--timeout", "4"]);
    const never = spec().replace("title: Orders", "title: Endless");
    const { body } = await s.call("/v1/precheck/batch", { items: [{ spec: spec() }, { spec: never }, { spec: never }] });
    // The first one has the time of a single precheck for its rule, and the second one is stopped with the batch
    assert.deepEqual([body.pass, outcomes(body)], [false, [true, false, "TIMEOUT"]]);
    const children = () => spawnSync("ps", ["-A", "-o", "ppid=,command="], { encoding: "utf8" }).stdout.split("\n").filter((l) => l.trim().startsWith(`${s.proc.pid} `));
    for (let i = 0; i < 100 && children().length > 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(children(), []);
  });

  it("has a limit for the results together, which gets smaller with more workers", async () => {
    assert.deepEqual([1, 4, 8, 64].map((workers) => mostText(workers) / 1024 / 1024), [16, 16, 8, 1]);
    const run = { apis: [], waivers: [], acceptedChanges: [], notes: [], recommended: true, optional: [], rules: [], overrides: new Map(), overridesFrom: new Map(), modules: [], packFiles: [] };
    const service = await serviceOf([{ run }], undefined, { context: "ci", revision: "r", timeoutMs: 60_000 });
    const batch = async (most: number) => {
      const items: BatchItem[] = [];
      await precheckBatch({ items: [{ spec: spec() }, { spec: spec() }] }, service, { revision: "r", mostItems: 9, mostText: most }, (m) => "item" in m && items.push(m.item));
      return items;
    };
    const [first] = await batch(1e9);
    const items = await batch((first!.json.length + first!.report.length) * 1.5);
    assert.deepEqual(items.map((i) => JSON.parse(i.json).problem?.code), [undefined, "TOO_LARGE"]);
    // Problems repeat names from the request
    const long = "n".repeat(100_000);
    const { body } = await callWrongly((await start()).url, { items: [{ spec: spec(), [long]: 1 }, { api: long, spec: "Not a description" }] });
    assert.deepEqual(outcomes(body), ["UNKNOWN_FIELD", "DESCRIPTION_UNREADABLE"]);
    assert.ok(JSON.stringify(body).length < 12_000);
  });

  it("uses the same rules to the end when they change in the meantime", async () => {
    const s = await start({ ".apiward.yaml": slowRule(4) }, ["--timeout", "120"]);
    const { revision } = (await s.call("/health")).body.rules;
    let done = false;
    const batch = s.call("/v1/precheck/batch", { items: Array.from({ length: 15 }, () => ({ spec: slow })) }).finally(() => (done = true));
    await new Promise((r) => setTimeout(r, 300));
    s.write(".apiward.yaml", `${slowRule(4)}  acme/summary: { severity: error, message: "Operations need a summary", given: "$.paths[*].get", then: { field: summary, function: truthy } }\n`);
    await s.until(/Rules loaded again/);
    const after = await s.call("/v1/precheck/batch", { items: [{ spec: spec() }] });
    assert.equal(done, false, "the batch is still running");
    assert.notEqual(after.body.revision, revision);
    assert.equal(after.body.pass, false);
    const { body } = await batch;
    assert.deepEqual([body.revision, body.pass], [revision, true]);
    assert.deepEqual([...new Set(body.results.map((r: Json) => r.result.rules.revision))], [revision]);
  });

  it("needs the token too", async () => {
    const s = await start({}, [], { APIWARD_TOKEN: "secret-1" });
    assert.equal((await s.call("/v1/precheck/batch", { items: [{ spec: spec() }] })).status, 401);
    assert.equal((await s.call("/v1/precheck/batch", { items: [{ spec: spec() }] }, { authorization: "Bearer secret-1" })).status, 200);
  });
});

describe("apiward serve --metrics", () => {
  /** Reads the format strictly: each value once, below the type of its name, and nothing else. */
  const read = async (url: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${url}/metrics`, { headers });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    contract.check({ method: "GET", target: "/metrics", status: 200, type: res.headers.get("content-type"), body: text });
    assert.equal(res.headers.get("content-type"), "text/plain; version=0.0.4; charset=utf-8");
    assert.ok(text.endsWith("\n"));
    const values = new Map<string, number>();
    const types = new Map<string, string>();
    for (const line of text.slice(0, -1).split("\n")) {
      const comment = /^# (HELP|TYPE) ([a-z_]+) (.+)$/.exec(line);
      if (comment !== null) {
        if (comment[1] === "TYPE") types.set(comment[2]!, comment[3]!);
        continue;
      }
      const [, name = "", of = "", value] = /^([a-z_]+)(\{(?:[a-z]+="(?:[^"\\\n]|\\.)*",?)+\})? (\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/.exec(line) ?? assert.fail(line);
      assert.equal([...types.keys()].at(-1), types.get(name) === undefined ? name.replace(/_(?:bucket|sum|count)$/, "") : name, line);
      assert.ok(!values.has(name + of), `twice: ${line}`);
      values.set(name + of, Number(value));
    }
    return { text, values, get: (key: string) => values.get(key) };
  };
  const times = (operation: string, status: string | number) => `apiward_http_request_duration_seconds_count{operation="${operation}",status="${status}"}`;

  it("is only there if it is turned on", async () => {
    const s = await start();
    const r = await s.call("/metrics");
    assert.deepEqual([r.status, r.body.code], [404, "NOT_FOUND"]);
    assert.match(r.body.detail, /--metrics/);
  });

  it("asks for the token", async () => {
    const s = await start({}, ["--metrics"], { APIWARD_TOKEN: "secret-1" });
    assert.equal((await s.call("/metrics")).status, 401);
    assert.equal((await read(s.url, { authorization: "Bearer secret-1" })).get(times("metrics", 401)), 1);
  });

  it("counts requests by operation and status, and problems by code, with nothing of the requests", async () => {
    const s = await start({}, ["--metrics", "--max-body", "1"]);
    await s.call("/v1/check?api=private-name", spec());
    await s.call("/v1/check", { spec: spec(), private_field: 1 });
    await s.call("/v1/precheck/batch", { items: [{ api: "private-name", spec: spec() }] });
    await s.call("/v1/private-path");
    await fetch(`${s.url}/v1/constructor`, { method: "POST" });
    await fetch(`${s.url}/v1/check`, { method: "POST", headers: { "content-type": "application/yaml" }, body: "x".repeat(1024 * 1024 + 1) }).catch(() => {});
    await s.call("/health");
    const { text, get, values } = await read(s.url);
    assert.deepEqual([times("check", 200), times("check", 400), times("precheck/batch", 200), times("other", 404), times("health", 200)].map(get), [1, 1, 1, 2, 1]);
    assert.deepEqual(["UNKNOWN_FIELD", "NOT_FOUND", "TOO_LARGE"].map((code) => get(`apiward_problems_total{code="${code}"}`)), [1, 2, 1]);
    assert.doesNotMatch(text, /private|constructor|Orders|listOrders/);
    // Each bucket has the ones before it, and the last one has all
    const buckets = [...values].filter(([k]) => k.startsWith('apiward_http_request_duration_seconds_bucket{operation="check",status="200"')).map(([, v]) => v);
    assert.deepEqual(buckets, [...buckets].sort((a, b) => a - b));
    assert.equal(buckets.at(-1), 1);
    assert.deepEqual(["apiward_requests_active", "apiward_requests_queued", "apiward_request_bytes_held", "apiward_rules_up_to_date"].map(get), [0, 0, 0, 1]);
    assert.ok(get("process_resident_memory_bytes")! > 1e6);
    assert.doesNotMatch(s.output(), /\/metrics|\/health/, "asked every few seconds, so they aren't in the log");
  });

  it("shows what waits, what was stopped, and whom nobody waited for", async () => {
    const s = await start({ ".apiward.yaml": slowRule(9) }, ["--metrics", "--workers", "1", "--timeout", "3"]);
    const left = new AbortController();
    const stopped = s.call("/v1/check", slow);
    const until = async (key: string, value: number) => {
      for (let i = 0; ; i++) {
        const now = await read(s.url);
        if (now.get(key) === value) return now;
        assert.ok(i < 300, `${key} is ${now.get(key)}, not ${value}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await until("apiward_requests_active", 1);
    const waits = fetch(`${s.url}/v1/check`, { method: "POST", headers: { "content-type": "application/yaml" }, body: slow, signal: left.signal }).catch(() => undefined);
    const busy = await until("apiward_requests_queued", 1);
    assert.deepEqual(["apiward_workers", "apiward_workers_max"].map(busy.get), [1, 1]);
    assert.ok(busy.get("apiward_request_bytes_held")! > 0);
    left.abort();
    await waits;
    const gone = await until(times("check", "cancelled"), 1);
    assert.equal(gone.get("apiward_requests_queued"), 0);
    assert.equal(gone.get('apiward_problems_total{code="BUSY"}'), undefined, "a client that leaves isn't a problem of the service");
    assert.equal((await stopped).status, 504);
    const after = await read(s.url);
    assert.deepEqual(['apiward_worker_stops_total{reason="timeout"}', 'apiward_problems_total{code="TIMEOUT"}', "apiward_requests_active"].map(after.get), [1, 1, 0]);
  });

  it("counts a file that the documentation doesn't have", async () => {
    const s = await start({}, ["--metrics", "--docs"]);
    const res = await fetch(`${s.url}/docs/nothing.js`);
    assert.deepEqual([res.status, res.headers.get("content-type"), ((await res.json()) as Json).code], [404, "application/problem+json", "NOT_FOUND"]);
    const { get } = await read(s.url);
    assert.deepEqual([get(times("docs", 404)), get('apiward_problems_total{code="NOT_FOUND"}')], [1, 1]);
  });

  it("says that the rules are old while they can't be read, and follows them again after that", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const s = await start({ "rules/.apiward.yaml": "extends: []\n" }, ["--metrics", "--config", "rules"]);
    const folder = join(s.dir, "rules");
    chmodSync(folder, 0);
    try {
      await s.until(/the new rules have a mistake/);
      assert.equal((await read(s.url)).get("apiward_rules_up_to_date"), 0);
      assert.equal((await s.call("/health")).body.rules.upToDate, false);
    } finally {
      chmodSync(folder, 0o700);
    }
    await s.until(/Rules loaded again/);
    assert.equal((await read(s.url)).get("apiward_rules_up_to_date"), 1);
  });

  it("follows the rules", async () => {
    const s = await start({ ".apiward.yaml": "extends: []\n" }, ["--metrics"]);
    const revision = (text: string) => /apiward_rules_info\{revision="([^"]+)"\} 1/.exec(text)?.[1];
    const first = await read(s.url);
    assert.equal(revision(first.text), (await s.call("/v1/rules")).body.revision);
    s.write(".apiward.yaml", "extends: [nonsense]\n");
    await s.until(/the new rules have a mistake/);
    const wrong = await read(s.url);
    assert.deepEqual([wrong.get("apiward_rules_up_to_date"), wrong.get('apiward_rules_reloads_total{result="failure"}'), revision(wrong.text)], [0, 1, revision(first.text)]);
    s.write(".apiward.yaml", "extends: [apiward:recommended]\n");
    await s.until(/Rules loaded again/);
    const right = await read(s.url);
    assert.deepEqual([right.get("apiward_rules_up_to_date"), right.get('apiward_rules_reloads_total{result="success"}')], [1, 1]);
    assert.notEqual(revision(right.text), revision(first.text));
    assert.ok(right.get("apiward_rules_loaded_timestamp_seconds")! >= first.get("apiward_rules_loaded_timestamp_seconds")!);
  });
});

describe("the contract of apiward serve", () => {
  it("has every operation", () => {
    const paths = Object.keys((describeService("x", true) as Json).paths);
    assert.deepEqual(Object.keys(OPERATIONS).filter((o) => !paths.includes(`/v1/${o}`)), []);
  });
  // rules-test.test.ts holds that one to the contract
  it("has nothing else that the tests above didn't use", () => assert.deepEqual(contract.unused(), ["POST /v1/rules/test"]));
});
