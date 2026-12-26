/**
 * Where the processor time of any command goes, by layer, rule and function. It reads the profile that Node takes
 * itself, so Apiward has no code for this and is as fast as always. The report stays on this computer.
 *
 *   npm run bench:profile -- check bench/specs/github.json
 *   npm run bench:profile -- --runs 9 diff bench/specs/diff-stripe-before.json bench/specs/diff-stripe-after.json
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { median } from "./stopwatch.ts";

interface Profile {
  readonly nodes: readonly { readonly id: number; readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }; readonly children?: readonly number[] }[];
  readonly samples: readonly number[];
  readonly timeDeltas: readonly number[];
}
type Times = Map<string, number>;

const args = process.argv.slice(2);
const runs = args[0] === "--runs" ? Number(args.splice(0, 2)[1]) : 5;
if (args.length === 0 || !(runs > 0)) throw new Error("say what to run, for example: npm run bench:profile -- check bench/specs/github.json");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
execFileSync(process.execPath, [join(ROOT, "scripts", "build.ts")], { stdio: "ignore" });
const PACKAGE = join(ROOT, "build", "apiward");

/** The layer that a file belongs to. The first that fits. */
const LAYERS: readonly (readonly [RegExp, string])[] = [
  [/engine\/src\/syntax\//, "reading JSON and YAML"],
  [/engine\/src\/schema\//, "schema validator"],
  [/engine\/src\/secrets\//, "rules: secrets"],
  [/engine\/src\/diff\/|\/src\/diff\/|cli\/src\/diff/, "comparing versions"],
  [/engine\/src\/custom\//, "your own rules"],
  [/\/(?:assemble|graph)\.js$/, "references and graph"],
  [/\/src\/(rules|recommended|kong|agents)(?:\/|\.js$)/, "rules: $1"],
  [/engine\/src\/model\.js$/, "looking up keys in the tree"],
  [/engine\/src\/(?:engine|issue)\.js$/, "walk and issues"],
  [/engine\/src\//, "engine, other"],
  [/format-[a-z]+\/src\//, "format pack, other"],
  [/cli\/src\//, "command line and report"],
];
const layerOf = (name: string, url: string): string => {
  if (name === "(garbage collector)") return "garbage collection";
  if (name === "(idle)" || name === "(root)") return "";
  if (name === "(program)" || !url.includes("/build/apiward/")) return "Node itself, and loading code";
  for (const [file, layer] of LAYERS) {
    const m = file.exec(url);
    if (m !== null) return layer.replace("$1", m[1] ?? "");
  }
  return "other";
};

function read(p: Profile): { readonly layers: Times; readonly rules: Times; readonly functions: Times } {
  const by = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map(p.nodes.flatMap((n) => (n.children ?? []).map((c) => [c, n.id] as const)));
  const [layers, rules, functions]: [Times, Times, Times] = [new Map(), new Map(), new Map()];
  const add = (to: Times, key: string, ms: number) => key !== "" && to.set(key, (to.get(key) ?? 0) + ms);
  const own = new Map<number, number>();
  p.samples.forEach((id, i) => own.set(id, (own.get(id) ?? 0) + (p.timeDeltas[i] as number) / 1000));
  for (const [id, ms] of own) {
    const { functionName, url, lineNumber } = by.get(id)!.callFrame;
    add(layers, layerOf(functionName, url), ms);
    if (url.includes("/build/apiward/")) add(functions, `${functionName || "(without a name)"} ${url.split("/build/apiward/")[1]}:${lineNumber + 1}`, ms);
    // A rule pays for all that it calls: the file closest to the walk
    let rule = "";
    for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) rule = /\/src\/((?:rules|recommended|kong|secrets)\/[^/]+)\.js$/.exec(by.get(at)!.callFrame.url)?.[1] ?? rule;
    add(rules, rule, ms);
  }
  return { layers, rules, functions };
}

const found: ReturnType<typeof read>[] = [];
const dir = mkdtempSync(join(tmpdir(), "apiward-profile-"));
try {
  for (let i = 0; i < runs; i++) {
    const { status, stderr } = spawnSync(process.execPath, ["--cpu-prof", `--cpu-prof-dir=${dir}`, "--cpu-prof-interval=200", join(PACKAGE, "cli", "src", "main.js"), ...args], { encoding: "utf8", maxBuffer: 1e9 });
    if (status === null || status > 2) throw new Error(`exit code ${status}: ${stderr.slice(0, 500)}`);
    const [name] = readdirSync(dir);
    found.push(read(JSON.parse(readFileSync(join(dir, name as string), "utf8")) as Profile));
    rmSync(join(dir, name as string));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const show = (title: string, key: "layers" | "rules" | "functions", most: number) => {
  const names = new Set(found.flatMap((f) => [...f[key].keys()]));
  const rows = [...names].map((n) => [n, median(found.map((f) => f[key].get(n) ?? 0))] as const).sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) return;
  process.stdout.write(`\n| ${title} | ms |\n|---|---:|\n${rows.slice(0, most).filter(([, ms]) => ms >= 0.5).map(([n, ms]) => `| ${n} | ${ms.toFixed(1)} |\n`).join("")}`);
  if (key === "layers") process.stdout.write(`| **together** | **${rows.reduce((sum, [, ms]) => sum + ms, 0).toFixed(0)}** |\n`);
};
process.stdout.write(`apiward ${args.join(" ")}: medians of ${runs} runs. Taking the profile makes each a little slower.\n`);
show("Layer", "layers", 30);
show("Rule file, with all that it calls", "rules", 15);
show("Function, alone", "functions", 20);
