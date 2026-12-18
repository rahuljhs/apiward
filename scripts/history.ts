// Replays the real histories of public API descriptions through the breaking-change diff (FR-BC-1/2).
//
//   node scripts/history.ts fetch             download pinned revisions (~200 MB) into vendor/openapi-history/specs/ (gitignored)
//   node scripts/history.ts [run] [name…]     diff every consecutive pair and compare with expected.json
//   node scripts/history.ts run --update      accept the new counts after reviewing them
//
// Fails on a crash, a tool error, changes between a revision and itself or its
// reordered self, or counts that differ from expected.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diffApis, parseYaml, toValue, type ApiGraph, type Host } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";

interface History {
  readonly name: string;
  readonly repo: string;
  readonly path: string;
  readonly extension: "json" | "yaml" | "graphql";
  /** Oldest first. The commit in the URL pins the content. */
  readonly commits: readonly string[];
}

const dir = fileURLToPath(new URL("../vendor/openapi-history/", import.meta.url));
const all = JSON.parse(readFileSync(`${dir}manifest.json`, "utf8")) as History[];
const args = process.argv.slice(2);
const command = args[0] === "fetch" || args[0] === "run" ? args.shift() : "run";
const update = args.includes("--update");
const names = args.filter((a) => !a.startsWith("--"));
const histories = all.filter((h) => names.length === 0 || names.includes(h.name));
const file = (h: History, sha: string) => `${dir}specs/${h.name}-${sha.slice(0, 12)}.${h.extension}`;

if (command === "fetch") await fetchAll();
else await run();

async function fetchAll(): Promise<void> {
  mkdirSync(`${dir}specs`, { recursive: true });
  const queue = histories.flatMap((h) => h.commits.map((sha) => ({ h, sha }))).filter(({ h, sha }) => !existsSync(file(h, sha)));
  let failed = 0;
  const worker = async () => {
    for (let x = queue.shift(); x !== undefined; x = queue.shift()) {
      const res = await fetch(`https://raw.githubusercontent.com/${x.h.repo}/${x.sha}/${x.h.path}`);
      if (res.ok) writeFileSync(file(x.h, x.sha), new Uint8Array(await res.arrayBuffer()));
      else {
        console.error(`✖ ${x.h.name} ${x.sha.slice(0, 12)}: HTTP ${res.status}`);
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  console.log(failed === 0 ? "✔ all revisions are in vendor/openapi-history/specs/" : `✖ ${failed} downloads failed`);
  if (failed > 0) process.exitCode = 1;
}

function load(h: History, text: string, extension: string = h.extension): Promise<ApiGraph> {
  const uri = `file:///history/${h.name}.${extension}`;
  const host: Host = { readText: async () => text };
  return h.extension === "graphql" ? (graphqlPack.assembleFiles?.([uri], host) ?? graphqlPack.assemble(uri, host)) : openapiPack.assemble(uri, host);
}

function reversed(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reversed);
  return typeof v === "object" && v !== null ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v;
}

async function run(): Promise<void> {
  const expectedPath = `${dir}expected.json`;
  const expected = (existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, "utf8")) : {}) as Record<string, string[]>;
  let failed = false;
  const fail = (message: string) => {
    failed = true;
    console.log(`✖ ${message}`);
  };
  for (const h of histories) {
    if (!h.commits.every((sha) => existsSync(file(h, sha)))) {
      fail(`${h.name}: not downloaded; run "node scripts/history.ts fetch"`);
      continue;
    }
    const pack = h.extension === "graphql" ? graphqlPack : openapiPack;
    const texts = h.commits.map((sha) => readFileSync(file(h, sha), "utf8"));
    const counts: string[] = [];
    let slowest = 0;
    for (let i = 1; i < texts.length; i++) {
      const t0 = performance.now();
      const r = diffApis(await load(h, texts[i - 1] as string), await load(h, texts[i] as string), pack);
      slowest = Math.max(slowest, performance.now() - t0);
      for (const e of r.toolErrors) fail(`${h.name} ${h.commits[i]}: ${e}`);
      counts.push(`${h.commits[i]?.slice(0, 12)}: ${r.summary.breaking} breaking, ${r.summary.risky} risky, ${r.summary.safe} safe`);
    }
    const last = texts[texts.length - 1] as string;
    const others: [string, ApiGraph][] = [["itself", await load(h, last)]];
    if (h.extension !== "graphql") {
      const doc = parseYaml(last, "file:///history.yaml").doc;
      if (doc !== undefined) others.push(["its reordered self", await load(h, JSON.stringify(reversed(toValue(doc.root))), "json")]);
    }
    for (const [what, other] of others) {
      const { changes } = diffApis(await load(h, last), other, pack);
      if (changes.length > 0) fail(`${h.name}: ${changes.length} changes against ${what}, e.g. ${changes[0]?.message}`);
    }
    if (!update) {
      counts.forEach((c, i) => {
        if (c !== expected[h.name]?.[i]) fail(`${h.name}: got ${c}; expected ${expected[h.name]?.[i] ?? "nothing recorded"}`);
      });
    }
    expected[h.name] = counts;
    console.log(`  ${h.name}: ${counts.length} changes replayed, slowest ${Math.round(slowest)} ms`);
  }
  if (update) writeFileSync(expectedPath, `${JSON.stringify(expected, null, 2)}\n`);
  console.log(failed ? "✖ History replay failed" : "✔ History replay OK");
  if (failed) process.exitCode = 1;
}
