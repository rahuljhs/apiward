// Where the time of one cold `check` or `diff` goes. bench/run.ts starts this in a fresh process for each run:
//
//   node bench/stages.ts check|recommended|custom <file>
//   node bench/stages.ts diff <before> <after>
//
// It measures from outside, through what the engine lets anyone pass in: a host, a format pack and a rule. So the
// engine has no code for this, and an ordinary check does nothing more.
import { pathToFileURL } from "node:url";
import type { FormatPack, Host, Rule } from "@apiward/engine";
import { Stopwatch } from "./stopwatch.ts";

export interface StageRun {
  /** Milliseconds by stage. Together they are the time of the whole run. */
  readonly ms: Readonly<Record<string, number>>;
  /** How many issues or changes it found. */
  readonly found: number;
}

const [mode, ...files] = process.argv.slice(2);
const uris = files.map((file) => pathToFileURL(file).href);
// Not part of a run without them
const twenty = mode === "custom" ? (await (await import("./custom-rules.ts")).customRules()).twenty : [];

const watch = new Stopwatch();
watch.start("load");
const { check, formatText } = await import("@apiward/engine");
const { openapiPack } = await import("@apiward/format-openapi");
const { assemble } = await import("../packages/format-openapi/src/assemble.ts");
const { NodeHost } = await import("../packages/cli/src/node-host.ts");
const cli = mode === "diff" ? await import("../packages/cli/src/diff.ts") : undefined;
watch.stop();

const disk = new NodeHost();
const host: Host = { readText: (uri) => watch.wait("read", () => disk.readText(uri)) };
const catalog = openapiPack.diff!;
const pack: FormatPack = {
  ...openapiPack,
  detect: (uri, text) => watch.run("read", () => openapiPack.detect(uri, text)),
  // As the pack does it, with a parser that is measured
  assemble: (entry, from) => watch.wait("assemble", () => assemble(entry, from, (text, uri) => watch.run("parse", () => openapiPack.parse(text, uri)))),
  diff: { ...catalog, diff: (input) => watch.run("compare", () => catalog.diff(input)) },
};

let found: number;
if (cli !== undefined) {
  const [before, after] = uris as [string, string];
  const root = new URL("./", after).href;
  const compared = await watch.wait("classify", () => cli.diffFiles([pack], host, before, after, "same-version", root, false, { today: "2026-01-01" }));
  if (compared.result === undefined || compared.result.toolErrors.length > 0) throw new Error(compared.note ?? compared.result?.toolErrors.join("; "));
  watch.run("report", () => cli.formatDiffText([compared], { showSafe: false }));
  found = compared.result.changes.length;
} else {
  // The last rule: the engine calls its `end` after those of all others
  const around: Rule = {
    meta: { id: "bench/around", category: "governance", severity: "error", why: "", docs: "" },
    create: () => ({ visit: {}, end: () => watch.stop() }),
  };
  const measured: FormatPack = {
    ...pack,
    compliance: (version) => {
      watch.start("rules");
      return openapiPack.compliance(version);
    },
  };
  const result = await watch.wait("issues", () => check([{ id: "bench", entry: uris[0] as string }], { host, packs: [measured], recommended: mode === "recommended", rules: [...twenty, around] }));
  const errors = result.apis.flatMap((api) => api.toolErrors);
  if (errors.length > 0) throw new Error(errors.join("; "));
  if (result.issues.some((i) => i.ruleId === "apiward/rule-crashed")) throw new Error("a rule crashed, so its time says nothing");
  watch.run("report", () => formatText(result, { perRule: { error: 50, other: 5 } }));
  found = result.issues.length;
}
watch.lap();
console.log(JSON.stringify({ ms: watch.ms, found } satisfies StageRun));
