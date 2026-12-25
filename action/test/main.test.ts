// Runs the Action's entry point like a workflow would: a shallow clone of a
// pull request's test merge, and a local stand-in for the GitHub API.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { npmCommand } from "../src/npm.ts";
import { fileURLToPath, pathToFileURL } from "node:url";

const entry = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const cliMain = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));

const spec = (...paths: string[]) =>
  JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: Object.fromEntries(paths.map((p) => [p, { get: { responses: { "200": { description: "ok" } } } }])) }, null, 2);

interface Comment { id: number; body: string; html_url: string; user: { login: string } }

let dir = "";
let origin = "";
let tgz = "";
let server: Server;
let api = "";
let comments: Comment[] = [];
let denyWrites = false;
let mergeBaseSha = "";
const sha = { start: "", base: "", head: "", merge: "" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const write = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(origin, f), text);
  git(origin, "add", "-A");
  git(origin, "commit", "-qm", "x");
  return git(origin, "rev-parse", "HEAD");
};

/** A fresh shallow clone of one ref, as actions/checkout makes. */
function checkout(ref: string): string {
  const work = mkdtempSync(join(dir, "work-"));
  git(work, "init", "-q");
  git(work, "remote", "add", "origin", pathToFileURL(origin).href);
  git(work, "fetch", "-q", "--depth=1", "origin", ref);
  git(work, "checkout", "-q", "FETCH_HEAD");
  return work;
}

async function action(work: string, inputs: Record<string, string> = {}, event: object = { pull_request: { number: 5, base: { sha: sha.start }, head: { sha: sha.head } } }) {
  const files = mkdtempSync(join(dir, "run-"));
  for (const f of ["output", "summary"]) writeFileSync(join(files, f), "");
  writeFileSync(join(files, "event.json"), JSON.stringify(event));
  const child = spawn(process.execPath, [entry], {
    cwd: work,
    env: {
      ...process.env,
      GITHUB_EVENT_PATH: join(files, "event.json"),
      GITHUB_OUTPUT: join(files, "output"),
      GITHUB_STEP_SUMMARY: join(files, "summary"),
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_API_URL: api,
      GITHUB_GRAPHQL_URL: `${api}/graphql`,
      RUNNER_TEMP: files,
      APIWARD_VERSION: tgz,
      APIWARD_DIRECTORY: "api",
      APIWARD_CONFIG: "",
      APIWARD_CONTEXT: "ci",
      APIWARD_BASE: "",
      APIWARD_COMMENT: "true",
      APIWARD_ANNOTATIONS: "true",
      APIWARD_SARIF: "false",
      APIWARD_STRICT_CONFIG: "false",
      APIWARD_TOKEN: "secret-token",
      ...inputs,
    },
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  const outputs = Object.fromEntries(readFileSync(join(files, "output"), "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2))) as Record<string, string>;
  return { code, log, outputs, summary: readFileSync(join(files, "summary"), "utf8") };
}

describe("GitHub Action", () => {
  before(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "apiward-action-")));
    // A package named apiward whose CLI is this checkout's source, so no build or network is needed.
    const pkg = join(dir, "pkg");
    mkdirSync(pkg);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "apiward", version: "0.0.0", type: "module", bin: { apiward: "./main.js" } }));
    writeFileSync(join(pkg, "main.js"), `import ${JSON.stringify(pathToFileURL(cliMain).href)};\n`);
    const [npm, first] = npmCommand();
    execFileSync(npm, [...first, "pack", "--silent", "--pack-destination", dir], { cwd: pkg, stdio: "ignore" });
    tgz = join(dir, "apiward-0.0.0.tgz");

    // base:  start ── main gains /added-on-main
    // head:    └───── the PR removes /b
    origin = join(dir, "origin");
    mkdirSync(join(origin, "api"), { recursive: true });
    git(origin, "init", "-q", "-b", "main");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    sha.start = write({ "api/.apiward.yaml": "apis:\n  orders: { entry: v1.json }\n", "api/v1.json": spec("/a", "/b", "/c", "/d") });
    git(origin, "switch", "-qc", "pr");
    sha.head = write({ "api/v1.json": spec("/a", "/c", "/d") });
    git(origin, "switch", "-q", "main");
    sha.base = write({ "api/v1.json": spec("/a", "/b", "/c", "/d", "/added-on-main") });
    git(origin, "switch", "-q", "--detach");
    try { git(origin, "merge", "-q", "--no-ff", "--no-commit", "pr"); } catch { /* resolved below */ }
    sha.merge = write({ "api/v1.json": spec("/a", "/c", "/d", "/added-on-main") });
    git(origin, "branch", "merge", sha.merge);

    server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const url = req.url ?? "";
      if (req.headers.authorization !== "Bearer secret-token") return send(401, {});
      if (url === "/graphql") return send(200, { data: { viewer: { login: "github-actions[bot]" } } });
      if (url.includes("/compare/")) return mergeBaseSha ? send(200, { merge_base_commit: { sha: mergeBaseSha } }) : send(404, {});
      if (req.method === "GET") return send(200, comments);
      if (denyWrites) return send(403, { message: "Resource not accessible by integration" });
      const text = (JSON.parse(body) as { body: string }).body;
      if (req.method === "PATCH") {
        const c = comments.find((x) => url.endsWith(`/${x.id}`)) as Comment;
        c.body = text;
        return send(200, c);
      }
      const c = { id: comments.length + 1, body: text, html_url: "https://example.com/c", user: { login: "github-actions[bot]" } };
      comments.push(c);
      return send(201, c);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  beforeEach(() => {
    comments = [];
    denyWrites = false;
    mergeBaseSha = "";
  });

  it("test merge: compares with its real base, comments once, then updates", async () => {
    const work = checkout("merge");
    const r = await action(work, { APIWARD_SARIF: "true" });
    assert.equal(r.code, 2, r.log);
    assert.equal(r.outputs["breaking"], "1");
    assert.ok(comments[0]?.body.includes(`Compared with \`${sha.base.slice(0, 7)}\``));
    assert.match(comments[0]?.body ?? "", /GET \/b was removed/);
    // Added on main, not by this PR: must not show up.
    assert.doesNotMatch(comments[0]?.body ?? "", /added-on-main was/);
    // Line numbers come from the test merge, so links must too.
    assert.ok(comments[0]?.body.includes(`/blob/${sha.merge}/api/v1.json#L36`));
    assert.ok(comments[0]?.body.includes(`commit ${sha.head.slice(0, 7)}`));
    assert.match(r.log, /^::error file=api\/v1\.json,title=Breaking change in orders::/m);
    assert.match(r.summary, /GET \/b was removed/);
    assert.doesNotMatch(r.log, /secret-token/);
    assert.ok(JSON.parse(readFileSync(r.outputs["sarif-file"] ?? "", "utf8")).runs.length === 1);
    assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "true");

    // The break is acknowledged: the same comment turns green.
    mkdirSync(join(work, "api/.apiward"));
    writeFileSync(join(work, "api/.apiward/waivers.yaml"), '- change: operation-removed\n  api: orders\n  subject: "GET /b"\n  reason: planned\n');
    const again = await action(work);
    assert.equal(again.code, 0, again.log);
    assert.equal(comments.length, 1);
    assert.match(comments[0]?.body ?? "", /✅ Apiward/);
  });

  it("head checkout: compares with the merge base, not the tip of main", async () => {
    mergeBaseSha = sha.start;
    const r = await action(checkout("pr"), {}, { pull_request: { number: 5, base: { sha: sha.base }, head: { sha: sha.head } } });
    assert.equal(r.code, 2, r.log);
    assert.equal(r.outputs["breaking"], "1");
    assert.doesNotMatch(r.summary, /added-on-main/);
  });

  it("never edits someone else's comment, even with our marker", async () => {
    const work = checkout("merge");
    await action(work);
    const copied = { ...(comments[0] as Comment), id: 99, user: { login: "someone" } };
    comments = [copied];
    const before = copied.body;
    await action(work);
    assert.equal(comments.length, 2);
    assert.equal(copied.body, before);
  });

  it("read-only token (forks): warns, and keeps the check's own result", async () => {
    denyWrites = true;
    const r = await action(checkout("merge"));
    assert.equal(r.code, 2);
    assert.match(r.log, /::warning title=Apiward::Could not write the pull request comment/);
  });

  it("push event: rules only, no comment", async () => {
    const r = await action(checkout("main"), {}, {});
    assert.equal(r.code, 0, r.log);
    assert.match(r.summary, /Rules only/);
    assert.equal(comments.length, 0);
  });

  it("base input: a branch that isn't in the shallow clone is fetched", async () => {
    const r = await action(checkout("pr"), { APIWARD_BASE: "origin/main", APIWARD_COMMENT: "false" }, {});
    assert.equal(r.code, 2, r.log);
    assert.equal(r.outputs["breaking"], "2");
  });

  it("an unknown base or invalid config fails with exit 3 and says why", async () => {
    const work = checkout("merge");
    const badBase = await action(work, { APIWARD_BASE: "origin/nope", APIWARD_COMMENT: "false", APIWARD_ANNOTATIONS: "false" });
    assert.equal(badBase.code, 3);
    assert.match(badBase.summary, /could not fetch the base revision nope/);
    assert.match(badBase.log, /^::error title=Apiward could not finish::could not fetch the base revision nope/m); // in the log too
    writeFileSync(join(work, "api/.apiward.yaml"), "apis: 3\n");
    const badConfig = await action(work);
    assert.equal(badConfig.code, 3);
    assert.match(badConfig.summary, /Could not finish[\s\S]*apiward check/);
    assert.doesNotMatch(badConfig.summary, /apiward diff/);
  });

  it("warns about a rule that isn't there, and fails with strict-config", async () => {
    const work = checkout("main");
    const config = join(work, "api/.apiward.yaml");
    writeFileSync(config, `rules: { acme/x: warn }\n${readFileSync(config, "utf8")}`);
    const loose = await action(work, {}, {});
    assert.equal(loose.code, 0, loose.log);
    assert.match(loose.log, /^::warning title=Apiward::rules in \.apiward\.yaml: there is no rule "acme\/x"/m);
    const strict = await action(work, { APIWARD_STRICT_CONFIG: "true" }, {});
    assert.equal(strict.code, 3, strict.log);
    assert.match(strict.summary, /Apiward: 1 mistake in the config\n[\s\S]*#### Mistakes in the config\n\n- .*there is no rule/);
    assert.doesNotMatch(strict.summary + strict.log, /could not finish/i);
    assert.match(strict.log, /^::error title=Mistake in the config::/m);
  });
});
