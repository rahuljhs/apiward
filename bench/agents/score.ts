/** Scores the runs against the lists in tasks.ts. Nothing here asks Apiward. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYaml, toValue } from "../../packages/engine/src/index.ts";
import { EXTENDED, review } from "./tasks.ts";

export interface Run {
  readonly got: number;
  readonly of: number;
  /** Safe changes that were called breaking. */
  readonly wrong: number;
  readonly usd: number;
  readonly seconds: number;
  readonly tools: Readonly<Record<string, number>>;
  readonly notes: readonly string[];
}

/** Undefined for a run that didn't come to its end, such as one that the usage limit stopped. */
export function read(out: string, name: string): Run | undefined {
  const file = join(out, "runs", `${name}.jsonl`);
  if (!existsSync(file)) return undefined;
  const events = readFileSync(file, "utf8").trim().split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const end = events.findLast((e) => e.type === "result");
  if (end === undefined || end.is_error === true) return undefined;
  const tools: Record<string, number> = {};
  const notes: string[] = [];
  for (const e of events) for (const c of e.type === "assistant" ? e.message.content : []) {
    if (c.type !== "tool_use") continue;
    tools[c.name] = (tools[c.name] ?? 0) + 1;
    // The shell is there to compare files, not to find the tool, the answers or what another run wrote
    const input = JSON.stringify(c.input).replaceAll(join(out, "runs", name), "");
    if (!c.name.startsWith("mcp__") && c.name !== "Write" && (/node_modules|bench\/agents|npx|\.\.\//.test(input) || input.includes(out))) notes.push(`LOOK: ${input.slice(0, 200)}`);
  }
  const [task, n] = name.split("-") as [string, string];
  const dir = join(out, "runs", name);
  const s = task === "extend" ? extended(dir) : reviewed(dir, Number(n), task === "large" ? 48 : 12);
  return { ...s, usd: end.total_cost_usd, seconds: end.duration_ms / 1000, tools, notes: [...notes, ...s.notes] };
}

type Score = Pick<Run, "got" | "of" | "wrong" | "notes">;
function reviewed(dir: string, seed: number, size: number): Score {
  const { breaking, safe } = review(seed, size);
  let answers: string[] = [];
  const notes: string[] = [];
  try {
    answers = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8")).map((a: unknown) => JSON.stringify(a));
  } catch {
    notes.push("no answer.json that can be read");
  }
  const missed = breaking.filter((b) => !answers.some((a) => b.named(a)));
  const wrong = answers.filter((a) => !breaking.some((b) => b.named(a)));
  notes.push(...missed.map((m) => `missed: ${m.kind}`), ...wrong.map((a) => `wrong: ${safe.find((s) => s.named(a))?.kind ?? a.slice(0, 160)}`));
  return { got: breaking.length - missed.length, of: breaking.length, wrong: wrong.length, notes };
}
function extended(dir: string): Score {
  const spec = toValue(parseYaml(readFileSync(join(dir, "api.yaml"), "utf8"), "api.yaml").doc?.root as never);
  const missed = Object.entries(EXTENDED).filter(([, done]) => { try { return !done(spec); } catch { return true; } }).map(([what]) => what);
  return { got: Object.keys(EXTENDED).length - missed.length, of: Object.keys(EXTENDED).length, wrong: 0, notes: missed.map((m) => `not so: ${m}`) };
}

export function report(out: string, names: readonly string[]): string {
  const groups = new Map<string, Run[]>();
  for (const name of names) {
    const run = read(out, name);
    const key = name.replace(/-\d+-/, " ");
    if (run !== undefined) groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const middle = (list: number[]) => list.toSorted((a, b) => a - b)[list.length >> 1] as number;
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  return ["| Task | Runs | Found or done | Wrong | All right | Median time | Median cost | Used Apiward |", "|---|---:|---:|---:|---:|---:|---:|---:|", ...[...groups].map(([key, runs]) => `| ${key} | ${runs.length} | ${sum(runs.map((r) => r.got))} of ${sum(runs.map((r) => r.of))} | ${sum(runs.map((r) => r.wrong))} | ${runs.filter((r) => r.got === r.of && r.wrong === 0).length} of ${runs.length} | ${Math.round(middle(runs.map((r) => r.seconds)))} s | $${middle(runs.map((r) => r.usd)).toFixed(2)} | ${runs.filter((r) => Object.keys(r.tools).some((t) => t.startsWith("mcp__apiward"))).length} of ${runs.length} |`), `Total $${sum([...groups.values()].flat().map((r) => r.usd)).toFixed(2)}`].join("\n");
}
