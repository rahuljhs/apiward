#!/usr/bin/env node
/**
 * Build the publishable `apiward` npm package into build/apiward/.
 *
 * Node runs our TypeScript directly in a checkout, but refuses to strip types
 * under node_modules, so the published package is compiled JavaScript. All
 * workspace packages ship inside the one `apiward` package (no npm scope
 * needed); `@apiward/*` imports are rewritten to relative paths.
 *
 *   node scripts/build.ts            # build
 *   node scripts/build.ts --pack     # build and `npm pack` into build/
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDocs } from "./build-docs.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "build", "apiward");
const PACKAGES: Record<string, string> = {
  "@apiward/engine": "engine",
  "@apiward/format-openapi": "format-openapi",
  "@apiward/format-graphql": "format-graphql",
  "@apiward/mock": "mock",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

rmSync(join(ROOT, "build"), { recursive: true, force: true });
execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.build.json")], { stdio: "inherit" });

// 1. Workspace imports → relative paths inside the package.
let rewritten = 0;
for (const file of walk(OUT).filter((f) => f.endsWith(".js"))) {
  const text = readFileSync(file, "utf8");
  const next = text.replace(/(from\s+|import\s*\(\s*)"(@apiward\/[a-z-]+)"/g, (whole, prefix: string, spec: string) => {
    const dir = PACKAGES[spec];
    if (dir === undefined) throw new Error(`${relative(ROOT, file)}: unknown workspace import ${spec}`);
    let rel = relative(dirname(file), join(OUT, dir, "src", "index.js")).split(sep).join("/");
    if (!rel.startsWith(".")) rel = `./${rel}`;
    rewritten++;
    return `${prefix}"${rel}"`;
  });
  if (/["']@apiward\//.test(next)) throw new Error(`${relative(ROOT, file)}: an @apiward import was not rewritten`);
  if (next !== text) writeFileSync(file, next);
}

// 2. Data files tsc doesn't copy (licenses and notices next to bundled schemas).
for (const [from, to] of [
  ["packages/format-openapi/src/schemas/LICENSE", "format-openapi/src/schemas/LICENSE"],
  ["packages/format-openapi/src/schemas/NOTICE.md", "format-openapi/src/schemas/NOTICE.md"],
  ["packages/format-openapi/src/schemas/json-schema-2020-12/LICENSE", "format-openapi/src/schemas/json-schema-2020-12/LICENSE"],
  ["packages/format-openapi/src/recommended/README.md", "format-openapi/src/recommended/README.md"],
  ["LICENSE", "LICENSE"],
  ["README.md", "README.md"],
] as const) {
  const src = join(ROOT, from);
  if (!existsSync(src)) throw new Error(`missing ${from}`);
  mkdirSync(dirname(join(OUT, to)), { recursive: true });
  cpSync(src, join(OUT, to));
}
// Permanent URL for editors (D9): https://cdn.jsdelivr.net/npm/apiward/schema/config-v1.json
mkdirSync(join(OUT, "schema"), { recursive: true });
cpSync(join(ROOT, "packages/engine/src/project/config-v1.json"), join(OUT, "schema", "config-v1.json"));

// The documentation for web pages, in one file: https://cdn.jsdelivr.net/npm/apiward/docs/apiward-docs.js
const docs = buildDocs(join(OUT, "docs"));

// 3. Manifests. cli/package.json lets main.js read its version from "../package.json".
const cli = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as { version: string; description: string };
const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { engines?: Record<string, string> };
const listing = JSON.parse(readFileSync(join(ROOT, "server.json"), "utf8")) as { name: string };
const manifest = {
  name: "apiward",
  mcpName: listing.name, // proves to the MCP registry that the listing in server.json is ours
  version: cli.version,
  description: cli.description,
  license: "Apache-2.0",
  type: "module",
  repository: { type: "git", url: "git+https://github.com/rahuljhs/apiward.git" },
  homepage: "https://github.com/rahuljhs/apiward#readme",
  keywords: ["openapi", "graphql", "api", "lint", "validator", "breaking-changes", "contract", "swagger", "mcp"],
  engines: root.engines ?? { node: ">=24" },
  bin: { apiward: "./cli/src/main.js" },
  exports: {
    ".": "./engine/src/index.js",
    "./openapi": "./format-openapi/src/index.js",
    "./graphql": "./format-graphql/src/index.js",
    "./docs": { types: "./docs/apiward-docs.d.ts", default: "./docs/apiward-docs.js" },
    "./schema/config-v1.json": "./schema/config-v1.json",
    "./package.json": "./package.json",
  },
  files: ["cli", "engine", "format-openapi", "format-graphql", "mock", "docs", "schema", "LICENSE", "README.md"],
};
writeFileSync(join(OUT, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
writeFileSync(join(OUT, "cli", "package.json"), `${JSON.stringify({ name: "apiward-cli-internal", version: cli.version, type: "module", private: true }, null, 2)}\n`);
for (const pkg of Object.values(PACKAGES)) {
  writeFileSync(join(OUT, pkg, "package.json"), `${JSON.stringify({ name: `apiward-${pkg}-internal`, version: cli.version, type: "module", private: true }, null, 2)}\n`);
}
chmodSync(join(OUT, "cli", "src", "main.js"), 0o755);

const files = walk(OUT);
const bytes = files.reduce((n, f) => n + statSync(f).size, 0);
process.stdout.write(`✔ build/apiward: ${files.length} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, ${rewritten} workspace imports rewritten\n✔ docs/apiward-docs.js: ${Math.round(docs.packed / 1024)} kB compressed\n`);

if (process.argv.includes("--pack")) {
  const out = execFileSync("npm", ["pack", "--pack-destination", join(ROOT, "build")], { cwd: OUT, encoding: "utf8" });
  process.stdout.write(`✔ packed build/${out.trim().split("\n").pop()}\n`);
}
