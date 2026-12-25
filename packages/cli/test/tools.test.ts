import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-tools-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const spec = (operations: number, text = "") => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: Object.fromEntries(Array.from({ length: operations }, (_, i) => [`/a${i}`, { get: { operationId: `get${i}`, description: text.repeat(i + 1), responses: { 200: { description: "" } } } }])) });
const files = { "a.json": spec(12, "Text. "), "b.json": spec(13, "Text. "), "g.graphql": "type Query { a: Int }\n", ".apiward.yaml": "extends: []\napis: { a: { entry: a.json }, g: { files: [g.graphql] } }\n" };
for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);

describe("apiward tools", () => {
  it("lists the largest operations of each API", () => {
    const { status, out } = run("tools");
    assert.equal(status, 0);
    assert.match(out, /^a: 12 operations, [\d,]+ characters\n +\d+ +\d+% {2}GET \/a11 {2}get11\n/);
    assert.match(out, /\n {2}and 2 more \(--all to list\)\n/);
    assert.match(out, /\ng: only OpenAPI descriptions can be measured\n/);
    assert.match(run("tools", "a.json", "--all").out, /GET \/a0 {2}get0/);
  });
  it("has a JSON format", () => {
    const { apis } = JSON.parse(run("tools", "--api", "a", "--format", "json").out);
    assert.equal(apis.length, 1);
    assert.equal(apis[0].tools.length, 12);
    assert.equal(apis[0].characters, apis[0].tools.reduce((n: number, t: { characters: number }) => n + t.characters, 0));
  });
  it("says when a reference leads nowhere", () => {
    writeFileSync(join(dir, "lost.json"), JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: { "/a": { put: { requestBody: { content: { "application/json": { schema: { $ref: "none.json#/A" } } } }, responses: {} } } } }));
    assert.match(run("tools", "lost.json").out, /1 reference leads nowhere, so the size is too small/);
  });
  it("says what can't be read", () => {
    assert.deepEqual([run("tools", "none.yaml").status, run("tools", "--api", "x").status, run("tools", "--format", "junit").status], [3, 3, 3]);
  });
  it("diff shows how the size changed, where it lists changed descriptions", () => {
    const line = /as tools for an AI agent: 12 → 13 operations, [\d,]+ → [\d,]+ characters \(\+\d+%\)/i;
    assert.match(run("diff", "a.json", "b.json", "--descriptions").out, line);
    assert.match(run("diff", "a.json", "b.json", "--descriptions", "--format", "markdown").out, line);
    assert.equal(JSON.parse(run("diff", "a.json", "b.json", "--descriptions", "--format", "json").out).apis[0].result.tools.after.operations, 13);
    assert.doesNotMatch(run("diff", "a.json", "b.json").out, /as tools/);
    assert.doesNotMatch(run("diff", "a.json", "a.json", "--descriptions").out, /as tools/);
  });
  it("fails above a limit, from the command line or of each API", () => {
    const { status, out } = run("tools", "--api", "a", "--max-characters", "100");
    assert.equal(status, 1);
    assert.match(out, /^a: 12 operations, [\d,]+ characters\n {2}✖ larger than the limit of 100 characters, by [\d,]+\n +\d+ +\d+% {2}GET/);
    const [size] = JSON.parse(run("tools", "a.json", "--format", "json").out).apis;
    assert.equal(run("tools", "a.json", "--max-characters", String(size.characters)).status, 0);
    assert.equal(run("tools", "a.json", "--max-characters", String(size.characters - 1)).status, 1);
    writeFileSync(join(dir, "limits.yaml"), `extends: []\napis: { a: { entry: a.json, tools: { maxCharacters: 100 } }, b: { entry: b.json }, g: { files: [g.graphql] } }\n`);
    const own = run("tools", "--config", "limits.yaml", "--format", "json");
    assert.equal(own.status, 1);
    assert.deepEqual(JSON.parse(own.out).apis.map((a: { maxCharacters?: number; overLimit?: true }) => [a.maxCharacters, a.overLimit]), [[100, true], [undefined, undefined], [undefined, undefined]]);
    assert.equal(run("tools", "--config", "limits.yaml", "--max-characters", "9999999").status, 0);
    for (const bad of ["0", "x", "1.5"]) assert.equal(run("tools", "a.json", "--max-characters", bad).status, 3, bad);
  });
  it("check fails above the limit of an API too", () => {
    const config = (more: string, limit = 100) => writeFileSync(join(dir, "check.yaml"), `extends: []\napis: { a: { entry: a.json, tools: { maxCharacters: ${limit} } }, b: { entry: b.json }, g: { files: [g.graphql], tools: { maxCharacters: 1 } } }\n${more}`);
    const check = (...more: string[]) => {
      const r = run("check", "--config", "check.yaml", "--format", "json", ...more);
      return { status: r.status, issues: r.status === 3 ? [] : (JSON.parse(r.out).issues as { ruleId: string; api: string; severity: string; message: string; fingerprint: string; suppressed?: object }[]), err: r.err };
    };
    config("");
    const { status, issues } = check();
    assert.deepEqual([status, issues.map((i) => [i.ruleId, i.api, i.severity])], [1, [["apiward/tools-limit", "a", "error"]]]);
    assert.match(issues[0]!.message, /^As tools for an AI agent, the API is larger than its limit of 100 characters: it has [\d,]+\. The largest: GET \/a11 \(\d+\), GET \/a10 \(\d+\), GET \/a9 \(\d+\)$/);
    config("", 9_999_999);
    assert.deepEqual([check().status, check().issues], [0, []]);
    config("rules: { apiward/tools-limit: warn }\n");
    assert.deepEqual([check("--strict-config").status, check().issues[0]?.severity], [0, "warn"]);
    config("gate: { mandatory: [specification] }\n");
    assert.deepEqual([check().status, check().issues.length], [0, 1]);
    config("gate: { mandatory: [apiward/tools-limit] }\n");
    assert.equal(check().status, 1);
    // An edit changes the size, not the problem
    config("");
    assert.equal(run("baseline", "--config", "check.yaml").status, 0);
    writeFileSync(join(dir, "a.json"), spec(12, "Texts. "));
    assert.equal(check().status, 0);
    const { openapi, ...others } = JSON.parse(spec(12, "Texts. "));
    writeFileSync(join(dir, "a.json"), JSON.stringify({ ...others, openapi }));
    assert.equal(check().status, 0);
    config("", 101);
    assert.equal(check().status, 1);
    writeFileSync(join(dir, "a.json"), files["a.json"]);
    rmSync(join(dir, ".apiward"), { recursive: true, force: true });
    // Without a limit, nothing is measured: a rule that does nothing must not look like one that passes
    const without = (more: string) => {
      writeFileSync(join(dir, "none.yaml"), `extends: []\napis: { a: { entry: a.json }, g: { files: [g.graphql], tools: { maxCharacters: 1 } } }\n${more}`);
      return run("check", "--config", "none.yaml", "--strict-config");
    };
    assert.match(without("gate: { mandatory: [apiward/tools-limit] }\n").err, /"apiward\/tools-limit" checks nothing without tools\.maxCharacters in an API/);
    writeFileSync(join(dir, "none.yaml"), "extends: []\napis: { a: { entry: a.json } }\nrules: { apiward/tools-limit: warn }\n");
    const strict = run("check", "--config", "none.yaml", "--strict-config");
    assert.deepEqual([strict.status, /"apiward\/tools-limit" does nothing without tools\.maxCharacters in an API/.test(strict.err)], [3, true]);
    assert.match(run("explain", "apiward/tools-limit").out, /How to fix: Shorten/);
  });
  it("shows which operations changed since an earlier result", () => {
    const api = (paths: object) => JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths });
    const get = (summary: string) => ({ get: { summary, responses: {} } });
    writeFileSync(join(dir, "c.json"), api({ "/same": get("A"), "/grows": get("A"), "/shrinks": get("A".repeat(50)), "/gone": get("A") }));
    assert.equal(run("tools", "c.json", "--format", "json", "--output", "before.json").status, 0);
    assert.match(run("tools", "c.json", "--compare", "before.json").out, /^c\.json: 4 operations, [\d,]+ characters\n {2}the same as in the earlier result\n/);
    writeFileSync(join(dir, "c.json"), api({ "/same": get("A"), "/grows": get("A".repeat(21)), "/shrinks": get("A".repeat(40)), "/new": get("A".repeat(300)) }));
    const { status, out } = run("tools", "c.json", "--compare", "before.json");
    assert.equal(status, 0);
    assert.match(out, /^c\.json: 4 operations, \d+ → [\d,]+ characters \(\+\d+%\)\n +\+\d+ +new {2}GET \/new\n +-\d+ +gone {2}GET \/gone\n +\+20 +\d+ → \d+ {2}GET \/grows\n +-10 +\d+ → \d+ {2}GET \/shrinks\n\n/);
    const limited = run("tools", "c.json", "--compare", "before.json", "--max-characters", "10");
    assert.equal(limited.status, 1);
    assert.match(limited.out, /\n\n {2}The largest:\n +\d+ +\d+% {2}GET \/new\n/);
    const [json] = JSON.parse(run("tools", "c.json", "--compare", "before.json", "--format", "json").out).apis;
    assert.deepEqual([json.compared.before.operations, json.compared.changed.length, json.compared.changed[1].operation, json.compared.changed[1].after], [4, 4, "GET /gone", undefined]);
    assert.match(run("tools", "a.json", "--compare", "before.json").out, /not compared: it isn't in the earlier result\n +\d+ +\d+% {2}GET/);
  });
  it("refuses another file for the comparison", () => {
    run("check", "a.json", "--format", "json", "--output", "check.json");
    assert.match(run("tools", "a.json", "--compare", "check.json").err, /isn't a result of "apiward tools --format json"/);
    assert.match(run("tools", "a.json", "--compare", "none.json").err, /none\.json can't be read; write it with "apiward tools --format json --output none\.json" first/);
    assert.equal(run("tools", "a.json", "--compare", "none.json").status, 3);
  });
});
