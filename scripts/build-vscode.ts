#!/usr/bin/env node
/**
 * Build the VS Code extension: build/vscode/ (load it with --extensionDevelopmentPath)
 * and build/apiward-vscode.vsix.
 *
 * It is the npm package plus the client in packages/vscode, so the editor and
 * the CLI run the same code. `--no-package` skips the .vsix, which needs vsce from npm.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "build", "vscode");
const VSCE = "@vscode/vsce@4.1.1";

execFileSync(process.execPath, [join(ROOT, "scripts", "build.ts")], { stdio: "inherit" });
rmSync(OUT, { recursive: true, force: true });
cpSync(join(ROOT, "build", "apiward"), OUT, { recursive: true, filter: (p) => !/apiward\/(package\.json|README\.md|schema|docs)$/.test(p.replaceAll("\\", "/").replace(/^.*\/build\//, "")) });
execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.vscode.json"), "--noEmit", "false", "--rewriteRelativeImportExtensions", "--rootDir", join(ROOT, "packages"), "--outDir", OUT], { stdio: "inherit" });
const { private: _, ...manifest } = JSON.parse(readFileSync(join(ROOT, "packages/vscode/package.json"), "utf8")) as Record<string, unknown>;
writeFileSync(join(OUT, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
mkdirSync(join(OUT, "media"));
copyFileSync(join(ROOT, "packages/vscode/media/icon.png"), join(OUT, "media/icon.png"));
copyFileSync(join(ROOT, "packages/vscode/README.md"), join(OUT, "README.md"));
console.log("✔ build/vscode");

if (!process.argv.includes("--no-package")) {
  const vsix = join(ROOT, "build", "apiward-vscode.vsix");
  execFileSync("npx", ["--yes", VSCE, "package", "--no-dependencies", "--out", vsix], { cwd: OUT, stdio: ["ignore", "ignore", "inherit"] });
  console.log(`✔ build/apiward-vscode.vsix: ${(statSync(vsix).size / 1024).toFixed(0)} KB`);
}
