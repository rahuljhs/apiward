#!/usr/bin/env node
// In a checkout Node runs this TypeScript directly (type stripping). Node won't
// strip types under node_modules, so the npm package is compiled JavaScript:
// `npm run build` (scripts/build.ts) produces build/apiward/.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  check,
  createBaseline,
  diffExitCode,
  parseWaivers,
  runRuleTests,
  satisfies,
  tier3Rules,
  exitCode,
  PACK_FILE,
  formatJson,
  formatSarif,
  formatText,
  type ApiSpec,
  type CheckOptions,
  type ChangeWaiver,
  type CheckResult,
  type FormatPack,
  type ProjectConfig,
  type Rule,
  type RuleMeta,
  type Tier3Module,
} from "@apiward/engine";
import { GRAPHQL_EDITION, graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { NodeHost } from "./node-host.ts";
import { convertRuleset, displaySource, findRuleset, renderPack, RulesetError } from "./spectral/convert.ts";
import { createSandbox, sandboxUnsupported } from "./sandbox/index.ts";
import { checkLock, LOCK_FILE, resolvePacks } from "./packs.ts";
import { diffFiles, diffProject, formatDiffMarkdown, formatDiffText, GitRevisionHost, type ApiDiff } from "./diff.ts";
import { ConfigProblem, discover, displayPath, findConfig, prepareProject, readConfig, starterConfig, type ProjectRun } from "./project.ts";

const packs: readonly FormatPack[] = [openapiPack, graphqlPack];

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `apiward ${VERSION}: API contract validator (OpenAPI 3.0/3.1/3.2, GraphQL SDL)

Usage:
  apiward init                         Find API descriptions and write .apiward.yaml
  apiward check [files...] [options]   Validate the project's APIs (or the given files)
  apiward baseline [--api <id>]        Accept current issues; later runs fail only on new ones
  apiward rules test                   Run the tests declared on the project's custom rules
  apiward import spectral [ruleset]    Convert a Spectral ruleset into an Apiward rule pack
  apiward lock                         Re-pin npm rule packs in apiward.lock after an update
  apiward diff --base <git-ref>        Breaking changes in the project's APIs since a git revision
  apiward diff <old> <new>             Breaking changes between two files
  apiward explain <rule-id>            Show what a rule checks and why
  apiward --version | --help

Options for check:
  --api <id>                   Only this API from .apiward.yaml (repeatable)
  --format <text|json|sarif>   Output format (default: text)
  --output <file>              Write the report to a file instead of stdout
  --context <name>             Severity context, e.g. dev or ci (default: from config, else dev)
  --config <file>              Use this config instead of searching for .apiward.yaml
  --recommended                Also run apiward:recommended rules when checking files directly
  --show-suppressed            Also list baselined and waived issues
  --no-color                   Disable colors (also: NO_COLOR environment variable)

Options for diff:
  --base <git-ref>             Compare with this revision (e.g. origin/main); needs .apiward.yaml
  --api <id>                   Only this API (repeatable)
  --successor                  Two files are different API versions: report breaks, don't fail
  --format <text|json|markdown>  Output format (markdown: a changelog)
  --show-safe                  Also list safe changes in text output

Options for import spectral:
  --output <folder>            Where to write the pack (default: spectral-rules)
  --namespace <name>           Prefix for the rule IDs (default: spectral)
  --force                      Overwrite an earlier import

Exit codes: 0 no errors · 1 rule violations · 2 breaking changes · 3 tool, input or config error
Guide: https://github.com/rahuljhs/apiward/blob/main/docs/getting-started.md
`;

class UsageError extends Error {}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "text" },
        output: { type: "string" },
        context: { type: "string" },
        api: { type: "string", multiple: true },
        config: { type: "string" },
        recommended: { type: "boolean" },
        "show-suppressed": { type: "boolean" },
        force: { type: "boolean" },
        namespace: { type: "string" },
        base: { type: "string" },
        successor: { type: "boolean" },
        "show-safe": { type: "boolean" },
        color: { type: "boolean" },
        "no-color": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const [command, ...rest] = positionals;
  if (values.help || command === undefined || command === "help") {
    process.stdout.write(HELP);
    return values.help || command === "help" ? 0 : 3;
  }

  switch (command) {
    case "check":
      return runCheck(rest, values);
    case "baseline":
      return runBaseline(values);
    case "init":
      return runInit(values);
    case "diff":
      return runDiff(rest, values);
    case "import":
      if (rest[0] !== "spectral" || rest.length > 2) throw new UsageError('usage: apiward import spectral [ruleset file]');
      return runImport(rest[1], values);
    case "lock":
      return runLock(values);
    case "rules":
      if (rest[0] !== "test") throw new UsageError('unknown rules command; did you mean "apiward rules test"?');
      return runRulesTest(values);
    case "explain":
      return runExplain(rest);
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

interface CheckFlags {
  format?: string;
  output?: string;
  context?: string;
  api?: string[];
  config?: string;
  recommended?: boolean;
  "show-suppressed"?: boolean;
  "no-color"?: boolean;
  force?: boolean;
  namespace?: string;
  base?: string;
  successor?: boolean;
  "show-safe"?: boolean;
}

const host = new NodeHost();

/** Today as YYYY-MM-DD in UTC (waiver expiry); APIWARD_TODAY pins it for tests. */
function today(): string {
  return process.env["APIWARD_TODAY"] ?? new Date().toISOString().slice(0, 10);
}

async function loadProject(opts: CheckFlags): Promise<ProjectConfig | undefined> {
  const path = opts.config !== undefined ? resolve(opts.config) : findConfig(process.cwd());
  if (path === undefined) return undefined;
  if (!existsSync(path)) throw new UsageError(`config file not found: ${opts.config}`);
  return readConfig(path);
}

/** Run the project's APIs (from config) or ad-hoc files. */
async function runProject(files: string[], opts: CheckFlags): Promise<{ result: CheckResult; root: string; notes: string[] }> {
  const cwd = process.cwd();
  if (files.length > 0) {
    if (opts.api !== undefined) throw new UsageError("--api selects APIs from .apiward.yaml; don't combine it with file arguments");
    const root = pathToFileURL(cwd).href.replace(/\/?$/, "/");
    const apis: ApiSpec[] = files.map((f) => {
      const abs = resolve(cwd, f);
      return { id: relative(cwd, abs) || f, entry: pathToFileURL(abs).href };
    });
    const options: CheckOptions = {
      host,
      packs,
      context: opts.context ?? "dev",
      root,
      today: today(),
      recommended: opts.recommended === true,
    };
    return { result: await check(apis, options), root, notes: [] };
  }

  const config = await loadProject(opts);
  if (config === undefined) {
    throw new UsageError('no .apiward.yaml found here or in a parent folder; pass files to check, or run "apiward init"');
  }
  const run = await prepare(config, opts.api ?? []);
  const result = await withProjectRules(run, (rules) =>
    check(run.apis, {
      host,
      packs,
      context: opts.context ?? config.context,
      root: config.root,
      rules,
      overrides: run.overrides,
      waivers: run.waivers,
      today: today(),
      recommended: run.recommended || opts.recommended === true,
    }),
  );
  return { result, root: config.root, notes: run.notes };
}

async function runCheck(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json", "sarif"].includes(format)) throw new UsageError(`unknown format: ${format}`);
  const cwd = process.cwd();
  const { result, root, notes } = await runProject(files, opts);

  const toFile = opts.output !== undefined;
  const color = !toFile && !opts["no-color"] && process.env["NO_COLOR"] === undefined && process.stdout.isTTY === true;
  const report =
    format === "json"
      ? formatJson(result)
      : format === "sarif"
        ? formatSarif(result, { toolVersion: VERSION, root })
        : formatText(result, {
            color,
            showSuppressed: opts["show-suppressed"] === true,
            relativize: (uri) => displayPath(uri, cwd),
          });

  for (const n of notes) process.stderr.write(`apiward: ${n}\n`);
  if (toFile) await writeFile(resolve(cwd, opts.output as string), report);
  else process.stdout.write(report);
  return exitCode(result);
}

/** Packs (extends), the lock file, the engine pin, then rules, baselines and waivers. */
async function prepare(config: ProjectConfig, only: readonly string[]): Promise<ProjectRun> {
  if (config.engine !== undefined && !satisfies(VERSION, config.engine)) {
    throw new ConfigProblem([{ uri: config.uri, pointer: "/apiward", message: `this project needs Apiward ${config.engine}; this is Apiward ${VERSION}` }]);
  }
  const packSet = await resolvePacks(config, VERSION);
  if (packSet.errors.length === 0) {
    const lock = await checkLock(config, packSet, false);
    if (lock.errors.length > 0) throw new ConfigProblem(lock.errors);
    if (lock.wrote) process.stderr.write(`apiward: wrote ${LOCK_FILE} (pins ${packSet.packs.filter((p) => p.source === "npm").length} npm pack(s)); commit it\n`);
  }
  return prepareProject(config, host, only, packs.map((p) => p.id), packSet);
}

/** D5: re-pin npm packs in apiward.lock after reviewing an update. */
async function runLock(opts: CheckFlags): Promise<number> {
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('no .apiward.yaml found; run "apiward init" first');
  const packSet = await resolvePacks(config, VERSION);
  if (packSet.errors.length > 0) throw new ConfigProblem(packSet.errors);
  await checkLock(config, packSet, true);
  const npm = packSet.packs.filter((p) => p.source === "npm");
  process.stdout.write(
    npm.length === 0
      ? `✔ ${LOCK_FILE}: no npm packs to pin\n`
      : `✔ ${LOCK_FILE}:\n${npm.map((p) => `  ${p.manifest.name}@${p.manifest.version}  ${p.integrity}`).join("\n")}\n`,
  );
  return 0;
}

/**
 * Project rules plus Tier 3 modules, which run in a sandboxed child process
 * (no file, network or process access) for the duration of `fn`.
 */
async function withProjectRules<T>(run: ProjectRun, fn: (rules: readonly Rule[]) => Promise<T>): Promise<T> {
  if (run.modules.length === 0) return fn(run.rules);
  const unsupported = sandboxUnsupported();
  if (unsupported !== undefined) {
    throw new ConfigProblem(
      run.modules.map((m) => ({
        uri: m.module,
        pointer: "",
        message: `TypeScript/JavaScript rules need a sandbox that blocks files, network and processes, and ${unsupported}. Upgrade Node or remove the rule.`,
      })),
    );
  }
  const sandbox = createSandbox({ modules: run.modules.map((m) => m.module) });
  try {
    const described = await sandbox.describe([]);
    const problems = described.errors.map((e) => ({ uri: e.module, pointer: "", message: e.message }));
    const byUri = new Map(described.modules.map((m) => [m.module, m]));
    const modules: Tier3Module[] = [];
    for (const m of run.modules) {
      const loaded = byUri.get(m.module);
      if (loaded === undefined) continue; // reported in described.errors
      if (m.id !== undefined && loaded.definition.id !== m.id) {
        problems.push({ uri: m.module, pointer: "", message: `the module defines rule "${loaded.definition.id}", but the config names it "${m.id}"` });
        continue;
      }
      modules.push({ ...loaded, ...(m.options ? { options: m.options } : {}) });
    }
    if (problems.length > 0) throw new ConfigProblem(problems);
    return await fn([...run.rules, ...tier3Rules(modules, sandbox).rules]);
  } finally {
    await sandbox.close();
  }
}

/** FR-BC-1..3: semantic diff of each API against a git revision, or of two files. */
async function runDiff(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json", "markdown"].includes(format)) throw new UsageError(`unknown format for diff: ${format}`);
  const cwd = process.cwd();
  let diffs: ApiDiff[];
  if (files.length > 0) {
    if (files.length !== 2) throw new UsageError("diff needs two files (old, new), or --base <git-ref>");
    if (opts.base !== undefined) throw new UsageError("use either two files or --base, not both");
    const [a, b] = files.map((f) => pathToFileURL(resolve(cwd, f)).href) as [string, string];
    const root = pathToFileURL(cwd).href.replace(/\/?$/, "/");
    diffs = [await diffFiles(packs, host, a, b, opts.successor ? "successor" : "same-version", today(), root)];
  } else {
    if (opts.base === undefined) throw new UsageError("diff needs --base <git-ref> (e.g. origin/main), or two files");
    const config = await loadProject(opts);
    if (config === undefined) throw new UsageError('diff --base needs a project: run "apiward init" first, or pass two files');
    let base: GitRevisionHost;
    try {
      base = new GitRevisionHost(opts.base, cwd);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    let acknowledgements: ChangeWaiver[] = [];
    try {
      const parsed = parseWaivers(await host.readText(config.waivers), config.waivers);
      acknowledgements = parsed.changes;
      for (const p of parsed.problems) process.stderr.write(`apiward: ignored waiver: ${p.message} (${displayPath(p.source.replace(/ \[\d+\]$/, ""), cwd)})\n`);
    } catch {
      // no waivers file
    }
    diffs = await diffProject(config, packs, host, base, opts.api ?? [], today(), acknowledgements);
  }

  const out =
    format === "json"
      ? JSON.stringify({ version: 1, apis: diffs }, null, 2) + "\n"
      : format === "markdown"
        ? formatDiffMarkdown(diffs)
        : formatDiffText(diffs, { showSafe: opts["show-safe"] === true, ...(opts.base !== undefined ? { baseRev: opts.base } : {}) });
  if (opts.output !== undefined) await writeFile(resolve(cwd, opts.output), out);
  else process.stdout.write(out);

  let code = 0;
  for (const d of diffs) {
    const c = d.result ? diffExitCode(d.result) : d.failed ? 3 : 0;
    code = Math.max(code, c);
  }
  return code;
}

/** FR-RU-9: run each project rule's `tests:` (pass/fail fixtures). */
async function runRulesTest(opts: CheckFlags): Promise<number> {
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('rule tests need a project: run "apiward init" first');
  const run = await prepare(config, []);
  const withTests = run.rules.filter((r) => r.tests !== undefined);
  if (withTests.length === 0) {
    process.stdout.write("No rules with tests: add tests: { pass: [...], fail: [...] } to a rule\n");
    return 0;
  }
  let failed = 0;
  for (const rule of withTests) {
    const r = await runRuleTests(rule, { host, packs });
    for (const c of r.cases) {
      process.stdout.write(`${c.ok ? "✔" : "✖"} ${rule.meta.id}  ${c.kind} ${displayPath(c.file, process.cwd())}\n`);
      for (const p of c.problems) process.stdout.write(`    ${p}\n`);
      if (!c.ok) failed++;
    }
  }
  process.stdout.write(failed === 0 ? `\n✔ All rule tests passed\n` : `\n✖ ${failed} rule test${failed === 1 ? "" : "s"} failed\n`);
  return failed === 0 ? 0 : 1;
}

/** FR-BL-1: write each API's current issues to its baseline file. */
async function runBaseline(opts: CheckFlags): Promise<number> {
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('baselines need a project: run "apiward init" first');
  const run = await prepare(config, opts.api ?? []);
  // Record everything that isn't waived: ignore the old baseline so fixed entries are pruned.
  const apis = run.apis.map(({ baseline: _old, ...api }) => api);
  const result = await withProjectRules(run, (rules) =>
    check(apis, {
      host,
      packs,
      context: opts.context ?? config.context,
      root: config.root,
      rules,
      overrides: run.overrides,
      waivers: run.waivers,
      today: today(),
      recommended: run.recommended,
    }),
  );
  let failed = false;
  for (const api of result.apis) {
    const target = config.apis.find((a) => a.id === api.api);
    if (target === undefined) continue;
    if (api.toolErrors.length > 0) {
      process.stderr.write(`✖ ${api.api}: ${api.toolErrors.join("; ")}: baseline not written\n`);
      failed = true;
      continue;
    }
    const path = fileURLToPath(target.baseline);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, createBaseline(api.api, result.issues));
    const n = result.issues.filter((i) => i.api === api.api && i.suppressed?.kind !== "waiver").length;
    process.stdout.write(`✔ ${api.api}: ${n} issue${n === 1 ? "" : "s"} recorded in ${displayPath(target.baseline, process.cwd())}\n`);
  }
  return failed ? 3 : 0;
}

/** FR-IN-10: discover root specs and write a starter config. */
async function runInit(opts: CheckFlags): Promise<number> {
  const cwd = process.cwd();
  const path = resolve(cwd, ".apiward.yaml");
  const existing = findConfig(cwd);
  if (existing !== undefined && !opts.force) {
    throw new UsageError(`${displayPath(pathToFileURL(existing).href, cwd)} already exists (use --force to overwrite)`);
  }
  const found = await discover(cwd, packs, host);
  await writeFile(path, starterConfig(found));
  process.stdout.write(
    found.length === 0
      ? "Wrote .apiward.yaml, but found no API descriptions; add them under apis:\n"
      : `Wrote .apiward.yaml with ${found.length} API${found.length === 1 ? "" : "s"}:\n${found
          .map((f) => `  ${f.id.padEnd(24)} ${f.entry}${f.version ? `  (${f.format} ${f.version})` : ""}`)
          .join("\n")}\nNext: apiward check\n`,
  );
  return 0;
}

/** Convert a Spectral ruleset into a local rule pack. An existing .apiward.yaml is never edited. */
async function runImport(file: string | undefined, opts: CheckFlags): Promise<number> {
  const cwd = process.cwd();
  const namespace = opts.namespace ?? "spectral";
  if (!/^[a-z][a-z0-9-]*$/.test(namespace) || /^(?:oas\d*|swagger2|asyncapi\d*|graphql|arazzo\d*|proto|apiward|json|yaml|diff)$/.test(namespace)) {
    throw new UsageError(`"${namespace}" can't be used as a namespace; use lower-case letters, e.g. --namespace acme`);
  }
  const source = file !== undefined ? resolve(cwd, file) : findRuleset(cwd);
  if (source === undefined) throw new UsageError("no .spectral.yaml found here; name the ruleset: apiward import spectral path/to/ruleset.yaml");
  const dir = resolve(cwd, opts.output ?? "spectral-rules");
  const target = resolve(dir, PACK_FILE);
  if (existsSync(target) && !opts.force) throw new UsageError(`${relative(cwd, target)} already exists (use --force to overwrite it)`);

  let result;
  try {
    const recommendedRules = (openapiPack.recommended?.("3.1.0") ?? []).map((r) => r.meta.id);
    result = convertRuleset(source, { namespace, recommendedRules });
  } catch (err) {
    if (err instanceof RulesetError) throw new UsageError(err.message);
    throw err;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(target, renderPack(result, { source: displaySource(source, cwd), name: `${namespace}-rules` }));

  const out: string[] = [`Wrote ${relative(cwd, target)}`];
  const own = new Set(result.converted.values()).size;
  out.push(`  ✔ ${own} rule${own === 1 ? "" : "s"} converted`);
  if (result.builtIn.length > 0) out.push(`  ✔ ${result.builtIn.length} of Spectral's built-in rules covered`);
  if (result.skipped.length > 0) {
    out.push(`  ✖ ${result.skipped.length} not imported (also listed in the file):`);
    for (const s of result.skipped) out.push(`      ${s.rule}: ${s.reason}`);
  }
  for (const n of result.notes) out.push(`  ! ${n}`);

  const rel = relative(cwd, dir).split("\\").join("/");
  const ref = rel.startsWith("..") ? rel : `./${rel}`;
  const config = findConfig(cwd);
  if (config === undefined) {
    const found = await discover(cwd, packs, host);
    await writeFile(resolve(cwd, ".apiward.yaml"), starterConfig(found, [ref]));
    out.push(`Wrote .apiward.yaml with ${found.length} API${found.length === 1 ? "" : "s"}${found.length === 0 ? "; add them under apis:" : ""}`, "Next: apiward check");
  } else {
    const from = relative(dirname(config), dir).split("\\").join("/");
    out.push(`Next: add the pack to extends: in ${displayPath(pathToFileURL(config).href, cwd)}, then run "apiward check"`, "  extends:", `    - ${from.startsWith("..") ? from : `./${from}`}`);
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

function runExplain(args: string[]): number {
  const [id] = args;
  if (id === undefined) throw new UsageError("explain needs a rule ID, e.g. apiward explain oas3.1/path-params-declared");
  const metas = new Map<string, RuleMeta>();
  for (const pack of packs) {
    for (const version of ["3.0.0", "3.1.0", "3.2.0", GRAPHQL_EDITION]) {
      if (!pack.supports(version)) continue;
      for (const rule of [...pack.compliance(version), ...(pack.recommended?.(version) ?? [])]) metas.set(rule.meta.id, rule.meta);
    }
  }
  const meta = metas.get(id);
  if (meta === undefined) {
    process.stderr.write(`Unknown rule: ${id}\nKnown rules:\n${[...metas.keys()].sort().map((k) => `  ${k}`).join("\n")}\n`);
    return 3;
  }
  const severity = typeof meta.severity === "string" ? meta.severity : JSON.stringify(meta.severity);
  process.stdout.write(
    [
      meta.id,
      "",
      `  Category:  ${meta.category}${meta.locked ? " (locked: can be waived, not turned off)" : ""}`,
      `  Severity:  ${severity}`,
      ...(meta.formats ? [`  Formats:   ${meta.formats.join(", ")}`] : []),
      "",
      `  Why it matters: ${meta.why}`,
      ...(meta.docs ? ["", `  Docs: ${meta.docs}`] : []),
      "",
    ].join("\n"),
  );
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigProblem) {
      for (const e of err.errors) {
        const where = e.start ? `${displayPath(e.uri, process.cwd())}:${e.start.line}:${e.start.column}` : displayPath(e.uri, process.cwd());
        process.stderr.write(`apiward: ${where}: ${e.message}\n`);
      }
    } else if (err instanceof UsageError) {
      process.stderr.write(`apiward: ${err.message}\nRun "apiward --help" for usage.\n`);
    } else {
      process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    }
    process.exitCode = 3;
  },
);
