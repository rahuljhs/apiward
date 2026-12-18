// Enforces the zero-dependency and format-neutral-core rules (NFR-DEP-1/2, NFR-EXT-1, ADR 0002, 0006, 0007).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const problems: string[] = [];

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Manifest;
const isInternal = (name: string) => name === "apiward" || name.startsWith("@apiward/");

// 1. Root manifest: no runtime deps, only the allowed dev deps.
const root = readJson(join(repo, "package.json"));
for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
  for (const dep of Object.keys(root[field] ?? {})) problems.push(`package.json: "${dep}" in ${field}; the root may not have runtime dependencies`);
}
const allowedDev = new Set(["typescript", "@types/node"]);
for (const dep of Object.keys(root.devDependencies ?? {})) {
  if (!allowedDev.has(dep)) problems.push(`package.json: dev dependency "${dep}" is not allowed (only ${[...allowedDev].join(", ")})`);
}

// 2. Package manifests: only internal dependencies.
const packagesDir = join(repo, "packages");
const packages = readdirSync(packagesDir).filter((d) => statSync(join(packagesDir, d)).isDirectory());
for (const pkg of packages) {
  const path = join(packagesDir, pkg, "package.json");
  let manifest: Manifest;
  try {
    manifest = readJson(path);
  } catch {
    continue;
  }
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"] as const) {
    for (const dep of Object.keys(manifest[field] ?? {})) {
      if (!isInternal(dep)) problems.push(`${relative(repo, path)}: "${dep}" in ${field}; packages may only depend on @apiward/* packages`);
    }
  }
}

// 3. Engine and format packs: no runtime-specific or third-party imports; engine never imports a format pack.
const importPattern =
  /(?:^|[^.\w$])(?:import|export)\s+(?:type\s+)?(?:[\w*${}\s,]+\s+from\s+)?["']([^"']+)["']|(?:^|[^.\w$])import\s*\(\s*["']([^"']+)["']\s*\)/gm;

function* sourceFiles(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|mts|js|mjs)$/.test(name)) yield path;
  }
}

function checkImports(pkg: string, allowed: (spec: string) => string | undefined): void {
  checkImportsIn(join(packagesDir, pkg, "src"), allowed);
}

function checkImportsIn(dir: string, allowed: (spec: string) => string | undefined): void {
  for (const file of sourceFiles(dir)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(importPattern)) {
      const spec = match[1] ?? match[2];
      if (spec === undefined || spec.startsWith(".")) continue;
      const reason = allowed(spec);
      if (reason !== undefined) {
        const offset = match.index + Math.max(0, match[0].search(/import|export/));
        const line = text.slice(0, offset).split("\n").length;
        problems.push(`${relative(repo, file)}:${line}: import "${spec}": ${reason}`);
      }
    }
  }
}

const runtimeReason = (spec: string) =>
  spec.startsWith("node:") || /^(fs|path|url|os|util|crypto|http|https|child_process|worker_threads|stream)(\/|$)/.test(spec)
    ? "runtime-specific modules are not allowed here; use the Host interface (ADR 0006)"
    : undefined;

checkImports("engine", (spec) => {
  if (spec.startsWith("@apiward/format-")) return "the engine must stay format-neutral and never import a format pack (ADR 0007)";
  return runtimeReason(spec) ?? "the engine may not import other packages (zero dependencies, ADR 0002)";
});

for (const pkg of packages.filter((p) => p.startsWith("format-"))) {
  checkImports(pkg, (spec) => {
    if (spec === "@apiward/engine") return undefined;
    return runtimeReason(spec) ?? "format packs may only import @apiward/engine (ADR 0002, 0007)";
  });
}

// 4. The GitHub Action runs straight from a checkout, with nothing installed.
checkImportsIn(join(repo, "action", "src"), (spec) =>
  spec.startsWith("node:") ? undefined : "the Action runs without npm install; only node: modules and its own files are available",
);

if (problems.length > 0) {
  console.error(`✖ Dependency rules violated (${problems.length}):\n`);
  for (const p of problems) console.error(`  ${p}`);
  process.exitCode = 1;
} else {
  console.log(`✔ Dependency rules OK (${packages.length} packages: zero runtime dependencies, format-neutral engine)`);
}
