/** Finds the commit to compare with, and makes sure it's in the local clone. */
import { execFileSync } from "node:child_process";

export interface PullEvent {
  readonly pull_request?: { readonly number: number; readonly base: { readonly sha: string }; readonly head: { readonly sha: string } };
  readonly merge_group?: { readonly base_sha: string };
}

export interface BaseOptions {
  readonly cwd: string;
  /** The `base` input: any git revision, e.g. origin/main. */
  readonly input: string;
  readonly event: PullEvent;
  readonly token: string;
  readonly serverUrl: string;
  readonly mergeBase: (base: string, head: string) => Promise<string>;
  readonly warn: (message: string) => void;
}

/** A commit SHA, or undefined when the event has nothing to compare with. */
export async function resolveBase(o: BaseOptions): Promise<string | undefined> {
  if (o.input !== "") {
    if (o.input.startsWith("-")) throw new Error(`base: "${o.input}" is not a git revision`);
    const local = commit(o.cwd, o.input);
    if (local !== undefined) return local;
    fetchRef(o, o.input.replace(/^(refs\/remotes\/)?origin\//, ""));
    const fetched = commit(o.cwd, "FETCH_HEAD");
    if (fetched === undefined) throw new Error(`base: "${o.input}" is not a commit`);
    return fetched;
  }

  let sha: string;
  if (o.event.pull_request !== undefined) {
    const pr = o.event.pull_request;
    const head = git(o.cwd, "rev-parse", "HEAD").trim();
    // The default checkout is GitHub's test merge, whose first parent is exactly
    // what the PR is merged into. Read it from the raw commit: a shallow clone
    // hides parents from `HEAD^1`. The event's base.sha can be older than that.
    const raw = git(o.cwd, "cat-file", "-p", "HEAD");
    const parents = [...raw.slice(0, raw.indexOf("\n\n")).matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1] as string);
    if (parents.length === 2 && parents[1] === pr.head.sha) {
      sha = parents[0] as string;
    } else {
      // The PR's own head is checked out: compare with where it branched off, or
      // everything added to the base since then would look removed.
      try {
        sha = await o.mergeBase(pr.base.sha, head);
      } catch (err) {
        o.warn(`Could not look up the merge base, so this compares with the tip of the base branch: ${(err as Error).message}`);
        sha = pr.base.sha;
      }
    }
  } else if (o.event.merge_group !== undefined) {
    sha = o.event.merge_group.base_sha;
  } else {
    return undefined;
  }
  if (commit(o.cwd, sha) === undefined) fetchRef(o, sha);
  return sha;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commit(cwd: string, rev: string): string | undefined {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`).trim();
  } catch {
    return undefined;
  }
}

function fetchRef(o: BaseOptions, ref: string): void {
  // --depth would turn a full clone into a shallow one, so only use it on a shallow one.
  const shallow = git(o.cwd, "rev-parse", "--is-shallow-repository").trim() === "true";
  const args = ["fetch", "--quiet", "--no-tags", ...(shallow ? ["--depth=1"] : []), "--end-of-options", "origin", ref];
  const run = (env: NodeJS.ProcessEnv) =>
    execFileSync("git", args, { cwd: o.cwd, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env } });
  try {
    run({});
  } catch (first) {
    // actions/checkout may not have kept its credentials (persist-credentials: false).
    // Passed through the environment so the token is never in the arguments.
    try {
      if (o.token === "") throw first;
      run({
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${o.serverUrl}/.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${o.token}`).toString("base64")}`,
      });
    } catch {
      throw new Error(`could not fetch the base revision ${ref}: ${String((first as { stderr?: unknown }).stderr ?? first).trim()}`);
    }
  }
}
