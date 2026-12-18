#!/usr/bin/env node
/**
 * Runs the built extension in a real VS Code, with its own empty profile.
 *
 *   npm run build:vscode && npm run test:vscode [-- --vscode <path to the VS Code program>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const i = process.argv.indexOf("--vscode");
const program = i !== -1 ? process.argv[i + 1] : (process.env["VSCODE_PATH"] ?? ["/Applications/Visual Studio Code.app/Contents/MacOS/Code", "/usr/share/code/code"].find((p) => existsSync(p)));
if (program === undefined) throw new Error("no VS Code found: pass --vscode <path> or set VSCODE_PATH");
if (!existsSync(join(ROOT, "build/vscode/package.json"))) throw new Error("build/vscode is missing: run npm run build:vscode");

const dir = realpathSync(mkdtempSync("/tmp/apiward-vscode-")); // short: VS Code's socket path has a length limit
try {
  const folder = join(dir, "project");
  mkdirSync(folder);
  writeFileSync(join(folder, ".apiward.yaml"), "extends: []\napis:\n  shop: { entry: openapi.yaml }\n");
  writeFileSync(join(folder, "openapi.yaml"), 'openapi: 3.1.0\ninfo: { title: Shop, version: 1.0.0 }\npaths:\n  /pets:\n    get:\n      responses:\n        "200":\n          description: OK\n          content:\n            application/json:\n              schema: { $ref: "schemas.yaml#/Pet" }\n');
  writeFileSync(join(folder, "schemas.yaml"), "# Shared\nPet:\n  type: object\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "first"]]) execFileSync("git", args, { cwd: folder });
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const r = spawnSync(program, [folder, `--extensionDevelopmentPath=${join(ROOT, "build/vscode")}`, `--extensionTestsPath=${join(ROOT, "packages/vscode/test/in-vscode.cjs")}`, `--user-data-dir=${join(dir, "user")}`, `--extensions-dir=${join(dir, "ext")}`, "--disable-workspace-trust", "--disable-updates", "--skip-welcome", "--skip-release-notes", "--disable-gpu", ...(process.platform === "linux" ? ["--no-sandbox"] : [])], { env, encoding: "utf8", timeout: 90_000 });
  if (r.status !== 0) {
    console.error(`✖ exit code ${r.status ?? r.signal}\n${(r.stdout + r.stderr).slice(-6000)}`);
    process.exitCode = 1;
  } else console.log("✔ The extension works in VS Code: mistakes and breaking changes as you type, quick fixes, hover and $ref navigation");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
