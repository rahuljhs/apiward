import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HostError, loadConfig, type Host, type ProjectConfig } from "@apiward/engine";
import { NodeHost } from "../src/node-host.ts";
import { prepareProject } from "../src/project.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const CONFIG = "apis:\n  shop: { entry: openapi.yaml }\n";
const FILES = { waivers: ".apiward/waivers.yaml", baseline: ".apiward/baselines/shop.json" };

describe("a waivers file or baseline that can't be read", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-unreadable-"));
    mkdirSync(join(dir, ".apiward/baselines"), { recursive: true });
    writeFileSync(join(dir, ".apiward.yaml"), CONFIG);
    writeFileSync(join(dir, "openapi.yaml"), "openapi: 3.1.0\ninfo: { title: T, version: '1' }\npaths: {}\n");
  });
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  const notes = async (failing: string, error: (uri: string) => Error) => {
    const { config } = loadConfig(CONFIG, "file:///repo/.apiward.yaml");
    const host: Host = {
      readText: (uri) => Promise.reject(uri.endsWith(failing) ? error(uri) : new HostError("not-found", uri)),
    };
    return (await prepareProject(config as ProjectConfig, host)).notes;
  };

  it("says nothing about files that aren't there", async () => {
    for (const file of Object.values(FILES)) assert.deepEqual(await notes(file, (uri) => new HostError("not-found", uri)), []);
  });

  it("names the file and the reason", async () => {
    for (const [kind, file] of Object.entries(FILES)) {
      const what = kind === "waivers" ? "waivers" : "shop: baseline";
      assert.deepEqual(await notes(file, (uri) => new HostError("denied", uri, `permission denied: ${uri}`)), [`${what} ignored: ${file} could not be read (permission denied)`]);
      assert.deepEqual(await notes(file, (uri) => new HostError("io", uri, "EIO: i/o error")), [`${what} ignored: ${file} could not be read (EIO: i/o error)`]);
      assert.deepEqual(await notes(file, () => new Error("broken")), [`${what} ignored: ${file} could not be read (broken)`]);
    }
  });

  it("names a file whose path can't be decoded", async () => {
    const { config } = loadConfig(`waivers: 50%.yaml\n${CONFIG}`, "file:///repo/.apiward.yaml");
    const { notes } = await prepareProject(config as ProjectConfig, new NodeHost());
    // On Windows, a path without a drive can't be read at all: there the baseline has a note too
    assert.match(notes.find((n) => n.startsWith("waivers")) ?? "", /^waivers ignored: 50%\.yaml could not be read/);
  });

  it("is reported by check and diff, and fails with --strict-config", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args], { cwd: dir });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "base");
    // Not UTF-8, which every system reports in the same way
    for (const file of Object.values(FILES)) {
      writeFileSync(join(dir, file), Buffer.from([0xff, 0xfe, 0xff]));
      const r = run("check", "--strict-config");
      assert.equal(r.status, 3, r.stdout + r.stderr);
      assert.ok(r.stderr.includes(`${file} could not be read (file is not valid UTF-8)`), r.stderr);
    }
    assert.match(run("diff", "--base", "HEAD").stderr, /waivers ignored: \.apiward\/waivers\.yaml could not be read/);
    // The way to repair a baseline
    const again = run("baseline");
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stderr, /waivers ignored/, "its issues are recorded for good");
    assert.doesNotMatch(run("check").stderr, /baseline ignored/);
  });

  it("reports a waiver in a description that can't be used, in every format", () => {
    const at = mkdtempSync(join(tmpdir(), "apiward-inline-"));
    try {
      const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { cwd: at, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
      writeFileSync(join(at, ".apiward.yaml"), CONFIG);
      writeFileSync(join(at, "openapi.yaml"), "openapi: 3.1.0\ninfo: { title: T, version: '1' }\nx-apiward-waive: [{ rule: apiward/servers-defined, reason: x, expire: 2027-01-01 }]\npaths: { /a: { get: { responses: { '200': { description: OK } } } } }\n");
      const problem = /shop: ignored waiver: unknown field "expire"; did you mean "expires"\?/;
      const text = run("check");
      assert.equal(`${text.stdout}${text.stderr}`.split("ignored waiver").length, 2, "once");
      assert.match(text.stdout, problem);
      const json = run("check", "--format", "json", "--strict-config");
      assert.equal(json.status, 3);
      assert.match(JSON.parse(json.stdout).configWarnings.join(), problem);
      assert.match(run("check", "--format", "sarif").stdout, /toolConfigurationNotifications[^]*ignored waiver/);
      assert.match(run("check", "--format", "junit").stderr, problem);
      assert.match(run("baseline").stderr, problem);
      writeFileSync(join(at, "t.har"), JSON.stringify({ log: { entries: [{ request: { method: "GET", url: "http://localhost/a", headers: [] }, response: { status: 200, headers: [], content: {} } }] } }));
      assert.match(run("verify", "t.har").stdout, problem);
      assert.match(run("verify", "t.har", "--format", "json").stderr, problem);
    } finally {
      rmSync(at, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});
