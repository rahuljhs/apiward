import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spec(withParam: boolean): string {
  return JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Orders", version: "1.0.0" },
    paths: {
      "/orders/{id}": {
        get: {
          operationId: "getOrder",
          ...(withParam && { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }),
          responses: { "200": { description: "The order" } },
        },
      },
    },
  });
}

let dir = "";
const run = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

describe("apiward CLI", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-cli-"));
    writeFileSync(join(dir, "clean.json"), spec(true));
    writeFileSync(join(dir, "bad.json"), spec(false));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("exits 0 on a clean spec", () => {
    const r = run("check", "clean.json");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /No problems in 1 API/);
  });

  it("exits 1 and names the rule for an undeclared path parameter", () => {
    const r = run("check", "bad.json");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /path-params-declared/);
    assert.match(r.stdout, /bad\.json:\d+:\d+/);
  });

  it("exits 3 for a missing file", () => {
    const r = run("check", "missing.json");
    assert.equal(r.status, 3);
    assert.match(r.stdout, /file not found/);
  });

  it("upgrades a file in place, to another file, or not at all", () => {
    const old = 'openapi: 3.0.0 # v\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents:\n  schemas:\n    A: { nullable: true, type: string }\n';
    const now = old.replace("3.0.0", "3.1.0").replace("nullable: true, type: string", 'type: [string, "null"]');
    const read = (name: string) => readFileSync(join(dir, name), "utf8");
    writeFileSync(join(dir, "old.yaml"), old);
    const dry = run("upgrade", "old.yaml", "--dry-run");
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /^Would upgrade old\.yaml from 3\.0\.0 to 3\.1\.0\n\n {2}Compared with before: nothing changes for clients\.\n/);
    assert.equal(read("old.yaml"), old);
    assert.equal(run("upgrade", "old.yaml", "--output", "new.yaml").status, 0);
    assert.deepEqual([read("old.yaml"), read("new.yaml")], [old, now]);
    assert.equal(run("upgrade", "old.yaml", "--to", "3.2").status, 0);
    assert.equal(read("old.yaml"), now.replace("3.1.0", "3.2.0"));
    const again = run("upgrade", "old.yaml");
    assert.deepEqual([again.status, again.stdout], [0, "old.yaml is OpenAPI 3.2.0 already\n\n"]);
    assert.equal(run("upgrade", "old.yaml", "--to", "3.1").status, 3);
    assert.equal(run("upgrade", "old.yaml", "--to", "4").status, 3);
    assert.equal(run("upgrade", "missing.yaml").status, 3);
  });

  it("upgrades the APIs of a project, and says where rule IDs change", () => {
    const project = mkdtempSync(join(dir, "project-"));
    const api = 'openapi: 3.0.0\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents:\n  schemas:\n    A: { $ref: "shared.yaml#/S" }\n';
    writeFileSync(join(project, ".apiward.yaml"), "apis:\n  a: { entry: a.yaml }\n  b: { entry: b.yaml }\n  g: { files: [g.graphql] }\nrules:\n  oas3.0/examples-valid: warn\n");
    for (const f of ["a.yaml", "b.yaml"]) writeFileSync(join(project, f), api);
    writeFileSync(join(project, "shared.yaml"), "S: { type: string, nullable: true }\n");
    writeFileSync(join(project, "g.graphql"), "type Query { a: Int }\n");
    const r = spawnSync(process.execPath, [main, "upgrade"], { cwd: project, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Upgraded a from 3\.0\.0 to 3\.1\.0 in 2 files[^]*Upgraded b from 3\.0\.0 to 3\.1\.0\n[^]*check the ones in \.apiward\.yaml/);
    assert.equal(readFileSync(join(project, "shared.yaml"), "utf8"), 'S: { type: [string, "null"] }\n');
  });

  it("writes SARIF 2.1.0", () => {
    const r = run("check", "bad.json", "--format", "sarif");
    const log = JSON.parse(r.stdout);
    assert.equal(log.version, "2.1.0");
    assert.equal(log.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "bad.json");
  });

  it("writes JSON to a file with --output", () => {
    const r = run("check", "clean.json", "--format", "json", "--output", "out.json");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  });

  it("explains a rule", () => {
    const r = run("explain", "oas3.1/path-params-declared");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Why it matters/);
  });

  it("prints help and rejects bad usage", () => {
    assert.equal(run("--help").status, 0);
    assert.equal(run("check").status, 3);
    assert.equal(run("check", "clean.json", "--format", "xml").status, 3);
    assert.equal(run("frobnicate").status, 3);
  });
});
