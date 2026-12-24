/**
 * Does an AI agent do better with `apiward mcp`? Gives Claude Code the same tasks with and without it.
 *
 *   node bench/agents/run.ts --version 0.43.0 --out <folder> [--review 1-12] [--large 101-106] [--extend 1-8]
 *                            [--model sonnet] [--at-once 6] [--stop-at 25]
 *
 * It uses up the Claude limit of whoever runs it. A run that is complete in the folder isn't done again, so it can go
 * on after it was stopped; `--stop-at` is the most that all runs together may cost, in dollars.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { read, report } from "./score.ts";
import { EXTEND, extend, REVIEW, review, yaml } from "./tasks.ts";

const { values: o } = parseArgs({ options: { version: { type: "string" }, out: { type: "string" }, review: { type: "string" }, large: { type: "string" }, extend: { type: "string" }, model: { type: "string", default: "sonnet" }, "at-once": { type: "string", default: "6" }, "stop-at": { type: "string", default: "25" } } });
if (o.version === undefined || o.out === undefined) throw new Error("give --version and --out");
const out = resolve(o.out);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const tool = join(out, "tool");
if (!existsSync(join(tool, "node_modules", "apiward"))) {
  mkdirSync(tool, { recursive: true });
  writeFileSync(join(tool, "package.json"), "{}");
  execFileSync("npm", ["install", "--silent", `apiward@${o.version}`], { cwd: tool });
}
const manifest = JSON.parse(readFileSync(join(tool, "node_modules/apiward/package.json"), "utf8"));
const bin = join(tool, "node_modules/apiward", typeof manifest.bin === "string" ? manifest.bin : manifest.bin.apiward);

const range = (text: string | undefined): number[] => {
  if (text === undefined) return [];
  const [from, to] = text.split("-").map(Number) as [number, number?];
  return Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
};
const jobs = [...range(o.review).map((n) => ["review", n] as const), ...range(o.large).map((n) => ["large", n] as const), ...range(o.extend).map((n) => ["extend", n] as const)]
  .flatMap(([task, n]) => (["without", "with"] as const).map((arm) => ({ task, n, arm, name: `${task}-${n}-${arm}` })));

/** The same shell for both, without a network. Neither can read the answers in this repository, or an installed Apiward. */
const settings = JSON.stringify({
  sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { denyRead: [repo, tool, join(homedir(), ".npm")] } },
  permissions: { deny: [repo, tool].map((folder) => `Read(/${folder}/**)`) },
});

async function run({ task, n, arm, name }: (typeof jobs)[number]): Promise<void> {
  const cwd = join(out, "runs", name);
  rmSync(cwd, { recursive: true, force: true });
  mkdirSync(cwd, { recursive: true });
  // Its own, so that runs beside each other don't write over each other's files
  const temporary = join(out, "tmp", name);
  mkdirSync(temporary, { recursive: true });
  if (task === "extend") writeFileSync(join(cwd, "api.yaml"), yaml(extend()));
  else {
    const made = review(n, task === "large" ? 48 : 12);
    writeFileSync(join(cwd, "old.yaml"), yaml(made.old));
    writeFileSync(join(cwd, "new.yaml"), yaml(made.new));
  }
  const mcpServers = arm === "with" ? { apiward: { command: process.execPath, args: [bin, "mcp", cwd] } } : {};
  const tools = "Bash,Read,Edit,Write,Grep,Glob";
  const child = spawn("claude", ["-p", task === "extend" ? EXTEND : REVIEW, "--model", o.model, "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }), "--setting-sources", "project", "--settings", settings, "--disable-slash-commands", "--no-session-persistence", "--tools", tools, "--allowedTools", "Bash,Read,Edit,Write,Grep,Glob,mcp__apiward", "--permission-mode", "acceptEdits", "--max-budget-usd", "2"], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_TMPDIR: temporary } });
  const stop = setTimeout(() => child.kill(), 900_000);
  let text = "";
  let problem = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (problem += d));
  await new Promise((done) => child.on("close", done));
  clearTimeout(stop);
  writeFileSync(join(out, "runs", `${name}.jsonl`), text);
  const r = read(out, name);
  console.log(name, r === undefined ? `not complete ${problem.slice(0, 200)} ${text.trim().split("\n").at(-1)?.slice(0, 300)}` : `${r.got}/${r.of}, ${r.wrong} wrong, $${r.usd.toFixed(2)}, ${Math.round(r.seconds)} s ${r.notes.join("; ")}`);
  if (r === undefined) failures++;
}

let failures = 0;
const spent = () => jobs.reduce((sum, j) => sum + (read(out, j.name)?.usd ?? 0), 0);
const left = jobs.filter((j) => read(out, j.name) === undefined);
await Promise.all(Array.from({ length: Number(o["at-once"]) }, async () => {
  for (let job; (job = left.shift()) !== undefined; ) {
    if (spent() > Number(o["stop-at"]) || failures > 3) return;
    await run(job);
  }
}));
console.log(report(out, jobs.map((j) => j.name)));
