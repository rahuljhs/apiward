/** `apiward explain`: what a rule checks, why, and how to fix what it finds. */
import { closest, type Rule, type RuleMeta, type SeveritySetting } from "@apiward/engine";
import { displayPath, readConfig } from "./project.ts";
import { builtInRules, prepare, withProjectRules } from "./runner.ts";
import { sandboxUnsupported } from "./sandbox/index.ts";

/** A rule of the project or its packs. */
interface Own {
  readonly meta: RuleMeta;
  /** As the project sets it: a rule set, or an API, can have its own. */
  readonly severities: readonly SeveritySetting[];
  /** The files that have it. */
  readonly files: readonly string[];
}

/** Without an ID, it lists all rules. `config` is the path of the project's config, if there is one. */
export async function explainRule(id: string | undefined, config: string | undefined): Promise<number> {
  const builtIn = builtInRules();
  const known = id === undefined ? undefined : builtIn.get(id);
  if (known !== undefined) {
    process.stdout.write(describe(known, [known.severity], []));
    return 0;
  }
  const own = config === undefined ? new Map<string, Own>() : await projectRules(config, id);
  const mine = id === undefined ? undefined : own.get(id);
  if (mine !== undefined) {
    process.stdout.write(describe(mine.meta, mine.severities, mine.files));
    return 0;
  }
  const all = [...new Set([...builtIn.keys(), ...own.keys()])].sort();
  if (id === undefined) {
    process.stdout.write(`${all.join("\n")}\n`);
    return 0;
  }
  const near = similar(id, all);
  process.stderr.write([`Unknown rule: ${id}`, ...(near.length > 0 ? ["Did you mean:", ...near.map((k) => `  ${k}`)] : []), 'To list all rules, run "apiward explain" without an ID.', ""].join("\n"));
  return 3;
}

/** `only`: rules in TypeScript, which start a sandbox, aren't loaded if a rule in YAML has this ID. */
async function projectRules(path: string, only: string | undefined): Promise<Map<string, Own>> {
  const found = new Map<string, Own>();
  const add = (rule: Pick<Rule, "meta">, file: string | undefined, severity: SeveritySetting) => {
    const before = found.get(rule.meta.id);
    const severities = [...(before?.severities ?? [])];
    if (!severities.some((s) => JSON.stringify(s) === JSON.stringify(severity))) severities.push(severity);
    found.set(rule.meta.id, { meta: before?.meta ?? rule.meta, severities, files: [...new Set([...(before?.files ?? []), ...(file !== undefined ? [file] : [])])] });
  };
  // Nothing is written: this only reads
  const views = await prepare(await readConfig(path), [], { readOnly: true });
  for (const { run } of views) {
    for (const rule of run.rules) add(rule, rule.source, run.overrides.get(rule.meta.id) ?? rule.meta.severity);
    for (const api of run.apis) for (const rule of api.rules ?? []) add(rule, rule.source, rule.meta.severity);
  }
  const forApis = () => {
    for (const { run } of views) for (const api of run.apis) for (const [id, severity] of api.overrides ?? []) {
      const rule = found.get(id);
      if (rule !== undefined) add(rule, undefined, severity);
    }
  };
  if (only !== undefined && found.has(only)) {
    forApis();
    return found;
  }
  const unsupported = views.some((v) => v.run.modules.length > 0) ? sandboxUnsupported() : undefined;
  if (unsupported !== undefined) process.stderr.write(`apiward: the project's rules in TypeScript or JavaScript are left out: ${unsupported}\n`);
  for (const { run } of views) {
    if (run.modules.length === 0 || unsupported !== undefined) continue;
    await withProjectRules(run, async (rules) => {
      for (const rule of rules.slice(run.rules.length)) add(rule, rule.source, run.overrides.get(rule.meta.id) ?? rule.meta.severity);
    });
  }
  forApis();
  return found;
}

/** Those that are a typo away, or have the same name after another prefix. */
function similar(id: string, all: readonly string[]): string[] {
  const nameOf = (rule: string) => rule.slice(rule.indexOf("/") + 1);
  const same = all.filter((k) => nameOf(k) === nameOf(id));
  return same.length > 0 ? same : closest(id, all);
}

const severityText = (s: SeveritySetting) => (typeof s === "string" ? s : Object.entries(s).map(([context, v]) => `${context}: ${v}`).join(", "));

function describe(meta: RuleMeta, severities: readonly SeveritySetting[], files: readonly string[]): string {
  const shown = files.map((f) => (f.startsWith("file:") ? displayPath(f, process.cwd()) : f));
  // A rule without a link has its file there
  const docs = meta.docs !== "" && !files.includes(meta.docs) ? meta.docs : undefined;
  return [
    meta.id,
    "",
    `  Category:  ${meta.category}${meta.locked ? " (locked: can be waived, not turned off)" : ""}`,
    `  Severity:  ${severities.map(severityText).join(" or ")}`,
    ...(meta.formats ? [`  Formats:   ${meta.formats.join(", ")}`] : []),
    ...(meta.versions ? [`  Versions:  ${meta.versions.join(", ")}`] : []),
    ...(shown.length > 0 ? [`  Defined in: ${shown.join(", ")}`] : []),
    ...(meta.why !== "" ? ["", `  Why it matters: ${meta.why}`] : []),
    ...(meta.howToFix !== undefined ? ["", `  How to fix: ${meta.howToFix}`] : []),
    ...(docs !== undefined ? ["", `  Docs: ${docs}`] : []),
    "",
  ].join("\n");
}
