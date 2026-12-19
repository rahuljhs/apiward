// The first minutes with Apiward in real open-source projects: `init`, `check` and `diff --base`, as a user runs them.
//
//   node scripts/projects.ts fetch            get the pinned projects (only descriptions, ~400 MB) into vendor/projects/repos/ (gitignored)
//   node scripts/projects.ts [run] [name…]    run Apiward in each and compare with expected.json
//   node scripts/projects.ts run --update     accept the new results after reviewing them
//
// Nothing of these projects is executed: only their JSON, YAML and GraphQL files are checked out.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

interface Project {
  readonly name: string;
  readonly repo: string;
  /** The description that older revisions are fetched for. */
  readonly path: string;
  readonly commit: string;
  /** Earlier revisions to compare with, newest first. */
  readonly older: readonly string[];
}

const dir = fileURLToPath(new URL("../vendor/projects/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/cli/src/main.ts", import.meta.url));
const exec = promisify(execFile);
const args = process.argv.slice(2);
const command = args[0] === "fetch" || args[0] === "run" ? args.shift() : "run";
const update = args.includes("--update");
const names = args.filter((a) => !a.startsWith("--"));
const projects = (JSON.parse(readFileSync(`${dir}manifest.json`, "utf8")) as Project[]).filter((p) => names.length === 0 || names.includes(p.name));
const home = (p: Project) => `${dir}repos/${p.name}`;

/** Run `work` for each project, a few at a time. */
async function each(count: number, work: (p: Project) => Promise<void>): Promise<void> {
  const queue = [...projects];
  await Promise.all(Array.from({ length: count }, async () => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) await work(p);
  }));
}

if (command === "fetch") await fetchAll();
else await run();

async function fetchAll(): Promise<void> {
  await each(4, async (p) => {
    const cwd = home(p);
    // No large-file filters or hooks: the projects' own git settings have no say here
    const git = (...a: string[]) => exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "filter.lfs.smudge=cat", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", ...a], { cwd, maxBuffer: 1 << 26 });
    if (!existsSync(`${cwd}/.git`)) {
      mkdirSync(cwd, { recursive: true });
      await git("init", "-q");
      await git("remote", "add", "origin", `https://github.com/${p.repo}`);
      await git("sparse-checkout", "set", "--no-cone", "*.json", "*.yaml", "*.yml", "*.graphql", "*.graphqls", "*.gql");
    }
    await git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", p.commit, ...p.older);
    await git("checkout", "-q", "--force", p.commit);
    console.log(`✔ ${p.name}`);
  });
}

async function run(): Promise<void> {
  const expectedPath = `${dir}expected.json`;
  const expected = (existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, "utf8")) : {}) as Record<string, unknown>;
  const actual: Record<string, unknown> = {};
  const failures: string[] = [];
  await each(Math.max(1, Math.min(6, availableParallelism() - 2)), async (p) => {
    if (!existsSync(`${home(p)}/.git`)) {
      failures.push(`${p.name}: not downloaded; run "node scripts/projects.ts fetch"`);
      return;
    }
    const started = Date.now();
    const aw = async (...a: string[]): Promise<{ code: number; out: string; err: string }> => {
      try {
        const r = await exec(process.execPath, [cli, ...a], { cwd: home(p), maxBuffer: 1 << 29, env: { ...process.env, NO_COLOR: "1" } });
        return { code: 0, out: r.stdout, err: r.stderr };
      } catch (e) {
        const r = e as { code?: unknown; stdout?: string; stderr?: string };
        if (typeof r.code !== "number") throw e;
        return { code: r.code, out: r.stdout ?? "", err: r.stderr ?? "" };
      }
    };
    rmSync(`${home(p)}/.apiward.yaml`, { force: true });
    const init = await aw("init");
    const check = await aw("check", "--format", "json");
    const text = await aw("check");
    const diffs: string[] = [];
    for (const sha of p.older) {
      const d = await aw("diff", "--base", sha, "--format", "json");
      if (d.code > 2) failures.push(`${p.name}: diff with ${sha.slice(0, 12)} failed: ${d.err.trim().split("\n")[0]}`);
      const apis = d.out === "" ? [] : (JSON.parse(d.out) as { apis: { result?: { summary: { breaking: number; risky: number; safe: number } } }[] }).apis;
      const sum = (k: "breaking" | "risky" | "safe") => apis.reduce((n, a) => n + (a.result?.summary[k] ?? 0), 0);
      diffs.push(`${sha.slice(0, 12)}: ${sum("breaking")} breaking, ${sum("risky")} risky, ${sum("safe")} safe`);
    }
    if (init.code !== 0 || check.code > 1) failures.push(`${p.name}: ${(init.err || check.err).trim().split("\n")[0]}`);
    const rules: Record<string, number> = {};
    for (const i of (JSON.parse(check.out || '{"issues":[]}') as { issues: { severity: string; ruleId: string }[] }).issues) {
      const key = `${i.severity} ${i.ruleId}`;
      rules[key] = (rules[key] ?? 0) + 1;
    }
    actual[p.name] = {
      init: init.out.trimEnd().split("\n").slice(1, -1),
      check: Object.fromEntries(Object.entries(rules).sort(([a], [b]) => (a < b ? -1 : 1))),
      linesOfText: text.out.split("\n").length,
      diff: diffs,
    };
    console.log(`  ${p.name}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  });
  for (const p of projects) {
    const now = actual[p.name];
    if (now === undefined || update || JSON.stringify(now) === JSON.stringify(expected[p.name])) continue;
    failures.push(`${p.name}: not as expected. Now:\n${JSON.stringify(now, null, 2)}`);
  }
  if (update) {
    writeFileSync(expectedPath, `${JSON.stringify(Object.fromEntries(Object.entries({ ...expected, ...actual }).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`);
    console.log("✔ expected.json updated");
  }
  for (const f of failures) console.log(`✖ ${f}`);
  if (failures.length > 0) process.exitCode = 1;
  else if (!update) console.log(`✔ ${projects.length} projects as expected`);
}
