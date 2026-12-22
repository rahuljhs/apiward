import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Which commit the editor compares with. */

const run = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return (await run("git", args, { cwd, encoding: "utf8", windowsHide: true })).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface Base {
  readonly sha: string;
  /** What to call it: "origin/main". */
  readonly name: string;
}

/**
 * What `findBase` depends on, with one call of git: which commits HEAD and the branches are at. While it is
 * the same, so is the base. Undefined without a commit, or when there is no `wanted`.
 */
export function baseState(cwd: string, wanted: string): Promise<string | undefined> {
  if (wanted.startsWith("-")) return Promise.resolve(undefined);
  return wanted !== "" ? git(cwd, "rev-parse", "HEAD", `${wanted}^{commit}`) : git(cwd, "show-ref", "--head", "origin/HEAD", "main", "master");
}

/**
 * Where the current branch left `wanted`, or the main branch when that is empty. The tip of
 * the branch would be wrong: what others merged since would look like it's being undone here.
 * Undefined when there is nothing to compare with.
 */
export async function findBase(cwd: string, wanted: string): Promise<Base | undefined> {
  if (wanted.startsWith("-")) return undefined; // not an option for git
  if (wanted !== "") {
    const sha = (await git(cwd, "merge-base", "HEAD", wanted)) ?? (await git(cwd, "rev-parse", "--verify", "--quiet", `${wanted}^{commit}`));
    return sha === undefined ? undefined : { sha, name: wanted };
  }
  const remote = await git(cwd, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  for (const name of [...(remote !== undefined ? [remote] : []), "origin/main", "origin/master", "main", "master"]) {
    const sha = await git(cwd, "merge-base", "HEAD", name);
    if (sha !== undefined) return { sha, name };
  }
  const sha = await git(cwd, "rev-parse", "--verify", "--quiet", "HEAD");
  return sha === undefined ? undefined : { sha, name: "the last commit" };
}
