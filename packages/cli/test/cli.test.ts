import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
