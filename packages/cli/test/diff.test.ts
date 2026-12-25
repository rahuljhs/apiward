import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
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
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it("skips the same folders in both versions of a GraphQL schema", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "apiward-folders-")));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: root, stdio: "ignore" });
    try {
      mkdirSync(join(root, "vendor/shop/dist"), { recursive: true });
      writeFileSync(join(root, "vendor/shop/a.graphql"), "type Query { a: Int }\n");
      writeFileSync(join(root, "vendor/shop/dist/b.graphql"), "type Copy { a: Int }\n");
      writeFileSync(join(root, ".apiward.yaml"), "apis:\n  shop: { files: ['vendor/**/*.graphql'] }\n");
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "base");
      const r = spawnSync(process.execPath, [main, "diff", "--base", "HEAD", "--format", "json"], { cwd: root, encoding: "utf8" });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.doesNotMatch(r.stdout, /Copy/);
      // Every way to write the pattern finds the old version
      const diff = () => spawnSync(process.execPath, [main, "diff", "--base", "HEAD"], { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
      const config = (pattern: string) => writeFileSync(join(root, ".apiward.yaml"), `apis:\n  shop: { files: ['${pattern}'] }\n`);
      const schema = (path: string, field: string) => writeFileSync(join(root, path), `type Query { ${field}: Int }\n`);
      const commit = () => (git("add", "-A"), git("commit", "-qm", "next"));
      const removed = (what: string) => {
        const { status, stdout, stderr } = diff();
        assert.equal(status, 2, what + stdout + stderr);
        assert.match(stdout, /Query\.a/, what);
      };
      for (const pattern of ["./vendor/shop/*.graphql", `${root.split(sep).join("/")}/vendor/shop/*.graphql`]) {
        config(pattern);
        schema("vendor/shop/a.graphql", "a");
        commit();
        schema("vendor/shop/a.graphql", "b");
        removed(pattern);
      }
      // The old pattern found nothing, and the new one names the same file
      config("vendor/*/dist/*.graphql");
      schema("vendor/shop/dist/b.graphql", "a");
      commit();
      config("vendor/shop/dist/*.graphql");
      schema("vendor/shop/dist/b.graphql", "b");
      removed("a corrected pattern");
      // What git ignores was never there, which doesn't make the API new
      mkdirSync(join(root, "build"));
      schema("build/s.graphql", "a");
      writeFileSync(join(root, ".gitignore"), "build/\n");
      config("build/*.graphql");
      commit();
      const ignored = diff();
      assert.equal(ignored.status, 3, ignored.stdout + ignored.stderr);
      assert.match(ignored.stdout, /git ignores its files[^]*1 API could not be compared/);
      assert.doesNotMatch(ignored.stdout, /No breaking changes/);
      // A change that adds the schema to git is fine
      mkdirSync(join(root, "src"));
      schema("src/s.graphql", "a");
      config("src/*.graphql");
      const added = diff();
      assert.equal(added.status, 0, added.stdout + added.stderr);
      assert.match(added.stdout, /new API/);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("lists changed descriptions with --descriptions, and always for APIs that extend apiward:agents", () => {
    const text = (summary: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/a": { get: { summary, responses: { "200": { description: "ok" } } } } } });
    const root = mkdtempSync(join(tmpdir(), "apiward-texts-"));
    const cli = (...args: string[]) => spawnSync(process.execPath, [main, "diff", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const commit = (...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: root, stdio: "ignore" });
    try {
      for (const f of ["one.json", "two.json"]) writeFileSync(join(root, f), text("Old"));
      writeFileSync(join(root, ".apiward.yaml"), "apis:\n  one: { entry: one.json }\n  two: { entry: two.json }\n");
      commit("init", "-q");
      commit("add", "-A");
      commit("commit", "-qm", "base");
      writeFileSync(join(root, "old.json"), text("Old"));
      for (const f of ["one.json", "two.json"]) writeFileSync(join(root, f), text("New"));
      const count = (r: { status: number | null; stdout: string; stderr: string }) => {
        assert.equal(r.status, 0, r.stdout + r.stderr);
        return r.stdout.match(/risky +The summary of GET \/a changed from "Old" to "New"/g)?.length ?? 0;
      };
      assert.equal(count(cli("--base", "HEAD")), 0);
      assert.equal(count(cli("--base", "HEAD", "--descriptions")), 2);
      assert.equal(count(cli("old.json", "one.json")), 0);
      assert.equal(count(cli("old.json", "one.json", "--descriptions")), 1);
      writeFileSync(join(root, ".apiward.yaml"), "extends: [apiward:agents]\napis:\n  one: { entry: one.json }\n  two: { entry: two.json }\n");
      assert.equal(count(cli("--base", "HEAD")), 2);
      assert.match(cli("--base", "HEAD", "--format", "markdown").stdout, /changed from "Old" to "New"/);
      // A pack that isn't installed could extend it too
      writeFileSync(join(root, ".apiward.yaml"), "extends: ['npm:missing-rules']\napis:\n  one: { entry: one.json }\n  two: { entry: two.json }\n");
      const missing = cli("--base", "HEAD");
      assert.equal(count(missing), 0);
      assert.match(missing.stderr, /a rule pack can't be read, so changed descriptions may only be listed with --descriptions: .*missing-rules/);
      assert.equal(cli("--base", "HEAD", "--descriptions").stderr, "");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("--base finds breaking changes in the same API version and exits 2", () => {
    writeFileSync(join(dir, "specs/v1.json"), spec({ withList: false, requiredParam: true }));
    const r = run("diff", "--base", "HEAD");
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /breaking GET \/orders was removed +operation-removed .*\(in HEAD\)/);
    assert.match(r.stdout, /breaking Required query parameter "region" was added to GET \/orders\/\{id\}/);
    const junit = run("diff", "--base", "HEAD", "--format", "junit");
    assert.equal(junit.status, 2);
    assert.match(junit.stdout, /<testsuites name="apiward diff" tests="2" failures="2" errors="0" skipped="0">/);
    assert.match(junit.stdout, /<testcase classname="v1" name="operation-removed GET \/orders" file="specs\/v1\.json" line="\d+">/);
  });

  it("JUnit says so when an API wasn't compared", () => {
    writeFileSync(join(dir, ".apiward.yaml"), "apis:\n  v1: { entry: specs/v1.json }\n  fresh: { entry: specs/fresh.json }\n");
    writeFileSync(join(dir, "specs/fresh.json"), spec({ withList: true, requiredParam: false }));
    const r = run("diff", "--base", "HEAD", "--api", "fresh", "--format", "junit");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /<testcase classname="fresh" name="can be compared">\n +<skipped message="new API \(not in HEAD\)">/);
    writeFileSync(join(dir, ".apiward.yaml"), "apis:\n  v1: { entry: specs/v1.json }\n");
    rmSync(join(dir, "specs/fresh.json"));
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
    rmSync(join(dir, ".apiward"), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  describe("APIs matched with the base revision's config", () => {
    const v1 = spec({ withList: true, requiredParam: false });
    const broken = spec({ withList: false, requiredParam: false });
    const config = (text: string) => writeFileSync(join(dir, ".apiward.yaml"), text);
    const remove = (...files: string[]) => files.forEach((f) => rmSync(join(dir, f), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    /** Commit a project with APIs v1 and v2, then start the "PR" from it. */
    const commitBase = (v2 = "{ entry: specs/v2.json }") => {
      remove("moved", ".apiward");
      mkdirSync(join(dir, "specs"), { recursive: true });
      writeFileSync(join(dir, "specs/v1.json"), v1);
      writeFileSync(join(dir, "specs/v2.json"), v1);
      config(`apis:\n  v1: { entry: specs/v1.json }\n  v2: ${v2}\n`);
      git("add", "-A");
      git("commit", "-qm", "two APIs", "--allow-empty");
    };

    it("an API removed from the config is a breaking change, and can be acknowledged", () => {
      commitBase();
      remove("specs/v2.json");
      config("apis:\n  v1: { entry: specs/v1.json }\n");
      const r = run("diff", "--base", "HEAD");
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /breaking API "v2" was removed from the project +api-removed +specs\/v2\.json:1:1 \(in HEAD\)/);
      assert.match(r.stdout, /to accept: - \{ change: api-removed, api: v2, subject: "v2", reason: "…" \}/);
      assert.doesNotMatch(r.stdout, /undefined/);
      assert.match(run("diff", "--base", "HEAD", "--format", "markdown").stdout, /API "v2" was removed/);
      assert.equal(run("diff", "--base", "HEAD", "--api", "v1").status, 0, "--api limits removals too");

      mkdirSync(join(dir, ".apiward"));
      writeFileSync(join(dir, ".apiward/waivers.yaml"), '- { change: api-removed, api: v2, subject: "v2", reason: "No clients left" }\n');
      const accepted = run("diff", "--base", "HEAD");
      assert.equal(accepted.status, 0, accepted.stdout);
      assert.match(accepted.stdout, /acknowledged: No clients left/);
    });

    it("removing it from the config alone counts; removing a retired API is allowed", () => {
      commitBase();
      config("apis:\n  v1: { entry: specs/v1.json }\n");
      assert.equal(run("diff", "--base", "HEAD").status, 2);
      commitBase("{ entry: specs/v2.json, status: retired }");
      config("apis:\n  v1: { entry: specs/v1.json }\n");
      const r = run("diff", "--base", "HEAD");
      assert.equal(r.status, 0, r.stdout);
      assert.match(r.stdout, /API "v2" was removed from the project \(allowed\)/);
    });

    it("a moved spec is compared with its old self; a renamed ID is not a removal", () => {
      commitBase();
      mkdirSync(join(dir, "moved"));
      writeFileSync(join(dir, "moved/v2.json"), broken);
      remove("specs/v2.json");
      config("apis:\n  renamed: { entry: specs/v1.json }\n  v2: { entry: moved/v2.json }\n");
      const r = run("diff", "--base", "HEAD");
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /GET \/orders was removed/);
      assert.doesNotMatch(r.stdout, /api-removed|new API|predecessor/);
    });

    it("an ID reused for a new version still compares each file with itself", () => {
      commitBase();
      writeFileSync(join(dir, "specs/v3.json"), broken);
      config("apis:\n  old: { entry: specs/v2.json }\n  v1: { entry: specs/v1.json }\n  v2: { entry: specs/v3.json, supersedes: old }\n");
      const r = run("diff", "--base", "HEAD");
      remove("specs/v3.json");
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /v2 \(compared with old, its predecessor/);
    });

    it("a spec that is missing but still configured is exit 3 and says so", () => {
      commitBase();
      remove("specs/v2.json");
      const r = run("diff", "--base", "HEAD");
      assert.equal(r.status, 3);
      assert.match(r.stdout, /v2: its entry file can't be read/);
    });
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
