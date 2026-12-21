import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadPackManifest, parseNpmRef } from "@apiward/engine";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
let dir = "";
const run = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
const write = (path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const spec = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: { "/petOwners": { get: { responses: { "200": { description: "ok" } } } } },
});
const NPM = "node_modules/@acme/standards";

describe("rule packs (extends: local paths and npm, apiward.lock)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-packs-"));
    write("openapi.json", spec);
    write(`${NPM}/package.json`, '{ "name": "@acme/standards", "version": "2.1.0" }\n');
    write(`${NPM}/apiward-pack.yaml`, 'name: "@acme/standards"\nversion: 2.1.0\napiward: ">=0.1"\nrules: rules/*.yaml\n');
    write(
      `${NPM}/rules/naming.yaml`,
      `rules:
  acme/kebab-paths:
    severity: warn
    message: "{{property}} should be kebab-case"
    given: $.paths[*]~
    then: { function: pattern, match: "^(/[a-z0-9-]+)+$" }
`,
    );
    write("team/apiward-pack.yaml", 'name: team\nversion: 1.0.0\nextends: ["npm:@acme/standards@^2"]\nrules:\n  team/info-description:\n    message: "info needs a description"\n    given: $.info\n    then: { field: description, function: truthy }\n');
    write(".apiward.yaml", "extends: [./team]\napis:\n  pets: { entry: openapi.json }\nrules:\n  acme/kebab-paths: error\n");
  });
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it("runs rules from a local pack and the npm pack it extends; project overrides win; lock is written", () => {
    const r = run("check");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /error +\/petOwners should be kebab-case +acme\/kebab-paths/);
    assert.match(r.stdout, /info needs a description +team\/info-description/);
    assert.match(r.stderr, /wrote apiward\.lock/);
  });

  it("fails when a locked npm pack changes, until apiward lock", () => {
    appendFileSync(join(dir, NPM, "rules/naming.yaml"), "# changed\n");
    const r = run("check");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /@acme\/standards changed since apiward\.lock was written/);
    assert.equal(run("lock").status, 0);
    assert.equal(run("check").status, 1);
  });

  it("reports version and engine mismatches and unsupported references", () => {
    write(".apiward.yaml", 'extends: ["npm:@acme/standards@^3", "github:acme/x", "npm:@acme/missing"]\napis:\n  pets: { entry: openapi.json }\n');
    const r = run("check");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /@acme\/standards@2\.1\.0 is installed, but the config asks for \^3/);
    assert.match(r.stderr, /git and URL packs come after v1\.0/);
    assert.match(r.stderr, /pack @acme\/missing is not installed; run: npm install --save-dev @acme\/missing/);

    write(".apiward.yaml", 'apiward: ">=9"\napis:\n  pets: { entry: openapi.json }\n');
    assert.match(run("check").stderr, /this project needs Apiward >=9/);
  });

  it("detects extends cycles", () => {
    write("a/apiward-pack.yaml", "name: a\nversion: 1.0.0\nextends: [../b]\n");
    write("b/apiward-pack.yaml", "name: b\nversion: 1.0.0\nextends: [../a]\n");
    write(".apiward.yaml", "extends: [./a]\napis:\n  pets: { entry: openapi.json }\n");
    const r = run("check");
    assert.equal(r.status, 3);
    assert.match(r.stderr, /packs extend each other in a cycle: a → b → a/);
  });
});

describe("pack manifests", () => {
  it("validates name, version and engine range", () => {
    assert.ok(loadPackManifest("name: ok\nversion: 1.0.0\n", "file:///p/apiward-pack.yaml").manifest);
    const bad = loadPackManifest("name: Bad Name\nversion: one\napiward: '>=banana'\n", "file:///p/apiward-pack.yaml");
    assert.equal(bad.manifest, undefined);
    assert.ok(bad.errors.length > 0);
    assert.match(loadPackManifest("name: ok\nversion: one\n", "file:///p.yaml").errors[0]?.message ?? "", /not a semver version/);
  });

  it("parses npm references", () => {
    assert.deepEqual(parseNpmRef("npm:@acme/rules@^2"), { name: "@acme/rules", range: "^2" });
    assert.deepEqual(parseNpmRef("npm:rules"), { name: "rules", range: "*" });
    assert.equal(parseNpmRef("./rules"), undefined);
  });
});
