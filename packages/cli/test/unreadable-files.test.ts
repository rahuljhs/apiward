import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HostError, loadConfig, type Host, type ProjectConfig } from "@apiward/engine";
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
    assert.doesNotMatch(run("check").stderr, /baseline ignored/);
  });
});
