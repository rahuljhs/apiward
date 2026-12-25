/** Entry point of the GitHub Action (action.yml). Node runs this file directly. */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBase, type PullEvent } from "./base.ts";
import { npmCommand } from "./npm.ts";
import { GitHub, GitHubError } from "./github.ts";
import { annotations, command, renderReport, sarifForCodeScanning, toolErrors, totals, worthCommenting, type CheckReport, type DiffReport, type ReportInput } from "./report.ts";

const env = (name: string): string => process.env[name] ?? "";
const log = (line: string) => process.stdout.write(`${line}\n`);
const warn = (message: string) => log(command("warning", { title: "Apiward" }, message));

/** Print text that may hold spec content without GitHub reading workflow commands in it. */
function logVerbatim(text: string): void {
  if (text.trim() === "") return;
  const token = randomUUID();
  log(`::stop-commands::${token}`);
  log(text.trimEnd());
  log(`::${token}::`);
}

function flag(name: string): boolean {
  const v = env(name).trim().toLowerCase();
  if (v !== "true" && v !== "false") throw new Error(`${name.replace("APIWARD_", "").toLowerCase()} must be true or false, not "${v}"`);
  return v === "true";
}

/** Install the CLI in a folder of its own; returns its entry point. */
function install(version: string, temp: string): string {
  let spec: string;
  if (version.endsWith(".tgz")) spec = resolve(version);
  else if (/^[\w.^~+-]+$/.test(version)) spec = `apiward@${version}`;
  else throw new Error(`version: "${version}" is not a version or npm range`);
  const dir = join(temp, "cli");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  const [npm, first] = npmCommand();
  execFileSync(npm, [...first, "install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error", spec], { cwd: dir, stdio: ["ignore", "ignore", "inherit"] });
  const root = join(dir, "node_modules", "apiward");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { bin: { apiward: string } };
  return join(root, manifest.bin.apiward);
}

interface Run<T> {
  readonly code: number;
  readonly report?: T;
  readonly failure?: string;
}

function runCli<T>(cli: string, cwd: string, args: string[], output: string): Run<T> {
  // The CLI loads the repository's custom rules: don't hand it the token.
  const { APIWARD_TOKEN: _token, ...rest } = process.env;
  const r = spawnSync(process.execPath, [cli, ...args, "--output", output], { cwd, encoding: "utf8", env: { ...rest, NO_COLOR: "1" }, maxBuffer: 64 * 1024 * 1024 });
  logVerbatim(r.stderr ?? "");
  const code = r.status ?? 3;
  if (existsSync(output)) return { code, report: JSON.parse(readFileSync(output, "utf8")) as T };
  const said = (r.stderr ?? "").replace(/^apiward: /gm, "").replace(/^Run "apiward (?:[a-z]+ ){0,2}--help" for usage\.$/gm, "").trim();
  return { code: code === 0 ? 3 : code, failure: `apiward ${args[0]}: ${said || (r.error?.message ?? `stopped with exit code ${code}`)}` };
}

/** The folder diff locations are relative to: where the config file is. */
function configFolder(cwd: string, config: string): string {
  if (config !== "") return dirname(resolve(cwd, config));
  for (let dir = cwd; ; dir = dirname(dir)) {
    if ([".apiward.yaml", ".apiward.yml", ".apiward.json"].some((f) => existsSync(join(dir, f)))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

async function main(): Promise<number> {
  const token = env("APIWARD_TOKEN");
  const wants = { comment: flag("APIWARD_COMMENT"), annotations: flag("APIWARD_ANNOTATIONS"), sarif: flag("APIWARD_SARIF") };
  const strict = flag("APIWARD_STRICT_CONFIG");
  const cwd = realpathSync(resolve(env("APIWARD_DIRECTORY") || "."));
  const config = env("APIWARD_CONFIG");
  const event = (env("GITHUB_EVENT_PATH") ? JSON.parse(readFileSync(env("GITHUB_EVENT_PATH"), "utf8")) : {}) as PullEvent;
  const serverUrl = env("GITHUB_SERVER_URL") || "https://github.com";
  const apiUrl = env("GITHUB_API_URL") || "https://api.github.com";
  const github = new GitHub({ token, repository: env("GITHUB_REPOSITORY"), apiUrl, graphqlUrl: env("GITHUB_GRAPHQL_URL") || `${apiUrl}/graphql` });
  const temp = mkdtempSync(join(env("RUNNER_TEMP") || "/tmp", "apiward-"));

  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  // Git gives the root with links resolved, and on Windows long names (RUNNER~1 is runneradmin). Use the folder as it was given.
  const prefix = git("rev-parse", "--show-prefix").replace(/\/$/, "");
  const here = resolve(cwd);
  const repoRoot = prefix === "" ? here : here.split(sep).join("/").endsWith(`/${prefix}`) ? here.slice(0, here.length - prefix.length - 1) : realpathSync(git("rev-parse", "--show-toplevel"));
  const projectRoot = configFolder(cwd, config);
  const path = (uri: string): string => {
    if (/^https?:/.test(uri)) return uri;
    const abs = uri.startsWith("file:") ? fileURLToPath(uri) : resolve(projectRoot, decode(uri));
    const rel = relative(repoRoot, abs);
    return (rel.startsWith("..") || isAbsolute(rel) ? abs : rel).split(sep).join("/");
  };

  const cli = install(env("APIWARD_VERSION"), temp);
  const version = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
  const shared = [...(config !== "" ? ["--config", config] : [])];
  const failures: string[] = [];

  let base: string | undefined;
  let baseFailed = false;
  try {
    base = await resolveBase({ cwd, input: env("APIWARD_BASE"), event, token, serverUrl, mergeBase: (b, h) => github.mergeBase(b, h), warn });
  } catch (err) {
    baseFailed = true;
    failures.push((err as Error).message);
  }

  const checkArgs = ["check", "--context", env("APIWARD_CONTEXT") || "ci", ...(strict ? ["--strict-config"] : []), ...shared];
  const check = runCli<CheckReport>(cli, cwd, [...checkArgs, "--format", "json"], join(temp, "check.json"));
  const diff = base !== undefined ? runCli<DiffReport>(cli, cwd, ["diff", "--base", base, "--format", "json", ...shared], join(temp, "diff.json")) : undefined;
  const configWarnings = check.report?.configWarnings ?? [];
  if (!strict) configWarnings.forEach(warn);
  // An invalid config stops both runs with the same message: say it once.
  if (check.failure !== undefined) failures.push(check.failure);
  if (diff?.failure !== undefined && diff.failure.replace("diff", "check") !== check.failure) failures.push(diff.failure);

  const exitCode = Math.max(check.code, diff?.code ?? 0, baseFailed ? 3 : 0);
  const pr = event.pull_request;
  const input: ReportInput = {
    ...(check.report && { check: check.report }),
    ...(diff?.report && { diff: diff.report }),
    failures,
    ...(strict && { configMistakes: configWarnings }),
    exitCode,
    version,
    ...(base !== undefined && { base }),
    head: git("rev-parse", "HEAD"),
    ...(pr !== undefined && { commit: pr.head.sha }),
    path,
    ...(env("GITHUB_REPOSITORY") && { repoUrl: `${serverUrl}/${env("GITHUB_REPOSITORY")}` }),
  };
  const report = renderReport(input);
  const reportFile = join(temp, "report.md");
  writeFileSync(reportFile, report);
  if (env("GITHUB_STEP_SUMMARY")) appendFileSync(env("GITHUB_STEP_SUMMARY"), `${report}\n`);

  // Projects in one repository each get their own comment and code scanning category.
  const project = [path(cwd), config].filter(Boolean).join("/");
  const t = totals(input);
  const outputs: Record<string, string | number> = { "exit-code": exitCode, errors: t.errors, warnings: t.warnings, breaking: t.breaking, "report-file": reportFile };

  if (wants.sarif && check.report !== undefined) {
    const file = join(temp, "apiward.sarif");
    const sarif = spawnSync(process.execPath, [cli, ...checkArgs, "--format", "sarif", "--output", file], { cwd, stdio: "ignore" });
    if (existsSync(file)) {
      writeFileSync(file, sarifForCodeScanning(readFileSync(file, "utf8"), path));
      outputs["sarif-file"] = file;
      outputs["sarif-category"] = `apiward${project ? `-${createHash("sha256").update(project).digest("hex").slice(0, 12)}` : ""}`;
    } else warn(`No SARIF was written (exit code ${sarif.status})`);
  }
  if (env("GITHUB_OUTPUT")) appendFileSync(env("GITHUB_OUTPUT"), Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(""));

  if (wants.annotations) for (const a of annotations(input)) log(a);
  // Whatever is turned off, the log must say why the job failed
  for (const e of input.configMistakes ?? []) log(command("error", { title: "Mistake in the config" }, e));
  for (const e of toolErrors(input)) log(command("error", { title: "Apiward could not finish" }, e));

  if (wants.comment && pr !== undefined) {
    const marker = `<!-- apiward-report:${createHash("sha256").update(project).digest("hex").slice(0, 12)} -->`;
    try {
      const url = await github.upsertComment(pr.number, marker, report, worthCommenting(input));
      log(url !== undefined ? `Comment: ${url}` : "No comment: the contract didn't change and nothing failed");
    } catch (err) {
      const denied = err instanceof GitHubError && (err.status === 403 || err.status === 404);
      warn(
        denied
          ? "Could not write the pull request comment: the token needs the pull-requests write permission (pull requests from forks never have it). The report is in the job summary."
          : `Could not write the pull request comment: ${(err as Error).message}. The report is in the job summary.`,
      );
    }
  }

  log(`Apiward ${version}: ${t.breaking} breaking, ${t.errors} errors, ${t.warnings} warnings (exit code ${exitCode})`);
  return exitCode;
}

function decode(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    log(command("error", { title: "Apiward" }, err instanceof Error ? err.message : String(err)));
    process.exitCode = 3;
  },
);
