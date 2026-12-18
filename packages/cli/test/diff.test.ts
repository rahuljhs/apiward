import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spec(opts: { withList: boolean; requiredParam: boolean }): string {
  return JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Orders", version: "1" },
      paths: {
        ...(opts.withList && { "/orders": { get: { responses: { "200": { description: "ok" } } } } }),
        "/orders/{id}": {
          get: {
            parameters: [
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              ...(opts.requiredParam ? [{ name: "region", in: "query", required: true, schema: { type: "string" } }] : []),
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    },
    null,
    2,
  );
}

let dir = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
const run = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

describe("apiward diff", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-diff-"));
    mkdirSync(join(dir, "specs"));
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    writeFileSync(join(dir, "specs/v1.json"), spec({ withList: true, requiredParam: false }));
    writeFileSync(join(dir, ".apiward.yaml"), "apis:\n  v1: { entry: specs/v1.json }\n");
    git("add", "-A");
    git("commit", "-qm", "base");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("--base finds breaking changes in the same API version and exits 2", () => {
    writeFileSync(join(dir, "specs/v1.json"), spec({ withList: false, requiredParam: true }));
    const r = run("diff", "--base", "HEAD");
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /breaking GET \/orders was removed +operation-removed .*\(in HEAD\)/);
    assert.match(r.stdout, /breaking Required query parameter "region" was added to GET \/orders\/\{id\}/);
  });

  it("a new API that supersedes an old one is compared with it, and its breaks are allowed", () => {
    writeFileSync(join(dir, "specs/v1.json"), spec({ withList: true, requiredParam: false }));
    writeFileSync(join(dir, "specs/v2.json"), spec({ withList: false, requiredParam: false }));
    writeFileSync(join(dir, ".apiward.yaml"), "apis:\n  v1: { entry: specs/v1.json }\n  v2: { entry: specs/v2.json, supersedes: v1 }\n");
    const r = run("diff", "--base", "HEAD");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /v2 \(compared with v1, its predecessor: breaking changes allowed\)/);
    assert.match(r.stdout, /GET \/orders was removed \(allowed\)/);
  });

  it("intentional breaks can be acknowledged in the waivers file, until they expire (FR-BC-4)", () => {
    writeFileSync(join(dir, ".apiward.yaml"), "apis:\n  v1: { entry: specs/v1.json }\n");
    writeFileSync(join(dir, "specs/v1.json"), spec({ withList: false, requiredParam: false }));
    const before = run("diff", "--base", "HEAD");
    assert.equal(before.status, 2);
    assert.match(before.stdout, /to accept: - \{ change: operation-removed, api: v1, subject: "GET \/orders", reason: "…" \}/);

    mkdirSync(join(dir, ".apiward"), { recursive: true });
    const ack = (expires: string) =>
      writeFileSync(
        join(dir, ".apiward/waivers.yaml"),
        `- { change: operation-removed, api: v1, subject: "GET /orders", reason: "Moved to /v2/orders", owner: "@team", expires: ${expires} }\n`,
      );
    ack("2999-01-01");
    const accepted = run("diff", "--base", "HEAD");
    assert.equal(accepted.status, 0, accepted.stdout);
    assert.match(accepted.stdout, /GET \/orders was removed \(acknowledged: Moved to \/v2\/orders\)/);
    ack("2000-01-01");
    assert.equal(run("diff", "--base", "HEAD").status, 2, "expired acknowledgements no longer apply");
    rmSync(join(dir, ".apiward"), { recursive: true, force: true });
  });

  it("two files; markdown changelog; bad revision is exit 3", () => {
    writeFileSync(join(dir, "old.json"), spec({ withList: true, requiredParam: false }));
    writeFileSync(join(dir, "new.json"), spec({ withList: false, requiredParam: false }));
    const md = run("diff", "old.json", "new.json", "--format", "markdown");
    assert.equal(md.status, 2);
    assert.match(md.stdout, /## Breaking changes \(1\)/);
    assert.equal(run("diff", "old.json", "new.json", "--successor").status, 0);
    assert.equal(run("diff", "--base", "no-such-ref").status, 3);
  });
});
