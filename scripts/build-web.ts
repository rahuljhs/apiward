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
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(ROOT, "build", "site");
const JS = join(OUT, "js");
const WEB = join(ROOT, "packages", "web");
const PACKAGES: Record<string, string> = {
  "@apiward/docs": "docs",
  "@apiward/docs/ui": "docs",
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
  let next = text.replace(/(from\s+|import\s*\(\s*)"(@apiward\/[a-z-]+(?:\/[a-z]+)?)"/g, (_w, prefix: string, spec: string) => {
    const dir = PACKAGES[spec];
    if (dir === undefined) throw new Error(`${relative(ROOT, file)}: unknown workspace import ${spec}`);
    return `${prefix}"${rel(file, join(JS, dir, "src", spec.endsWith("/ui") ? "ui.js" : "index.js"))}"`;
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
cpSync(join(WEB, "app.css"), join(OUT, "app.css"));
// Each sample is one JSON bundle { path: text }: one request, and GitHub Pages
// won't serve dotfiles such as .apiward.yaml.
mkdirSync(join(OUT, "samples"), { recursive: true });
const sampleSets: Record<string, string> = { coffee: "coffee-3.1.yaml", trains: "trains-3.0.yaml", petstore: "petstore-3.0.yaml", orders: "orders", versions: "versions", cinema: "cinema-3.2.yaml", swagger: "parcels-2.0.yaml", graphql: "graphql", kong: "kong", agents: "agents", secrets: "secrets", spectral: "spectral", changes: "changes" };
for (const [name, source] of Object.entries(sampleSets)) {
  const p = join(WEB, "samples", source);
  const bundle: Record<string, string> = {};
  if (statSync(p).isDirectory()) for (const f of walk(p).sort()) bundle[relative(p, f).split(sep).join("/")] = readFileSync(f, "utf8");
  else bundle[source] = readFileSync(p, "utf8");
  writeFileSync(join(OUT, "samples", `${name}.json`), `${JSON.stringify(bundle)}\n`);
}

// 3. Everything but the page goes into a folder named after its content. Browsers keep
// files for a while (GitHub Pages: 10 minutes), and one old script among new ones stops
// the engine from loading. This way a page only ever loads the files it was built with.
const hash = createHash("sha256");
for (const f of walk(OUT).sort()) hash.update(`${relative(OUT, f)}\0`).update(readFileSync(f)).update("\0");
const folder = `v-${hash.digest("hex").slice(0, 12)}`;
mkdirSync(join(OUT, folder));
for (const name of ["js", "samples", "app.css"]) renameSync(join(OUT, name), join(OUT, folder, name));
let page = readFileSync(join(WEB, "index.html"), "utf8").replace('content="dev"', `content="${version}"`);
for (const path of ["js/web/src/app.js", "app.css"]) {
  if (!page.includes(`="${path}"`)) throw new Error(`index.html doesn't load ${path}`);
  page = page.replace(`="${path}"`, `="${folder}/${path}"`);
}
writeFileSync(join(OUT, "index.html"), page);
writeFileSync(join(OUT, ".nojekyll"), "");
cpSync(join(ROOT, "LICENSE"), join(OUT, "LICENSE.txt"));

const files = walk(OUT);
const bytes = files.reduce((n, f) => n + statSync(f).size, 0);
process.stdout.write(`✔ built build/site (${files.length} files, ${(bytes / 1024).toFixed(0)} kB, engine ${version})\n`);
