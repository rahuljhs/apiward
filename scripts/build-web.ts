#!/usr/bin/env node
/**
 * Build the static web playground into build/site/ (GitHub Pages).
 *
 * No bundler: tsc emits ES modules the browser loads directly. `@apiward/*`
 * imports become relative paths and JSON imports become small JS modules, so
 * the site works in every current browser and in module workers.
 *
 *   node scripts/build-web.ts
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "build", "site");
const JS = join(OUT, "js");
const WEB = join(ROOT, "packages", "web");
const PACKAGES: Record<string, string> = {
  "@apiward/engine": "engine",
  "@apiward/format-openapi": "format-openapi",
  "@apiward/format-graphql": "format-graphql",
};
const version = (JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as { version: string }).version;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const rel = (from: string, to: string) => {
  const r = relative(dirname(from), to).split(sep).join("/");
  return r.startsWith(".") ? r : `./${r}`;
};

rmSync(OUT, { recursive: true, force: true });
execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.web.build.json")], { stdio: "inherit" });

// 1. Imports: workspace packages → relative paths; JSON → JS modules.
const jsonModules = new Set<string>();
for (const file of walk(JS).filter((f) => f.endsWith(".js"))) {
  const text = readFileSync(file, "utf8");
  let next = text.replace(/(from\s+|import\s*\(\s*)"(@apiward\/[a-z-]+)"/g, (_w, prefix: string, spec: string) => {
    const dir = PACKAGES[spec];
    if (dir === undefined) throw new Error(`${relative(ROOT, file)}: unknown workspace import ${spec}`);
    return `${prefix}"${rel(file, join(JS, dir, "src", "index.js"))}"`;
  });
  next = next.replace(/from\s+"(\.[^"]+\.json)"\s+with\s*\{\s*type:\s*"json"\s*\}/g, (_w, spec: string) => {
    jsonModules.add(join(dirname(file), spec));
    return `from "${spec}.js"`;
  });
  if (/["']@apiward\//.test(next)) throw new Error(`${relative(ROOT, file)}: an @apiward import was not rewritten`);
  if (/with\s*\{\s*type:\s*"json"/.test(next)) throw new Error(`${relative(ROOT, file)}: a JSON import was not rewritten`);
  if (next !== text) writeFileSync(file, next);
}
for (const json of jsonModules) {
  writeFileSync(`${json}.js`, `export default ${JSON.stringify(JSON.parse(readFileSync(json, "utf8")))};\n`);
  rmSync(json);
}

// 2. Page, styles, samples.
writeFileSync(join(OUT, "index.html"), readFileSync(join(WEB, "index.html"), "utf8").replace('content="dev"', `content="${version}"`));
cpSync(join(WEB, "app.css"), join(OUT, "app.css"));
cpSync(join(WEB, "samples"), join(OUT, "samples"), { recursive: true });
const samples: Record<string, string[]> = {};
for (const entry of readdirSync(join(WEB, "samples"))) {
  const p = join(WEB, "samples", entry);
  if (statSync(p).isDirectory()) samples[entry] = walk(p).map((f) => relative(p, f).split(sep).join("/")).sort();
}
// Single-file samples live in a folder of their own on the site, like the others.
samples["petstore"] = ["petstore-3.0.yaml"];
mkdirSync(join(OUT, "samples", "petstore"), { recursive: true });
cpSync(join(WEB, "samples", "petstore-3.0.yaml"), join(OUT, "samples", "petstore", "petstore-3.0.yaml"));
rmSync(join(OUT, "samples", "petstore-3.0.yaml"));
writeFileSync(join(OUT, "samples", "index.json"), `${JSON.stringify(samples, null, 2)}\n`);
writeFileSync(join(OUT, ".nojekyll"), "");
cpSync(join(ROOT, "LICENSE"), join(OUT, "LICENSE.txt"));

const files = walk(OUT);
const bytes = files.reduce((n, f) => n + statSync(f).size, 0);
process.stdout.write(`✔ built build/site (${files.length} files, ${(bytes / 1024).toFixed(0)} kB, engine ${version})\n`);
