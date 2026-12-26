#!/usr/bin/env node
// In a checkout Node runs this TypeScript directly (type stripping). Node won't
// strip types under node_modules, so the npm package is compiled JavaScript:
// `npm run build` (scripts/build.ts) produces build/apiward/.
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  check,
  closest,
  createBaseline,
  diffExitCode,
  fixAll,
  parseWaivers,
  resolveUri,
  viewsOf,
  visible,
  runRuleTests,
  PACK_FILE,
  CONFIG_FILES,
  formatJson,
  formatJunit,
  formatSarif,
  formatText,
  type ApiSpec,
  type CheckOptions,
  type ApiUsage,
  type ChangeWaiver,
  type CheckResult,
  type Host,
  type ProjectConfig,
} from "@apiward/engine";
import { openapiPack, planUpgrade } from "@apiward/format-openapi";
import { allowBreaking, comparesMandatory, failedRules, gatedExitCode, gateFor, trafficRulesIn, verifyGates } from "./gate.ts";
import { builtInRules, checkViews, findUnused, host, notesOf, packs, packsOf, prepare, resolveViews, today, unusableWaivers, VERSION } from "./runner.ts";
import { isNamespace, renderPack, RulesetError } from "@apiward/format-openapi";
import { convertFile, displaySource, findRuleset } from "./spectral.ts";
import { affectedApis } from "./affected.ts";
import { compareReports, comparisonText, parseReport, type EarlierReport } from "./compare.ts";
import { checkLock, LOCK_FILE } from "./packs.ts";
import { diffFiles, diffProject, formatDiffJunit, formatDiffMarkdown, formatDiffText, GitRevisionHost, type ApiDiff, type BaseApi } from "./diff.ts";
import { explainRule } from "./explain.ts";
import { commandIn, COMMANDS, helpFor, helpForAll } from "./help.ts";
import { writeFixed } from "./fix.ts";
import { canMove, formatUpgrade } from "./upgrade.ts";
import { Inputs, nextChange } from "./watch.ts";
import { ConfigProblem, discover, displayPath, expandGlobs, findConfig, readConfig, readOptional, starterConfig, startOf } from "./project.ts";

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
        recommended: { type: "boolean" }, // the default for files since 0.27
        "no-recommended": { type: "boolean" },
        fix: { type: "boolean" },
        watch: { type: "boolean", short: "w" },
        "dry-run": { type: "boolean" },
        all: { type: "boolean" },
        "show-suppressed": { type: "boolean" },
        "strict-config": { type: "boolean" },
        force: { type: "boolean" },
        namespace: { type: "string" },
        base: { type: "string" },
        compare: { type: "string" },
        "max-characters": { type: "string" },
        spec: { type: "string", multiple: true },
        server: { type: "string" },
        proxy: { type: "string" },
        operation: { type: "string", multiple: true },
        "write-baseline": { type: "boolean" },
        to: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        timeout: { type: "string" },
        "max-body": { type: "string" },
        "max-batch": { type: "string" },
        workers: { type: "string" },
        seed: { type: "string" },
        "invalid-status": { type: "string" },
        strict: { type: "boolean" },
        drop: { type: "string", multiple: true },
        uploads: { type: "string" },
        docs: { type: "boolean" },
        metrics: { type: "boolean" },
        keep: { type: "string" },
        successor: { type: "boolean" },
        "show-safe": { type: "boolean" },
        descriptions: { type: "boolean" },
        trace: { type: "boolean" },
        traffic: { type: "string", multiple: true },
        color: { type: "boolean" },
        "no-color": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        stdio: { type: "boolean" }, // what editors pass to a language server; it is the only way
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
    const words = command === "help" ? rest : positionals;
    const name = commandIn(words);
    if (words.length > 0 && name === undefined) throw unknownCommand(words[0] as string);
    process.stdout.write(name === undefined ? helpForAll(VERSION) : helpFor(name));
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
    case "tools":
      return runTools(rest, values);
    case "cases":
      return runCases(rest, values);
    case "verify":
      return runVerify(rest, values);
    case "retirement":
      return runRetirement(rest, values);
    case "upgrade":
      return runUpgrade(rest, values);
    case "import":
      if (rest[0] !== "spectral" || rest.length > 2) throw new UsageError('usage: apiward import spectral [ruleset file]');
      return runImport(rest[1], values);
    case "lock":
      return runLock(values);
    case "rules":
      if (rest[0] !== "test") throw new UsageError('unknown rules command; did you mean "apiward rules test"?');
      return runRulesTest(values);
    case "explain":
      if (rest.length > 1) throw new UsageError("explain takes one rule ID, or none to list all rules");
      if (values.api !== undefined) return runExplainApi(rest[0], values.api, values);
      return explainRule(rest[0], configPath(values));
    case "serve":
      if (rest.length > 0) throw new UsageError("serve takes no files; they come with each request");
      return runServe(values);
    case "mock":
      return runMock(rest, values);
    case "lsp":
      // Loaded only here and in `serve`: other commands start faster without them
      return (await import("./lsp/server.ts")).runServer(process.stdin, process.stdout);
    case "mcp": {
      if (rest.length > 1) throw new UsageError("mcp takes one folder: the project that its tools can read");
      const folder = resolve(rest[0] ?? ".");
      if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`there is no folder ${rest[0]}`);
      return (await import("./mcp/server.ts")).runMcp(process.stdin, process.stdout, { folder, main: fileURLToPath(import.meta.url), ...(values.context !== undefined ? { context: values.context } : {}) });
    }
    default:
      throw unknownCommand(command);
  }
}

function unknownCommand(name: string): UsageError {
  const near = closest(name, [...new Set(Object.keys(COMMANDS).map((c) => c.split(" ")[0] as string))]);
  return new UsageError(`unknown command: ${name}${near.length > 0 ? `; did you mean ${near.join(" or ")}?` : ""}`);
}

interface CheckFlags {
  format?: string;
  output?: string;
  context?: string;
  api?: string[];
  config?: string;
  recommended?: boolean;
  "no-recommended"?: boolean;
  fix?: boolean;
  watch?: boolean;
  "dry-run"?: boolean;
  all?: boolean;
  "show-suppressed"?: boolean;
  "strict-config"?: boolean;
  "no-color"?: boolean;
  force?: boolean;
  namespace?: string;
  base?: string;
  compare?: string;
  "max-characters"?: string;
  spec?: string[];
  server?: string;
  proxy?: string;
  "write-baseline"?: boolean;
  to?: string;
  port?: string;
  host?: string;
  timeout?: string;
  "max-body"?: string;
  "max-batch"?: string;
  operation?: string[];
  workers?: string;
  seed?: string;
  "invalid-status"?: string;
  strict?: boolean;
  drop?: string[];
  uploads?: string;
  docs?: boolean;
  metrics?: boolean;
  keep?: string;
  successor?: boolean;
  "show-safe"?: boolean;
  descriptions?: boolean;
  trace?: boolean;
  traffic?: string[];
}

/** The config that `--config` names (a file, or the folder it is in), or the closest one. */
function configPath(opts: CheckFlags): string | undefined {
  if (opts.config === undefined) return findConfig(process.cwd());
  const path = resolve(opts.config);
  if (!existsSync(path)) throw new UsageError(`config file not found: ${opts.config}`);
  if (!statSync(path).isDirectory()) return path;
  const name = CONFIG_FILES.find((n) => existsSync(resolve(path, n)));
  if (name === undefined) throw new UsageError(`no .apiward.yaml in ${opts.config}`);
  return resolve(path, name);
}

async function loadProject(opts: CheckFlags): Promise<ProjectConfig | undefined> {
  const path = configPath(opts);
  return path === undefined ? undefined : readConfig(path);
}

const numbers = (opts: CheckFlags) => (name: "port" | "timeout" | "max-body" | "max-batch" | "workers" | "seed" | "invalid-status" | "keep" | "max-characters", fallback: number, min: number, max: number) => {
  const value = opts[name] === undefined ? fallback : Number(opts[name]);
  if (!Number.isInteger(value) || value < min || value > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  return value;
};

async function runMock(names: string[], opts: CheckFlags): Promise<number> {
  if (opts.api !== undefined) throw new UsageError("mock takes the APIs without --api: apiward mock orders");
  const number = numbers(opts);
  const common = {
    port: number("port", 4010, 0, 65535),
    host: opts.host ?? "127.0.0.1",
    seed: number("seed", 1, 0, 4294967295),
    invalidStatus: number("invalid-status", 422, 400, 499),
    maxBody: number("max-body", 10, 1, 500) * 1024 * 1024,
    ...(opts.strict === true ? { strict: true } : {}),
    ...(opts.docs === true ? { docs: true } : {}),
  };
  // Loaded only here: other commands start faster without it
  const { MockProblem } = await import("./mock/load.ts");
  const failed = (err: unknown) => {
    throw err instanceof MockProblem ? new UsageError(err.message) : err;
  };
  if (opts.uploads !== undefined) {
    if (names.length > 0 || opts.config !== undefined) throw new UsageError("mock --uploads serves only what is uploaded; start another mock for files or a config");
    if (opts.drop !== undefined) throw new UsageError('mock takes --drop only without --uploads; a request can ask for it with "Prefer: no-answer"');
    if (opts.uploads === "") throw new UsageError("--uploads needs a folder");
    const token = secretFrom("APIWARD_TOKEN");
    const mockToken = secretFrom("APIWARD_MOCK_TOKEN");
    const { uploads } = await import("./mock/uploads.ts");
    return uploads({
      ...common,
      folder: opts.uploads,
      days: number("keep", 30, 1, 3650),
      timeoutMs: number("timeout", 30, 1, 3600) * 1000,
      ...(token !== undefined ? { token } : {}),
      ...(mockToken !== undefined ? { mockToken } : {}),
    }).catch(failed);
  }
  for (const name of ["keep", "timeout"] as const) if (opts[name] !== undefined) throw new UsageError(`mock takes --${name} only with --uploads`);
  const drop = (opts.drop ?? []).map((given) => {
    const [, operation = "", count = "1"] = /^(.*?)(?::(\d+))?$/s.exec(given) ?? [];
    if (operation === "" || Number(count) < 1 || count.length > 9) throw new UsageError(`--drop takes an operation and how many requests get no answer, such as create_order:1, not "${given}"`);
    return { operation, count: Number(count) };
  });
  const config = configPath(opts);
  const { mock } = await import("./mock/index.ts");
  return mock({ names, ...common, drop, ...(config !== undefined ? { config } : {}) }).catch(failed);
}

/** A token from the environment. Programs that are started from here don't get it. */
function secretFrom(name: string): string | undefined {
  const token = process.env[name];
  if (token !== undefined && token.trim() === "") throw new UsageError(`${name} is set but empty; give it a value, or unset it`);
  delete process.env[name];
  return token;
}

async function runServe(opts: CheckFlags): Promise<number> {
  const number = numbers(opts);
  const config = configPath(opts);
  const token = secretFrom("APIWARD_TOKEN");
  const { serve, ServeProblem } = await import("./serve/index.ts");
  const { MOST_ITEMS } = await import("./serve/description.ts");
  return serve({
    port: number("port", 8080, 0, 65535),
    host: opts.host ?? "127.0.0.1",
    timeoutMs: number("timeout", 30, 1, 3600) * 1000,
    maxBody: number("max-body", 32, 1, 1024) * 1024 * 1024,
    maxBatch: number("max-batch", MOST_ITEMS, 1, 1000),
    workers: number("workers", Math.max(1, Math.min(4, availableParallelism() - 1)), 1, 64),
    ...(config !== undefined ? { config } : {}),
    ...(opts.context !== undefined ? { context: opts.context } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(opts.docs === true ? { docs: true } : {}),
    ...(opts.metrics === true ? { metrics: true } : {}),
  }).catch((err: unknown) => {
    throw err instanceof ServeProblem ? new UsageError(err.message) : err;
  });
}

function revision(ref: string): GitRevisionHost {
  try {
    return new GitRevisionHost(ref, process.cwd());
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

/** The same for each way to write a path, also with links and where upper and lower case don't matter. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** The same for each way to write the folder. Unlike `realPath`, a link to a file stays a file of its own. */
const placeOf = (path: string): string => join(realPath(dirname(path)), basename(path));

/** Undefined for what isn't a file here, such as the address of another computer. */
function pathOf(uri: string): string | undefined {
  // A config has paths as they are, so a `%` can be part of the name
  const literal = () =>
    uri.replace(/(?:%[\da-f]{2})+|%/gi, (codes) => {
      try {
        decodeURIComponent(codes);
        return codes.replace(/%(?=2f|5c)/gi, "%25");
      } catch {
        return codes.replaceAll("%", "%25");
      }
    });
  for (const address of [() => uri, literal]) {
    try {
      return fileURLToPath(address());
    } catch {
      // Not in this form
    }
  }
  return undefined;
}

/** The APIs that files belong to. Files that aren't of the project are APIs of their own, in `others`. */
async function apisOf(config: ProjectConfig, files: readonly string[]): Promise<{ config: ProjectConfig; others: ReadonlySet<string> }> {
  const cwd = process.cwd();
  const owned = await Promise.all(
    config.apis.map(async (api) => {
      const uris = [...(api.entry !== undefined ? [api.entry] : []), ...(api.files !== undefined ? await expandGlobs(config.root, api.files) : [])];
      const paths = uris.flatMap((uri) => pathOf(uri) ?? []);
      return { api, paths: new Set(paths), places: new Set(paths.map(placeOf)), real: new Set(paths.map(realPath)) };
    }),
  );
  const apis = new Map<string, ProjectConfig["apis"][number]>();
  const others = new Set<string>();
  for (const f of files) {
    const path = resolve(cwd, f);
    // One API can have a link to the file of another
    const real = realPath(path);
    const known = [owned.filter((o) => o.paths.has(path)), owned.filter((o) => o.places.has(placeOf(path))), owned.filter((o) => o.places.has(real)), owned.filter((o) => o.real.has(real))].find((found) => found.length > 0) ?? [];
    for (const { api } of known) apis.set(api.id, api);
    if (known.length > 0) continue;
    let id = relative(cwd, path).split(sep).join("/") || f;
    while (config.apis.some((a) => a.id === id)) id = `./${id}`;
    others.add(id);
    apis.set(id, { id, entry: pathToFileURL(path).href, status: "active", baseline: resolveUri(config.root, `.apiward/baselines/${id.replace(/[^\w.-]+/g, "_")}.json`), generated: false });
  }
  return { config: { ...config, apis: [...apis.values()] }, others };
}

/** The addresses that the file of a waiver can have in these APIs: folders behind links and special characters can be written in several ways. */
function spellingsOf(uri: string, apis: readonly ApiSpec[]): string[] {
  const path = pathOf(uri);
  if (path === undefined) return [uri];
  const place = placeOf(path);
  const near = apis.flatMap((a) => {
    const entry = a.entry === undefined ? undefined : pathOf(a.entry);
    if (entry === undefined) return [];
    const spelled = join(dirname(entry), relative(realPath(dirname(entry)), place));
    // Above a link is another folder
    return placeOf(spelled) === place ? [spelled] : [];
  });
  return [...new Set([uri, ...[place, ...near].map((p) => pathToFileURL(p).href)])];
}

/** Run the project's APIs (from config) or ad-hoc files, which only use a config that is named too. */
async function runProject(files: string[], opts: CheckFlags, from: Host = host, inputs?: Inputs): Promise<{ result: CheckResult; root: string; notes: string[]; /** Those of the notes that are about the config. */ warnings: string[]; config?: ProjectConfig }> {
  const cwd = process.cwd();
  if (files.length > 0 && opts.api !== undefined) throw new UsageError("--api selects APIs from .apiward.yaml; don't combine it with file arguments");
  if (files.length > 0 && opts.config === undefined) {
    const root = pathToFileURL(cwd).href.replace(/\/?$/, "/");
    const apis: ApiSpec[] = files.map((f) => {
      const abs = resolve(cwd, f);
      return { id: relative(cwd, abs).split(sep).join("/") || f, entry: pathToFileURL(abs).href };
    });
    const options: CheckOptions = {
      host: from,
      packs,
      context: opts.context ?? "dev",
      root,
      today: today(),
      recommended: opts["no-recommended"] !== true,
      ...(opts.trace === true ? { trace: true } : {}),
    };
    const project = configPath(opts);
    const notes = project === undefined ? [] : [`${displayPath(pathToFileURL(project).href, cwd)} isn't used when files are named; run "apiward check" without them for the rules of the project, or name the config with --config`];
    const result = await check(apis, options);
    return { result, root, notes, warnings: unusableWaivers(result) };
  }

  if (opts["no-recommended"]) throw new UsageError("--no-recommended is for files named here without a config; in a project, remove apiward:recommended from extends");
  const project = await loadProject(opts);
  const { config, others } = project !== undefined && files.length > 0 ? await apisOf(project, files) : { config: project, others: new Set<string>() };
  if (config === undefined) {
    throw new UsageError('no .apiward.yaml found here or in a parent folder; pass files to check, or run "apiward init"');
  }
  for (const uri of [config.uri, config.waivers, `${config.root}${LOCK_FILE}`, ...config.apis.map((a) => a.baseline)]) inputs?.addFile(uri);
  for (const ref of viewsOf(config).flatMap((v) => v.extends)) if (/^\.\.?\//.test(ref)) inputs?.addFile(resolveUri(config.uri, /\.(?:ya?ml|json)$/i.test(ref) ? ref : `${ref.replace(/\/$/, "")}/${PACK_FILE}`));
  for (const pattern of config.apis.flatMap((a) => a.files ?? [])) inputs?.addFolder(resolve(fileURLToPath(config.root), startOf(pattern)));
  let views = await prepare(config, opts.api ?? [], { recommended: opts.recommended === true, context: opts.context, ...(project !== undefined ? { all: project } : {}) });
  let before = notesOf(views);
  const limits = new Set(views.flatMap((v) => v.run.limits ?? []));
  const notes: string[] = [];
  if (opts.base !== undefined) {
    const base = revision(opts.base);
    const affected = await affectedApis(views, config, base).finally(() => base.close());
    const left = views.flatMap((v) => v.run.apis.map((a) => a.id)).filter((id) => !affected.has(id));
    if (left.length > 0) notes.push(`${left.length} API${left.length === 1 ? " was" : "s were"} not checked, because nothing changed for ${left.length === 1 ? "it" : "them"} since ${opts.base}: ${left.join(", ")}`);
    const all = views.map((v) => ({ ...v, run: { ...v.run, apis: v.run.apis.filter((a) => affected.has(a.id)) } }));
    views = all.filter((v) => v.run.apis.length > 0);
    // The config is the same, whatever changed
    for (const v of all) if (v.run.apis.length === 0) await findUnused(v.run);
    before = notesOf(all);
  }
  for (const { run } of views) for (const uri of [...run.packFiles, ...run.modules.map((m) => m.module)]) inputs?.addFile(uri);
  const here = pathToFileURL(cwd).href.replace(/\/?$/, "/");
  if (others.size > 0) {
    // Places in these are relative to this folder, as without a config. Those of the project's APIs have to match their baselines
    const part = (v: (typeof views)[number], other: boolean) => {
      const apis = v.run.apis.filter((a) => others.has(a.id) === other);
      if (!other) return { ...v, run: { ...v.run, apis } };
      // Files in waivers stay relative to the project
      const waivers = v.run.waivers.flatMap((w) => (w.file === undefined ? [w] : spellingsOf(resolveUri(config.root, w.file), apis).map((file) => ({ ...w, file }))));
      return { ...v, config: { ...v.config, root: here }, run: { ...v.run, apis, waivers } };
    };
    views = views.flatMap((v) => [part(v, false), part(v, true)]).filter((v) => v.run.apis.length > 0);
  }
  const context = opts.context ?? config.context;
  const result = await checkViews(views, { host: from, context, recommended: opts.recommended === true, trace: opts.trace === true, order: config.apis.map((a) => a.id) }, (view, rules) =>
    verifyGates(view.config, view.run, rules, { context, recommended: view.run.recommended || opts.recommended === true }),
  );
  // Those about rules in TypeScript are known now
  const own = [...new Set([...before, ...notesOf(views)])];
  return { result, root: files.length > 0 ? here : config.root, notes: [...own, ...notes], warnings: [...own.filter((n) => !limits.has(n)), ...unusableWaivers(result)], config };
}

async function runCheck(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json", "sarif", "junit"].includes(format)) throw new UsageError(`unknown format: ${format}`);
  onlyInJson(opts, format);
  const cwd = process.cwd();
  if (opts.base !== undefined && (files.length > 0 || opts.fix || opts.watch)) throw new UsageError("check --base chooses from the APIs of the project; it can't be combined with files, --fix or --watch");
  if (opts["dry-run"] && !opts.fix) throw new UsageError("--dry-run shows what --fix would change; use them together");
  // Before the check, as --output can name the same file
  const earlier = opts.compare === undefined ? undefined : await readReport(opts.compare, opts, format);
  if (opts.watch) {
    if (opts.fix || opts.output !== undefined || format !== "text") throw new UsageError("--watch only shows results; it can't be combined with --fix, --output or --format");
    if (opts["strict-config"]) throw new UsageError("--watch runs until it is stopped, so --strict-config has nothing to fail");
    return runWatch(files, opts);
  }
  const { result, root, notes, warnings, failed, config } = opts.fix ? await runFix(files, opts) : { ...(await runProject(files, opts)), failed: false };

  const toFile = opts.output !== undefined;
  const compared = earlier && compareReports(earlier, result);
  const report =
    compared !== undefined
      ? format === "json" ? `${JSON.stringify({ version: 1, ...compared }, null, 2)}\n` : comparisonText(compared, { name: opts.compare as string, all: opts.all === true || toFile, relativize: (uri) => displayPath(uri, cwd) })
      : format === "json"
      ? formatJson(result, { mandatory: (a) => failuresOf(config, a), configWarnings: warnings })
      : format === "sarif"
        ? formatSarif(result, { toolVersion: VERSION, root, configWarnings: warnings })
        : format === "junit"
          ? junitReport(result, root, config)
          : textReport(result, opts) + gateReport(result, config);

  // The report as text has the waivers of the descriptions
  const unsaid = format === "text" && compared === undefined ? [] : unusableWaivers(result);
  for (const n of [...notes, ...unsaid]) process.stderr.write(`apiward: ${n}\n`);
  const traffic = [...new Set(result.apis.flatMap((a) => trafficRulesIn(gateFor(config, a.api))))];
  if (traffic.length > 0) process.stderr.write(`apiward: ${traffic.join(", ")} in the gate ${traffic.length === 1 ? "is" : "are"} for apiward verify, so nothing is said about ${traffic.length === 1 ? "it" : "them"} here\n`);
  if (toFile) await writeFile(resolve(cwd, opts.output as string), report);
  else process.stdout.write(report);
  const strict = opts["strict-config"] === true && warnings.length > 0;
  if (strict) process.stderr.write(`apiward: --strict-config: ${warnings.length} warning${warnings.length === 1 ? "" : "s"} about the config, so this fails\n`);
  if (compared !== undefined) {
    const errors = result.apis.flatMap((a) => a.toolErrors.map((e) => `apiward: ${a.api}: ${e}\n`));
    for (const e of errors) process.stderr.write(e);
    return errors.length > 0 || strict ? 3 : 0;
  }
  return failed || strict ? 3 : gatedExitCode(result, config);
}

/** Without a word, somebody would look for them in the text. */
function onlyInJson(opts: CheckFlags, format: string): void {
  if (opts.trace && format !== "json") throw new UsageError("--trace adds to the JSON report; use it with --format json");
}

async function readEarlier(file: string, command: "check" | "tools"): Promise<Uint8Array> {
  return readFile(resolve(process.cwd(), file)).catch(() => {
    throw new UsageError(`${file} can't be read; write it with "apiward ${command} --format json --output ${file}" first`);
  });
}

async function readReport(file: string, opts: CheckFlags, format: string): Promise<EarlierReport> {
  if (opts.fix || opts.watch) throw new UsageError("--compare only shows what changed; it can't be combined with --fix or --watch");
  if (format !== "text" && format !== "json") throw new UsageError(`--compare has no ${format} format; use text or json`);
  const report = parseReport(await readEarlier(file, "check"));
  if (report === undefined) throw new UsageError(`${file} isn't a report of "apiward check --format json"`);
  return report;
}

/** The mandatory rules that an API breaks; undefined without a gate. */
function failuresOf(config: ProjectConfig | undefined, a: CheckResult["apis"][number]) {
  const gate = gateFor(config, a.api);
  return gate === undefined ? undefined : failedRules(a.issues, gate);
}

/** What fails in it is what makes the exit code 1. */
function junitReport(result: CheckResult, root: string, config: ProjectConfig | undefined): string {
  const mandatory = new Set(result.apis.flatMap((a) => (failuresOf(config, a) ?? []).flatMap((f) => f.issues)));
  return formatJunit(result, {
    fails: (i) => (gateFor(config, i.api) === undefined ? i.severity === "error" && i.suppressed === undefined : mandatory.has(i)),
    relativize: (uri) => displayPath(uri, fileURLToPath(root)),
  });
}

/** Says what the gate makes of it: otherwise "2 errors" with exit code 0 is a riddle. */
function gateReport(result: CheckResult, config: ProjectConfig | undefined): string {
  return result.apis
    .flatMap((a) => {
      const failed = failuresOf(config, a);
      if (failed === undefined) return [];
      return [failed.length === 0 ? `✔ ${a.api}: no mandatory rule fails\n` : `✖ ${a.api}: mandatory rules fail: ${failed.map((f) => `${f.rule} (${f.places})`).join(", ")}\n`];
    })
    .join("");
}

function textReport(result: CheckResult, opts: CheckFlags): string {
  const cwd = process.cwd();
  return formatText(result, {
    color: opts.output === undefined && !opts["no-color"] && process.env["NO_COLOR"] === undefined && process.stdout.isTTY === true,
    showSuppressed: opts["show-suppressed"] === true,
    ...(opts.all === true || opts.output !== undefined ? {} : { perRule: { error: 50, other: 5 } }),
    relativize: (uri) => displayPath(uri, cwd),
  });
}

/** FR-SF-2: check, then check again each time a file it used changes. Runs until it is stopped. */
async function runWatch(files: string[], opts: CheckFlags): Promise<never> {
  const cwd = process.cwd();
  const config = files.length > 0 && opts.config === undefined ? undefined : configPath(opts);
  let before = new Inputs();
  let known: Set<string> | undefined;
  let changed: string[] = [];
  for (;;) {
    const inputs = new Inputs();
    if (config !== undefined) inputs.addFile(pathToFileURL(config).href);
    const same = before.now();
    let report: string;
    let summary = "";
    try {
      const { result, notes } = await runProject(files, opts, inputs.noting(host), inputs);
      report = notes.map((n) => `apiward: ${n}\n`).join("") + textReport(result, opts);
      const issues = new Set(result.issues.filter((i) => i.suppressed === undefined).map((i) => i.fingerprint));
      if (known !== undefined) {
        const added = [...issues].filter((f) => !(known as Set<string>).has(f)).length;
        const gone = [...known].filter((f) => !issues.has(f)).length;
        summary = added + gone === 0 ? ": same result" : `: ${[added > 0 ? `${added} new` : "", gone > 0 ? `${gone} fixed` : ""].filter(Boolean).join(", ")}`;
      }
      known = issues;
    } catch (err) {
      if (!(err instanceof ConfigProblem)) throw err;
      report = configErrors(err);
      inputs.include(same); // it stopped early: what it used last time still matters
    }
    // Keep only the latest result on the screen
    if (process.stdout.isTTY === true) process.stdout.write("\x1b[2J\x1b[H");
    const names = changed.map((p) => displayPath(pathToFileURL(p).href, cwd));
    const what = names.length === 0 ? "" : `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} changed${summary}. `;
    process.stdout.write(`${report}\n[${new Date().toTimeString().slice(0, 8)}] ${what}Watching ${inputs.size} file${inputs.size === 1 ? "" : "s"}. Ctrl-C to stop\n`);
    changed = await nextChange(inputs);
    before = inputs;
  }
}

function configErrors(problem: ConfigProblem): string {
  return problem.errors
    .map((e) => {
      const path = visible(displayPath(e.uri, process.cwd()));
      return `apiward: ${e.start ? `${path}:${e.start.line}:${e.start.column}` : path}: ${e.message.split("\n").map(visible).join("\n")}\n`;
    })
    .join("");
}

/** FR-RU-7: apply the fixes that need no decision. With `--dry-run` nothing is written and the result is that of the files as they are. */
async function runFix(files: string[], opts: CheckFlags): Promise<{ result: CheckResult; root: string; notes: string[]; warnings: string[]; failed: boolean; config?: ProjectConfig }> {
  const cwd = process.cwd();
  // Reports for programs stay clean
  const say = (line: string) => void ((opts.format ?? "text") === "text" ? process.stdout : process.stderr).write(`${line}\n`);
  const named = new Set(files.map((f) => realPath(resolve(cwd, f))));
  const isNamed = (uri: string) => named.has(realPath(pathOf(uri) ?? uri));
  let last: Awaited<ReturnType<typeof runProject>> | undefined;
  let first: typeof last;
  const { fixed, files: changed, skipped } = await fixAll(
    host,
    async (from) => {
      last = await runProject(files, opts, from);
      first ??= last;
      return last.result;
    },
    // Only the project's own files: a $ref can lead anywhere
    (uri) => isNamed(uri) || ([last?.root, last?.config?.root].some((root) => root !== undefined && uri.startsWith(root)) && !uri.includes("/node_modules/")),
  );
  const { root, notes, warnings } = last as NonNullable<typeof last>;
  for (const uri of skipped) notes.push(`${displayPath(uri, cwd)} has problems that could be fixed, but it is outside the project, so it was not changed`);
  let failed = false;
  const written = new Set<string>();
  for (const f of changed) {
    if (opts["dry-run"] || (await writeFixed(f))) written.add(f.uri);
    else {
      failed = true;
      notes.push(`${displayPath(f.uri, cwd)} changed while it was being checked, so it was not fixed; run the command again`);
    }
  }
  const shown = fixed.filter((f) => written.has(f.uri));
  for (const f of shown) say(`${opts["dry-run"] ? "would fix" : "fixed"}  ${displayPath(f.uri, cwd)}:${f.line}  ${f.title}  (${f.ruleId})`);
  const count = `${shown.length} problem${shown.length === 1 ? "" : "s"} in ${written.size} file${written.size === 1 ? "" : "s"}`;
  say(shown.length === 0 ? "Nothing to fix automatically\n" : opts["dry-run"] ? `Would fix ${count}; nothing was written\n` : `✔ Fixed ${count}\n`);
  return { result: (opts["dry-run"] ? (first as NonNullable<typeof first>) : (last as NonNullable<typeof last>)).result, root, notes, warnings, failed, ...(last?.config !== undefined ? { config: last.config } : {}) };
}

/** What applies to APIs of the project, or only what becomes of one rule for them. */
async function runExplainApi(rule: string | undefined, names: readonly string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError(`unknown format for explain: ${format}`);
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('no .apiward.yaml found here or in a parent folder; explain --api needs one, and "apiward init" writes it');
  for (const name of names) {
    if (config.apis.some((a) => a.id === name)) continue;
    const near = closest(name, config.apis.map((a) => a.id));
    throw new UsageError(visible(`no API "${name}" in ${displayPath(config.uri, process.cwd())}${near.length > 0 ? `; did you mean ${near.join(" or ")}?` : ""}`));
  }
  const { explainApis } = await import("./explain-api.ts");
  const { report, errors, code } = await explainApis(config, { names, format, context: opts.context ?? config.context, all: opts.all === true || opts.output !== undefined, ...(rule !== undefined ? { rule } : {}) });
  process.stderr.write(errors);
  if (opts.output !== undefined) await writeFile(resolve(process.cwd(), opts.output), report);
  else process.stdout.write(report);
  return code;
}

/** The files, or the APIs of the config. */
async function namedApis(files: readonly string[], opts: CheckFlags): Promise<(Pick<ApiSpec, "id" | "entry" | "format"> & { readonly maxToolCharacters?: number })[]> {
  const cwd = process.cwd();
  if (files.length > 0) return files.map((f) => ({ id: displayPath(pathToFileURL(resolve(cwd, f)).href, cwd), entry: pathToFileURL(resolve(cwd, f)).href }));
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('no .apiward.yaml found here or in a parent folder; pass files, or run "apiward init"');
  const unknown = opts.api?.find((id) => !config.apis.some((a) => a.id === id));
  if (unknown !== undefined) throw new UsageError(`no API "${unknown}" in ${displayPath(config.uri, cwd)}`);
  return config.apis.filter((a) => opts.api === undefined || opts.api.includes(a.id));
}

/** How large each API is as tools of an AI agent. */
async function runTools(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json"].includes(format)) throw new UsageError(`unknown format for tools: ${format}`);
  if (files.length > 0 && opts.api !== undefined) throw new UsageError("--api selects APIs from .apiward.yaml; don't combine it with file arguments");
  const cwd = process.cwd();
  const max = opts["max-characters"] === undefined ? undefined : numbers(opts)("max-characters", 0, 1, Number.MAX_SAFE_INTEGER);
  const apis = await namedApis(files, opts);
  const { measureTools, parseSizes, toolsReport, withEarlier, withLimit } = await import("./tools.ts");
  // Before the rest, as --output can name the same file
  const earlier = opts.compare === undefined ? undefined : parseSizes(await readEarlier(opts.compare, "tools"));
  if (opts.compare !== undefined && earlier === undefined) throw new UsageError(`${opts.compare} isn't a result of "apiward tools --format json"`);
  const limits = new Map(apis.map((a) => [a.id, max ?? a.maxToolCharacters]));
  const sizes = (await measureTools(apis, packs, host)).map((s) => withLimit(earlier === undefined ? s : withEarlier(s, earlier.get(s.api)), limits.get(s.api)));
  const out = format === "json" ? `${JSON.stringify({ version: 1, apis: sizes }, null, 2)}\n` : toolsReport(sizes, opts.all === true);
  if (opts.output !== undefined) await writeFile(resolve(cwd, opts.output), out);
  else process.stdout.write(out);
  return sizes.some((s) => s.failed) ? 3 : sizes.some((s) => s.overLimit) ? 1 : 0;
}

/** Requests at the limits of a contract. They go to stdout alone, so that they can be piped. */
async function runCases(files: string[], opts: CheckFlags): Promise<number> {
  if (files.length > 0 && opts.api !== undefined) throw new UsageError("--api selects APIs from .apiward.yaml; don't combine it with file arguments");
  const cwd = process.cwd();
  const seed = numbers(opts)("seed", 1, 0, Number.MAX_SAFE_INTEGER);
  const { casesReport, makeCases } = await import("./cases.ts");
  const made = await makeCases(await namedApis(files, opts), packs, host, { seed, operations: opts.operation });
  if (made.unknown.length > 0 && !made.notes.some((n) => n.failed)) {
    const name = made.unknown[0] as string;
    const near = closest(name, made.known);
    throw new UsageError(visible(`there is no operation "${name}"; ${near.length > 0 ? `did you mean ${near.join(" or ")}?` : 'use its operationId, or method and path such as "GET /orders"'}`));
  }
  if (opts.output !== undefined) await writeFile(resolve(cwd, opts.output), made.lines);
  else process.stdout.write(made.lines);
  process.stderr.write(casesReport(made, opts.all === true));
  return made.notes.some((n) => n.failed) ? 3 : 0;
}

/** Whether an API does what its contract says. */
async function runVerify(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json", "sarif", "junit"].includes(format)) throw new UsageError(`unknown format: ${format}`);
  if (opts.proxy === undefined ? files.length === 0 : files.length > 0) throw new UsageError("verify needs either recorded traffic (apiward verify traffic.har) or --proxy with the address of the API");
  if (opts.proxy === undefined) for (const name of ["port", "host", "max-body"] as const) if (opts[name] !== undefined) throw new UsageError(`verify takes --${name} only with --proxy`);
  const number = numbers(opts);
  const proxy = opts.proxy === undefined ? undefined : { upstream: opts.proxy, host: opts.host ?? "127.0.0.1", port: number("port", 4020, 0, 65535), maxBody: number("max-body", 10, 1, 500) * 1024 * 1024 };
  const specs = opts.spec ?? [];
  if (specs.length > 0 && (opts.api !== undefined || opts.config !== undefined)) throw new UsageError("--spec compares with a file alone; don't combine it with --api or --config");
  if (specs.length > 0 && opts["write-baseline"]) throw new UsageError('--write-baseline needs a project: run "apiward init" first, and leave out --spec');
  const config = specs.length > 0 ? undefined : await loadProject(opts);
  // Loaded only here: other commands start faster without it
  const { trafficText, VerifyProblem, verifyProxy, verifyRecordings, writeBaselines } = await import("./verify/index.ts");
  const command = { specs, only: opts.api ?? [], context: opts.context ?? config?.context ?? "dev", ...(config !== undefined ? { config } : {}), ...(opts.server !== undefined ? { server: opts.server } : {}), ...(opts["write-baseline"] ? { renews: true } : {}) };
  const run = await (proxy === undefined ? verifyRecordings(command, files) : verifyProxy(command, proxy)).catch((err: unknown) => {
    throw err instanceof VerifyProblem ? new UsageError(err.message) : err;
  });
  const { result, traffic, root, notes, judged } = run;
  for (const n of [...notes, ...(format === "text" && !opts["write-baseline"] ? [] : unusableWaivers(result))]) process.stderr.write(`apiward: ${n}\n`);
  if (opts["write-baseline"]) {
    for (const line of await writeBaselines(judged, result)) process.stdout.write(`${line}\n`);
    return result.apis.some((a) => a.toolErrors.length > 0) ? 3 : 0;
  }
  const report =
    format === "json"
      ? `${JSON.stringify({ ...(JSON.parse(formatJson(result, { mandatory: (a) => failuresOf(config, a) })) as object), traffic }, null, 2)}\n`
      : format === "sarif"
        ? formatSarif(result, { toolVersion: VERSION, root })
        : format === "junit"
          ? junitReport(result, root, config)
          : `${textReport(result, opts)}${gateReport(result, config)}\n${trafficText(traffic)}`;
  if (opts.output !== undefined) await writeFile(resolve(process.cwd(), opts.output), report);
  else process.stdout.write(report);
  // The other formats have no place for how much was checked
  if (format === "sarif" || format === "junit") process.stderr.write(trafficText(traffic));
  return gatedExitCode(result, config);
}

/** What recorded traffic says about APIs that are to go. */
async function runRetirement(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json"].includes(format)) throw new UsageError(`unknown format for retirement: ${format}`);
  if (files.length === 0) throw new UsageError("retirement needs recorded traffic: apiward retirement traffic.har");
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('no .apiward.yaml found here or in a parent folder; it says which APIs are deprecated, and "apiward init" writes one');
  const [{ retirementReport, retirementText }, { VerifyProblem }] = await Promise.all([import("./verify/retirement.ts"), import("./verify/index.ts")]);
  const report = await retirementReport(config, files, opts.api ?? []).catch((err: unknown) => {
    throw err instanceof VerifyProblem ? new UsageError(err.message) : err;
  });
  const out = format === "json" ? `${JSON.stringify({ version: 1, ...report }, null, 2)}\n` : retirementText(report, opts.all === true);
  if (opts.output !== undefined) await writeFile(resolve(process.cwd(), opts.output), out);
  else process.stdout.write(out);
  return report.apis.some((a) => a.failed !== undefined || a.replacements.some((r) => r.failed !== undefined)) ? 3 : 0;
}

/** Write APIs in a later version of OpenAPI. */
async function runUpgrade(files: string[], opts: CheckFlags): Promise<number> {
  const cwd = process.cwd();
  if (opts.to !== undefined && !["3.0", "3.1", "3.2"].includes(opts.to)) throw new UsageError(`can't upgrade to "${opts.to}"; --to takes 3.0, 3.1 or 3.2`);
  let apis: { name: string; entry: string }[];
  let config: ProjectConfig | undefined;
  if (files.length > 0) {
    if (opts.api !== undefined) throw new UsageError("--api selects APIs from .apiward.yaml; don't combine it with file arguments");
    apis = files.map((f) => ({ name: displayPath(pathToFileURL(resolve(cwd, f)).href, cwd), entry: pathToFileURL(resolve(cwd, f)).href }));
  } else {
    config = await loadProject(opts);
    if (config === undefined) throw new UsageError('no .apiward.yaml found here or in a parent folder; pass files to upgrade, or run "apiward init"');
    const { api: only = [] } = opts;
    const unknown = only.find((id) => !config?.apis.some((a) => a.id === id));
    if (unknown !== undefined) throw new UsageError(`no API "${unknown}" in ${displayPath(config.uri, cwd)}`);
    apis = config.apis.flatMap((a) => (a.entry !== undefined && (only.length === 0 || only.includes(a.id)) ? [{ name: a.id, entry: a.entry }] : []));
    if (apis.length === 0) throw new UsageError("there are no OpenAPI descriptions to upgrade");
  }
  if (opts.output !== undefined && apis.length !== 1) throw new UsageError("--output takes the result of one API; pass one file");

  let fromSwagger = false;
  let code = 0;
  const done = new Set<string>();
  const written = new Map<string, string>(); // APIs can share files
  const from: Host = { readText: async (uri) => written.get(uri) ?? host.readText(uri) };
  for (const { name, entry } of apis) {
    const plan = await planUpgrade(entry, from, opts.to);
    if ("reason" in plan) {
      // Other APIs of a project can be GraphQL
      if (config !== undefined && opts.api === undefined && plan.reason.startsWith("not an OpenAPI")) continue;
      process.stdout.write(`${plan.failed ? "✖ " : ""}${name} ${plan.reason}\n\n`);
      if (plan.failed) code = 3;
      continue;
    }
    if (plan.from.startsWith("2")) fromSwagger = true;
    const output = opts.output === undefined ? undefined : resolve(cwd, opts.output);
    if (output !== undefined && (plan.upgrade.files.length !== 1 || !canMove(plan, entry, output))) throw new UsageError(`${name} consists of several files, so it can't be written to ${opts.output}; leave --output out`);
    let failed = false;
    for (const f of plan.upgrade.files) {
      if (opts["dry-run"]) written.set(f.uri, f.after);
      else if (output !== undefined) await writeFile(output, f.after);
      else if (await writeFixed(f)) done.add(f.uri);
      else {
        failed = true;
        process.stderr.write(`apiward: ${displayPath(f.uri, cwd)} changed while it was being upgraded, so it was not written; run the command again\n`);
      }
    }
    if (failed) {
      code = 3;
      continue;
    }
    const display = (uri: string) => displayPath(output === undefined ? uri : pathToFileURL(output).href, cwd);
    process.stdout.write(`${formatUpgrade(name, plan, { dryRun: opts["dry-run"] === true, display })}\n`);
    if (plan.newErrors.length > 0 && code === 0) code = 1;
  }

  if (config !== undefined && done.size > 0) {
    // A baseline or waiver knows a rule by its name in any version, but `rules:` and `gate:` don't
    if (/\b(?:swagger2|oas3\.[01])\//.test(await host.readText(config.uri).catch(() => ""))) {
      process.stdout.write(`Rule IDs start with the OpenAPI version, such as oas3.1/schema-valid, so check the ones in ${displayPath(config.uri, cwd)}. Baselines and waivers keep working.\n`);
    }
    const moved: string[] = [];
    for (const uri of [config.waivers, ...config.apis.map((a) => a.baseline)]) if (/\/(?:definitions|parameters|responses|securityDefinitions)\//.test(await host.readText(uri).catch(() => "")) && fromSwagger) moved.push(displayPath(uri, cwd));
    if (moved.length > 0) process.stdout.write(`Places such as /definitions/… are below /components now, so check ${moved.join(", ")}. "apiward baseline" writes baselines anew.\n`);
  }
  return code;
}

/** D5: re-pin npm packs in apiward.lock after reviewing an update. */
async function runLock(opts: CheckFlags): Promise<number> {
  const config = await loadProject(opts);
  if (config === undefined) throw new UsageError('no .apiward.yaml found; run "apiward init" first');
  const views = await resolveViews(config);
  const errors = views.flatMap((v) => v.packSet.errors);
  if (errors.length > 0) throw new ConfigProblem(errors);
  const packSet = packsOf(views);
  await checkLock(config, packSet, true);
  const npm = packSet.packs.filter((p) => p.source === "npm");
  process.stdout.write(
    npm.length === 0
      ? `✔ ${LOCK_FILE}: no npm packs to pin\n`
      : `✔ ${LOCK_FILE}:\n${npm.map((p) => `  ${p.manifest.name}@${p.manifest.version}  ${p.integrity}`).join("\n")}\n`,
  );
  return 0;
}

/** The APIs whose rules include `apiward:agents`. A rule pack that can't be read doesn't stop the comparison. */
async function apisForAgents(config: ProjectConfig): Promise<string[]> {
  const found: string[] = [];
  let problem: string | undefined;
  try {
    for (const v of await resolveViews(config)) {
      if (v.packSet.optional.includes("agents")) found.push(...v.config.apis.map((a) => a.id));
      else problem ??= v.packSet.errors[0]?.message;
    }
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  if (problem !== undefined) process.stderr.write(`apiward: a rule pack can't be read, so changed descriptions may only be listed with --descriptions: ${problem}\n`);
  return found;
}

/** Loaded only here: other commands start faster without it. */
async function observeTraffic(files: readonly string[], apis: readonly BaseApi[], server: string | undefined, config: ProjectConfig | undefined): Promise<ReadonlyMap<BaseApi, ApiUsage>> {
  const [{ observeRecordings }, { VerifyProblem }] = await Promise.all([import("./verify/observe.ts"), import("./verify/index.ts")]);
  const { usage, notes } = await observeRecordings(files, apis, { server, config }).catch((err: unknown) => {
    throw err instanceof VerifyProblem ? new UsageError(err.message) : err;
  });
  for (const n of notes) process.stderr.write(`apiward: ${n}\n`);
  return usage;
}

/** FR-BC-1..3: semantic diff of each API against a git revision, or of two files. */
async function runDiff(files: string[], opts: CheckFlags): Promise<number> {
  const format = opts.format ?? "text";
  if (!["text", "json", "markdown", "junit"].includes(format)) throw new UsageError(`unknown format for diff: ${format}`);
  onlyInJson(opts, format);
  const cwd = process.cwd();
  let diffs: ApiDiff[];
  let gates: ProjectConfig | undefined;
  const { traffic = [], server } = opts;
  if (server !== undefined && traffic.length === 0) throw new UsageError("--server says where recorded requests went; use it with --traffic");
  const choices = { today: today(), trace: opts.trace === true, observe: traffic.length === 0 ? undefined : (apis: readonly BaseApi[]) => observeTraffic(traffic, apis, server, gates) };
  if (files.length > 0) {
    if (files.length !== 2) throw new UsageError("diff needs two files (old, new), or --base <git-ref>");
    if (opts.base !== undefined) throw new UsageError("use either two files or --base, not both");
    const [a, b] = files.map((f) => pathToFileURL(resolve(cwd, f)).href) as [string, string];
    const root = pathToFileURL(cwd).href.replace(/\/?$/, "/");
    diffs = [await diffFiles(packs, host, a, b, opts.successor ? "successor" : "same-version", root, opts.descriptions === true, choices)];
  } else {
    if (opts.base === undefined) throw new UsageError("diff needs --base <git-ref> (e.g. origin/main), or two files");
    const config = await loadProject(opts);
    gates = config;
    if (config === undefined) throw new UsageError('diff --base needs a project: run "apiward init" first, or pass two files');
    const base = revision(opts.base);
    let acknowledgements: ChangeWaiver[] = [];
    const file = await readOptional(host, config.waivers, config.root);
    if (file.error !== undefined) process.stderr.write(`apiward: waivers ignored: ${file.error}\n`);
    if (file.text !== undefined) {
      const parsed = parseWaivers(file.text, config.waivers);
      acknowledgements = parsed.changes;
      for (const p of parsed.problems) process.stderr.write(`apiward: ignored waiver: ${p.message} (${displayPath(p.source.replace(/ \[\d+\]$/, ""), cwd)})\n`);
    }
    // An API for agents, by its own rule set
    const forAgents = new Set(opts.descriptions === true ? [] : await apisForAgents(config));
    diffs = await diffProject(config, packs, host, base, opts.api ?? [], acknowledgements, (id) => opts.descriptions === true || forAgents.has(id), choices);
  }

  diffs = diffs.map((d) => (d.result !== undefined && !comparesMandatory(gateFor(gates, d.api)) ? { ...d, result: allowBreaking(d.result) } : d));
  const out =
    format === "json"
      ? JSON.stringify({ version: 1, apis: diffs }, null, 2) + "\n"
      : format === "markdown"
        ? formatDiffMarkdown(diffs)
        : format === "junit"
          ? formatDiffJunit(diffs)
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
  const seen = new Set<string>();
  const withTests = (await prepare(config, []))
    .flatMap((v) => v.run.rules)
    .filter((r) => r.tests !== undefined && !seen.has(JSON.stringify([r.meta.id, r.tests])) && seen.add(JSON.stringify([r.meta.id, r.tests]))); // rule sets can share a pack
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
  // Record everything that isn't waived: ignore the old baseline so fixed entries are pruned.
  const views = (await prepare(config, opts.api ?? [], { context: opts.context })).map((v) => ({ ...v, run: { ...v.run, apis: v.run.apis.map(({ baseline: _old, ...api }) => api) } }));
  const result = await checkViews(views, { host, context: opts.context ?? config.context, order: config.apis.map((a) => a.id) });
  // What a waiver should accept for a while is recorded for good if the waiver can't be used
  for (const n of [...notesOf(views), ...unusableWaivers(result)]) process.stderr.write(`apiward: ${n}\n`);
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
  const { apis: found, leftOut } = await discover(cwd, packs, host);
  await writeFile(path, starterConfig(found));
  process.stdout.write(
    found.length === 0
      ? "Wrote .apiward.yaml, but found no API descriptions; add them under apis:\n"
      : `Wrote .apiward.yaml with ${found.length} API${found.length === 1 ? "" : "s"}:\n${found
          .map((f) => `  ${f.id.padEnd(24)} ${f.entry ?? filesOf(f.files ?? [])}${f.version ? `  (${f.format} ${f.version})` : ""}`)
          .join("\n")}\n${leftOut
          .map((l) => `Left out ${l.paths.length} ${l.reason}${l.paths.length === 1 ? "" : "s"}: ${filesOf(l.paths)}\n`)
          .join("")}Next: apiward check\n`,
  );
  return 0;
}

function filesOf(paths: readonly string[]): string {
  return `${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}`;
}

/** Convert a Spectral ruleset into a local rule pack. An existing .apiward.yaml is never edited. */
async function runImport(file: string | undefined, opts: CheckFlags): Promise<number> {
  const cwd = process.cwd();
  const namespace = opts.namespace ?? "spectral";
  if (!isNamespace(namespace)) {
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
    result = convertFile(source, { namespace, recommendedRules });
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
    const { apis: found } = await discover(cwd, packs, host);
    await writeFile(resolve(cwd, ".apiward.yaml"), starterConfig(found, [ref]));
    out.push(`Wrote .apiward.yaml with ${found.length} API${found.length === 1 ? "" : "s"}${found.length === 0 ? "; add them under apis:" : ""}`, "Next: apiward check");
  } else {
    const from = relative(dirname(config), dir).split("\\").join("/");
    out.push(`Next: add the pack to extends: in ${displayPath(pathToFileURL(config).href, cwd)}, then run "apiward check"`, "  extends:", `    - ${from.startsWith("..") ? from : `./${from}`}`);
  }
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigProblem) {
      process.stderr.write(configErrors(err));
    } else if (err instanceof UsageError) {
      const name = commandIn(process.argv.slice(2));
      process.stderr.write(`apiward: ${err.message}\nRun "apiward ${name === undefined ? "" : `${name} `}--help" for usage.\n`);
    } else {
      process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    }
    process.exitCode = 3;
  },
);
