import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sandboxUnsupported } from "../src/sandbox/index.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-explain-")));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(temp, "p-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const explain = (...args: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, "explain", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  return { dir, explain };
}

const PACK = `name: team-rules
version: 1.0.0
rules:
  team/pattern-is-portable:
    message: "This pattern uses a lookahead"
    why: "Our clients are written in Go."
    howToFix: "Use two patterns."
    severity: error
    given: { type: Schema }
    then: { field: pattern, function: pattern, notMatch: "x" }
  team/other:
    message: "Other"
    given: { type: Schema }
    then: { field: title, function: truthy }
`;
const CONFIG = `extends: [apiward:recommended, ./rules]
rules:
  team/other: info
  own/title:
    message: "No title"
    docs: https://example.com/title
    severity: { dev: warn, ci: error }
    given: { type: Schema }
    then: { field: title, function: truthy }
apis:
  a: { entry: a.yaml, rules: { team/other: off } }
`;
const files = { ".apiward.yaml": CONFIG, "rules/apiward-pack.yaml": PACK, "a.yaml": "openapi: 3.1.0\n" };

describe("apiward explain", () => {
  const p = project(files);

  it("knows the rules of the project's packs, with the file that has them", () => {
    const r = p.explain("team/pattern-is-portable");
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /Severity: {2}error\n/);
    assert.match(r.out, /Defined in: rules\/apiward-pack\.yaml\n/);
    assert.match(r.out, /Why it matters: Our clients are written in Go\./);
    assert.match(r.out, /How to fix: Use two patterns\./);
    assert.doesNotMatch(r.out, /Docs:/);
  });

  it("knows those of the config, and the severities that the project uses", () => {
    const own = p.explain("own/title").out;
    assert.match(own, /Severity: {2}dev: warn, ci: error\n/);
    assert.match(own, /Defined in: \.apiward\.yaml\n/);
    assert.match(own, /Docs: https:\/\/example\.com\/title/);
    assert.match(p.explain("team/other").out, /Severity: {2}info or off\n/);
  });

  it("knows those in TypeScript", () => {
    const rule = 'export default { id: "team/code", why: "Because.", message: "x", given: { type: "Info" }, check: () => {} };\n';
    const { explain } = project({ ...files, "rules/code.ts": rule, ".apiward.yaml": "extends: []\nrules:\n  team/code: { module: ./rules/code.ts }\napis: { a: { entry: a.yaml } }\n" });
    const r = explain("team/code");
    const all = explain();
    assert.equal(all.status, 0, all.err);
    if (sandboxUnsupported() !== undefined) {
      // Such as Node 24: the others are still there
      assert.equal(r.status, 3);
      for (const { err } of [r, all]) assert.match(err, /rules in TypeScript or JavaScript are left out: .*Node/);
      return;
    }
    assert.ok(all.out.includes("team/code\n"));
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /Defined in: rules\/code\.ts\n/);
    assert.match(r.out, /Why it matters: Because\./);
  });

  it("names only the closest rules for an ID that it doesn't know", () => {
    const typo = p.explain("team/pattern-is-portabel");
    assert.equal(typo.status, 3);
    assert.equal(typo.err, 'Unknown rule: team/pattern-is-portabel\nDid you mean:\n  team/pattern-is-portable\nTo list all rules, run "apiward explain" without an ID.\n');
    assert.match(p.explain("oas/path-params-declared").err, /Did you mean:\n {2}oas3\.0\/path-params-declared\n {2}oas3\.1/);
    assert.equal(p.explain("team/nothing-like-it").err.split("\n").length, 3);
  });

  it("lists all rules without an ID", () => {
    const r = p.explain();
    const all = r.out.trim().split("\n");
    assert.equal(r.status, 0, r.err);
    for (const id of ["own/title", "team/other", "oas3.1/pattern-valid", "agents/operation-id-is-tool-name"]) assert.ok(all.includes(id), id);
    assert.deepEqual(all, [...new Set(all)].sort());
  });

  it("needs no config for built-in rules, not even one without mistakes, and says what is wrong for others", () => {
    const broken = project({ ".apiward.yaml": "extends: [./gone]\napis: { a: { entry: a.yaml } }\n" });
    assert.equal(broken.explain("oas3.1/pattern-valid").status, 0);
    const r = broken.explain("team/x");
    assert.equal(r.status, 3);
    assert.match(r.err, /\.\/gone/);
    assert.equal(p.explain("a/b", "c/d").status, 3);
  });

  it("doesn't write a lock file", () => {
    const npm = project({
      ".apiward.yaml": 'extends: ["npm:@acme/standards"]\napis: { a: { entry: a.yaml } }\n',
      "node_modules/@acme/standards/package.json": '{ "name": "@acme/standards", "version": "1.0.0" }',
      "node_modules/@acme/standards/apiward-pack.yaml": PACK.replace("team-rules", '"@acme/standards"'),
    });
    const r = npm.explain("team/pattern-is-portable");
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /Defined in: node_modules\/@acme\/standards\/apiward-pack\.yaml/);
    assert.equal(existsSync(join(npm.dir, "apiward.lock")), false);
  });
});
