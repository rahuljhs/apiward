import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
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
