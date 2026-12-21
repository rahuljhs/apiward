import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { GitRevisionHost } from "../src/diff.ts";

describe("reading files of a revision", () => {
  const dir = mkdtempSync(join(tmpdir(), "apiward-git-files-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
  const big = `${"é✓\n".repeat(400_000)}end`;
  const uri = (p: string) => pathToFileURL(join(dir, p)).href;
  before(() => {
    mkdirSync(join(dir, "many"));
    for (let i = 0; i < 300; i++) writeFileSync(join(dir, `many/${i}.yaml`), `n: ${i}\n`);
    writeFileSync(join(dir, "big.txt"), big);
    writeFileSync(join(dir, "empty.txt"), "");
    writeFileSync(join(dir, "with space é.txt"), "x");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "first");
    writeFileSync(join(dir, "many/1.yaml"), "changed\n");
  });
  const hosts: GitRevisionHost[] = [];
  const opened = (host: GitRevisionHost) => (hosts.push(host), host);
  after(async () => {
    for (const h of hosts) h.close();
    await new Promise((r) => setTimeout(r, 200));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it("gives each file its own text, read together or one after the other", async () => {
    const host = opened(new GitRevisionHost("HEAD", dir));
    const texts = await Promise.all([host.readText(uri("big.txt")), ...Array.from({ length: 300 }, (_, i) => host.readText(uri(`many/${i}.yaml`))), host.readText(uri("empty.txt"))]);
    assert.ok(texts[0] === big);
    assert.deepEqual(texts.slice(1, 301), Array.from({ length: 300 }, (_, i) => `n: ${i}\n`));
    assert.equal(texts.at(-1), "");
    assert.equal(await host.readText(uri("with space é.txt")), "x");
  });

  it("says which files aren't there, also between ones that are", async () => {
    const host = opened(new GitRevisionHost("HEAD", dir));
    const results = await Promise.allSettled(["many/2.yaml", "none.yaml", "many", "two\nlines", "many/3.yaml"].map((p) => host.readText(uri(p))));
    assert.deepEqual(results.map((r) => (r.status === "fulfilled" ? r.value : (r.reason as { code: string }).code)), ["n: 2\n", "not-found", "not-found", "not-found", "n: 3\n"]);
  });

  it("starts again after git was ended", async () => {
    const host = opened(new GitRevisionHost("HEAD", dir));
    assert.equal(await host.readText(uri("many/4.yaml")), "n: 4\n");
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(await host.readText(uri("many/5.yaml")), "n: 5\n");
  });
});
