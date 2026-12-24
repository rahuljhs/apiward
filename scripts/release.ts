#!/usr/bin/env node
// Start a release: set the new version everywhere, run the checks, commit and push to main.
// .github/workflows/release.yml then publishes to npm and tags the commit.
//
//   npm run release patch              0.2.2 → 0.2.3 (or: minor, major, 1.0.0-rc.1)
//   npm run release patch -- --dry-run   show what would change; writes nothing
//   npm run release patch -- --no-checks  leave the checks to the pull request (start-release.yml)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The version after `current`: a semver step, or an explicit version that is higher. */
export function nextVersion(current: string, step: string): string {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  const c = parse(current);
  if (c === null) throw new Error(`the current version "${current}" is not a semantic version`);
  const [major, minor, patch] = [Number(c[1]), Number(c[2]), Number(c[3])];
  if (step === "major") return `${major + 1}.0.0`;
  if (step === "minor") return `${major}.${minor + 1}.0`;
  if (step === "patch") return c[4] === undefined ? `${major}.${minor}.${patch + 1}` : `${major}.${minor}.${patch}`;
  const n = parse(step);
  if (n === null) throw new Error(`"${step}" is not patch, minor, major or a version like 1.2.3`);
  const order = Number(n[1]) - major || Number(n[2]) - minor || Number(n[3]) - patch;
  if (order < 0 || (order === 0 && !(c[4] !== undefined && (n[4] === undefined || n[4] !== c[4])))) throw new Error(`${step} is not higher than ${current}`);
  return step;
}

/** The text of a file with the version replaced; throws if the file doesn't mention it as expected. */
export function setVersion(path: string, text: string, from: string, to: string): string {
  const line = (v: string) => v.split(".").slice(0, 2).join(".");
  let out = text;
  if (path.endsWith("package.json") || path === "server.json") out = text.replaceAll(`"${from}"`, `"${to}"`);
  else if (path === "action/action.yml") out = text.replace(`default: "${from}"`, `default: "${to}"`);
  else {
    // Documents name the release line (0.2), which a patch doesn't change
    if (line(from) === line(to)) return text;
    out = text.replaceAll(`action@v${line(from)}`, `action@v${line(to)}`).replaceAll(`apiward@${line(from)} `, `apiward@${line(to)} `).replaceAll(`apiward@${line(from)}/`, `apiward@${line(to)}/`).replaceAll(`\`@${line(from)}\``, `\`@${line(to)}\``).replaceAll(`\`@${line(from)}.0\``, `\`@${line(to)}.0\``).replaceAll(`apiward/v${line(from)}/`, `apiward/v${line(to)}/`).replaceAll(`APIWARD_VERSION: "${line(from)}`, `APIWARD_VERSION: "${line(to)}`).replaceAll(`ghcr.io/rahuljhs/apiward:${line(from)}`, `ghcr.io/rahuljhs/apiward:${line(to)}`).replace(`**Status: ${line(from)}.**`, `**Status: ${line(to)}.**`);
  }
  if (out === text) throw new Error(`${path}: found no ${from} to replace`);
  return out;
}

/** An option that isn't known, such as --help or a mistyped --dry-run, must not release anything. */
export function checkOptions(args: readonly string[]): void {
  const unknown = args.find((a) => a.startsWith("-") && !["--dry-run", "--no-checks"].includes(a) && !a.startsWith("--trailer="));
  if (unknown !== undefined) throw new Error(`there is no option ${unknown}; there are --dry-run, --no-checks and --trailer=...`);
}

function main(args: readonly string[]): void {
  checkOptions(args);
  const dryRun = args.includes("--dry-run");
  const [step] = args.filter((a) => !a.startsWith("--"));
  const trailer = args.find((a) => a.startsWith("--trailer=")); // added to the commit message, e.g. a co-author
  if (step === undefined) throw new Error("say what to release: npm run release patch (or minor, major, or a version)");

  const git = (...a: string[]) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
  const npm = (...a: string[]) => execFileSync("npm", a, { cwd: ROOT, stdio: "inherit" });
  const read = (path: string) => readFileSync(`${ROOT}${path}`, "utf8");

  const current = (JSON.parse(read("packages/cli/package.json")) as { version: string }).version;
  const version = nextVersion(current, step);
  const files = [...readdirSync(`${ROOT}packages`).map((p) => `packages/${p}/package.json`), "server.json", "action/action.yml", "action/README.md", "README.md", "docs/getting-started.md", "docs/gateways.md", "docs/ci.md", "docs/embed.md", "gitlab/apiward.yml"];
  const changed = files.map((path) => ({ path, before: read(path) })).map((f) => ({ ...f, after: setVersion(f.path, f.before, current, version) })).filter((f) => f.after !== f.before);

  console.log(`Release ${current} → ${version}\n${changed.map((f) => `  ${f.path}`).join("\n")}\n  package-lock.json`);
  if (dryRun) return;

  if (git("status", "--porcelain") !== "") throw new Error("there are uncommitted changes; commit or stash them first");
  if (git("branch", "--show-current") !== "main") throw new Error("releases are made from main: git switch main");
  git("fetch", "--quiet", "origin", "main");
  if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) throw new Error("main is not the same as origin/main: pull or push first");
  if (git("ls-remote", "--tags", "origin", `refs/tags/v${version}`) !== "") throw new Error(`v${version} was already released`);

  try {
    for (const f of changed) writeFileSync(`${ROOT}${f.path}`, f.after);
    npm("install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error");
    if (!args.includes("--no-checks")) npm("run", "--silent", "ci");
  } catch {
    git("restore", ".");
    throw new Error("the checks failed, so nothing was released and the version is unchanged");
  }
  // main takes changes only through pull requests that passed CI: the release too
  const branch = `release-${version}`;
  git("switch", "--quiet", "-c", branch);
  git("commit", "--quiet", "--all", "-m", `Release ${version}`, ...(trailer !== undefined ? [trailer] : []));
  git("push", "--quiet", "-u", "origin", branch);
  const gh = (...a: string[]) => execFileSync("gh", a, { cwd: ROOT, encoding: "utf8" }).trim();
  let url: string;
  try {
    url = gh("pr", "create", "--base", "main", "--head", branch, "--title", `Release ${version}`, "--body", `Publishes ${version} once CI has passed and this is merged.`);
    gh("pr", "merge", url, "--auto", "--merge", "--delete-branch");
  } catch {
    // Without the branch, which also closes the pull request, the next attempt can start again
    git("push", "--quiet", "origin", "--delete", branch);
    git("switch", "--quiet", "main");
    git("branch", "--quiet", "-D", branch);
    throw new Error("the pull request could not be opened (see above), so nothing was released");
  }
  git("switch", "--quiet", "main");
  console.log(`\n✔ ${url}\n  merges itself when CI passes. Then GitHub publishes and tags ${version}:\n  https://github.com/rahuljhs/apiward/actions/workflows/release.yml`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`✖ ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
