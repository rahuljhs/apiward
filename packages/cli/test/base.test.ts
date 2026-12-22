import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { baseState, findBase } from "../src/base.ts";

const cleanup: string[] = [];
after(() => cleanup.forEach((dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })));

function repository() {
  const dir = mkdtempSync(join(tmpdir(), "apiward-base-"));
  cleanup.push(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "main");
  return { dir, git, commit: (message: string) => git("commit", "-q", "--allow-empty", "-m", message) };
}

test("the state changes whenever the base can, and only then", async () => {
  const { dir, git, commit } = repository();
  assert.deepEqual([await baseState(dir, ""), await findBase(dir, "")], [undefined, undefined], "no commit yet");
  assert.equal(await baseState(tmpdir(), ""), "no repository");
  commit("one");
  const states = [await baseState(dir, "")];
  const moved = async (what: string) => {
    const state = await baseState(dir, "");
    assert.ok(state !== undefined && state !== states.at(-1), what);
    states.push(state);
  };
  assert.equal(await baseState(dir, ""), states[0]);
  git("branch", "other");
  assert.equal(await baseState(dir, ""), states[0], "a branch that doesn't count");
  commit("two");
  await moved("a commit");
  git("switch", "-q", "other");
  await moved("another branch");
  git("update-ref", "refs/remotes/origin/trunk", "main");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  await moved("the main branch of the remote is known");
  assert.equal((await findBase(dir, ""))?.name, "origin/trunk");
  git("update-ref", "refs/remotes/origin/trunk", "other");
  await moved("a fetch");
});

test("the state follows a revision that was asked for", async () => {
  const { dir, git, commit } = repository();
  commit("one");
  assert.equal(await baseState(dir, "release"), undefined);
  assert.equal(await baseState(dir, "--output=x"), undefined);
  git("branch", "release");
  const before = await baseState(dir, "release");
  assert.ok(before !== undefined);
  commit("two");
  assert.notEqual(await baseState(dir, "release"), before);
});

test("nothing is remembered in a shallow clone: fetching the rest moves no branch", async () => {
  const { dir, git, commit } = repository();
  commit("one");
  git("switch", "-q", "-c", "work");
  commit("two");
  git("switch", "-q", "main");
  commit("three");
  const clone = join(dir, "clone");
  git("clone", "-q", "--depth", "1", "--no-single-branch", "-b", "work", pathToFileURL(dir).href, clone);
  assert.equal(await baseState(clone, ""), undefined);
  assert.equal((await findBase(clone, ""))?.sha, git("rev-parse", "work"));
  git("-C", clone, "fetch", "-q", "--unshallow");
  assert.ok((await baseState(clone, "")) !== undefined);
  assert.equal((await findBase(clone, ""))?.sha, git("rev-parse", "main~1"));
});

test("a broken branch of someone else doesn't hide the base", async () => {
  const { dir, git, commit } = repository();
  commit("one");
  mkdirSync(join(dir, ".git", "refs", "remotes", "fork"), { recursive: true });
  writeFileSync(join(dir, ".git", "refs", "remotes", "fork", "main"), `${"1".repeat(40)}\n`);
  assert.equal(await baseState(dir, ""), undefined, "so it is looked up each time");
  assert.equal((await findBase(dir, ""))?.sha, git("rev-parse", "main"));
});

test("a git that is stopped is no answer", { skip: process.platform === "win32" }, async () => {
  const { dir, commit } = repository();
  commit("one");
  const bin = mkdtempSync(join(tmpdir(), "apiward-git-"));
  cleanup.push(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\nkill -9 $$\n");
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env["PATH"];
  process.env["PATH"] = `${bin}${delimiter}${path}`;
  try {
    await assert.rejects(baseState(dir, ""));
    await assert.rejects(findBase(dir, ""));
  } finally {
    process.env["PATH"] = path;
  }
});
