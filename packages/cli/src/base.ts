import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** Which commit the editor compares with. */

const run = promisify(execFile);

/** How git ended, and what it wrote. Throws when it couldn't run to its end, which says nothing about the repository. */
async function ask(cwd: string, ...args: string[]): Promise<{ readonly code: number; readonly out: string }> {
  try {
    return { code: 0, out: (await run("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 26 })).stdout.trim() };
  } catch (err) {
    const { code } = err as { code?: unknown };
    if (typeof code === "number") return { code, out: "" };
    if (code === "ENOENT") return { code: 127, out: "" }; // git isn't installed
    throw err;
  }
}

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  return (await ask(cwd, ...args)).out || undefined;
}

export interface Base {
  readonly sha: string;
  /** What to call it: "origin/main". */
  readonly name: string;
}

/**
 * What `findBase` depends on, asked quickly: which commits HEAD and the branches are at. While it is the
 * same, so is the base. Undefined when that isn't certain. Throws like `findBase`.
 */
export async function baseState(cwd: string, wanted: string): Promise<string | undefined> {
  if (wanted.startsWith("-")) return undefined;
  const [shallow, refs] = await Promise.all([
    ask(cwd, "rev-parse", "--is-shallow-repository"),
    wanted !== "" ? ask(cwd, "rev-parse", "HEAD", `${wanted}^{commit}`) : ask(cwd, "show-ref", "--head", "origin/HEAD", "main", "master"),
  ]);
  if (shallow.code !== 0) return "no repository";
  // Fetching more of the history can change the base, and moves no branch
  if (shallow.out !== "false") return undefined;
  return refs.code === 0 ? refs.out : undefined;
}

/**
 * Where the current branch left `wanted`, or the main branch when that is empty. The tip of
 * the branch would be wrong: what others merged since would look like it's being undone here.
 * Undefined when there is nothing to compare with. Throws when git couldn't run, such as with too many open files.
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
