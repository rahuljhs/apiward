import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/** `check --base`: leaving out an API that did change would be a miss. */

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
let dir = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const run = (...args: string[]) => spawnSync(process.execPath, [main, "check", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
const checked = (...args: string[]): string[] => {
  const r = run("--base", "HEAD", "--format", "json", ...args);
  assert.ok(r.status === 0 || r.status === 1, r.stderr);
  return (JSON.parse(r.stdout) as { apis: { api: string }[] }).apis.map((a) => a.api);
};

const spec = (schema: string) => `openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: {}\ncomponents: { schemas: { X: ${schema} } }\n`;
const CONFIG = `extends: [./rules, apiward:kong]
apis:
  one: { entry: one.yaml, kong: [kong.yaml] }
  two: { entry: two.yaml }
  graph: { format: graphql, files: ["graph/*.graphql"] }
`;

describe("check --base", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-affected-"));
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    write(".apiward.yaml", CONFIG);
    write(".gitignore", "generated.yaml\n");
    write("rules/apiward-pack.yaml", "name: rules\nversion: 1.0.0\nrules: []\n");
    write("one.yaml", spec("{ $ref: shared/x.yaml }"));
    write("two.yaml", spec("{ type: string }"));
    write("shared/x.yaml", "type: string\n");
    write("kong.yaml", "plugins: []\n");
    write("graph/a.graphql", "type Query { a: Int }\n");
    write("graph/b.graphql", "type B { a: Int }\n");
  });
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  beforeEach(() => {
    // Each test starts from a commit with everything in it
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "state");
  });

  it("checks nothing when nothing changed, and says so", () => {
    const r = run("--base", "HEAD");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /3 APIs were not checked, because nothing changed for them since HEAD: one, two, graph/);
    assert.match(run("--base", "HEAD", "--format", "junit").stdout, /tests="1" failures="0"/);
  });

  it("checks an API when a file that it uses changed", () => {
    write("two.yaml", spec("{ type: integer }"));
    assert.deepEqual(checked(), ["two"]);
    assert.deepEqual(checked("--api", "one"), []);
  });

  it("follows references, decK files and baselines", () => {
    write("shared/x.yaml", "type: integer\n");
    assert.deepEqual(checked(), ["one"]);
    git("commit", "-qam", "x");
    write("kong.yaml", "plugins: [{ name: cors }]\n");
    assert.deepEqual(checked(), ["one"]);
    git("commit", "-qam", "kong");
    write(".apiward/baselines/two.json", '{ "version": 1, "api": "two", "issues": [] }\n');
    assert.deepEqual(checked(), ["two"]);
  });

  it("notices new and removed files of a pattern", () => {
    write("graph/c.graphql", "type C { a: Int }\n");
    assert.deepEqual(checked(), ["graph"]);
    git("add", "-A");
    git("commit", "-qm", "c");
    rmSync(join(dir, "graph/c.graphql"));
    assert.deepEqual(checked(), ["graph"]);
  });

  it("checks what git doesn't know, and what is missing", () => {
    write("two.yaml", spec("{ $ref: generated.yaml }"));
    write("generated.yaml", "type: string\n");
    git("commit", "-qam", "generated");
    assert.deepEqual(checked(), ["two"], "ignored by git, so it can't be compared");
    rmSync(join(dir, "generated.yaml"));
    const r = run("--base", "HEAD");
    assert.notEqual(r.status, 0, "a file that is missing at both isn't fine");
    write("two.yaml", spec("{ type: string }"));
  });

  it("checks everything when the config, the waivers or the rules changed", () => {
    const all = ["one", "two", "graph"];
    write(".apiward.yaml", `${CONFIG}# comment\n`);
    assert.deepEqual(checked(), all);
    git("commit", "-qam", "config");
    write("rules/more.yaml", "acme/title: { message: Title, given: $.info, then: { field: title, function: truthy } }\n");
    git("add", "-A");
    git("commit", "-qm", "a file that isn't used yet");
    write("rules/apiward-pack.yaml", "name: rules\nversion: 1.0.0\nrules: [more.yaml]\n");
    assert.deepEqual(checked(), all);
    git("commit", "-qam", "rules");
    write("rules/more.yaml", "acme/title: { message: Title, given: $.info, then: { field: version, function: truthy } }\n");
    assert.deepEqual(checked(), all);
  });

  it("checks everything when a rule file or a config that came first is gone", () => {
    const all = ["one", "two", "graph"];
    write("rules/apiward-pack.yaml", "name: rules\nversion: 1.0.0\nrules: [r/*.yaml]\n");
    write("rules/r/a.yaml", "acme/title: { message: Title, given: $.info, then: { field: contact, function: truthy } }\n");
    write("rules/r/b.yaml", "acme/title: off\n");
    git("add", "-A");
    git("commit", "-qm", "rules");
    assert.deepEqual(checked(), []);
    rmSync(join(dir, "rules/r/b.yaml"));
    assert.deepEqual(checked(), all);
    // Rules can be in any folder
    write("rules/apiward-pack.yaml", "name: rules\nversion: 1.0.0\nrules: ['r/**/*.yaml']\n");
    write("rules/r/dist/c.yaml", "acme/title: off\n");
    git("add", "-A");
    git("commit", "-qm", "rules in dist");
    assert.deepEqual(checked(), []);
    rmSync(join(dir, "rules/r/dist"), { recursive: true });
    assert.deepEqual(checked(), all);
    write(".apiward.yml", CONFIG);
    git("add", "-A");
    git("commit", "-qm", "two configs");
    assert.deepEqual(checked(), []);
    rmSync(join(dir, ".apiward.yaml"));
    assert.deepEqual(checked(), all);
    rmSync(join(dir, ".apiward.yml"));
    rmSync(join(dir, "rules/r"), { recursive: true });
    write("rules/apiward-pack.yaml", "name: rules\nversion: 1.0.0\nrules: []\n");
    write(".apiward.yaml", CONFIG);
  });

  it("checks an API that can't be read, although that isn't new", () => {
    rmSync(join(dir, "kong.yaml"));
    write(".apiward.yaml", CONFIG.replace("graph/*", "nothing/*"));
    git("add", "-A");
    git("commit", "-qm", "broken");
    const r = run("--base", "HEAD");
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /kong\.yaml/);
    assert.match(r.stdout + r.stderr, /graph: no files matched/);
    assert.match(r.stderr, /1 API was not checked.*: two/);
    write("kong.yaml", "plugins: []\n");
    write(".apiward.yaml", CONFIG);
  });

  it("takes no notice of line ends and a byte order mark", () => {
    git("config", "core.autocrlf", "false");
    write("two.yaml", `\uFEFF${spec("{ type: string }").replaceAll("\n", "\r\n")}`);
    write(".apiward.yaml", CONFIG.replaceAll("\n", "\r\n"));
    assert.deepEqual(checked(), []);
    write("two.yaml", spec("{ type: string }"));
    write(".apiward.yaml", CONFIG);
  });

  it("can't be combined with files, --fix or --watch, and needs a revision that exists", () => {
    for (const args of [["one.yaml"], ["--fix"], ["--watch"]]) assert.match(run("--base", "HEAD", ...args).stderr, /check --base chooses from the APIs of the project/);
    const r = run("--base", "nowhere");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /"nowhere" is not a git revision here/);
  });
});
