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
});
