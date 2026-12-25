#!/usr/bin/env node
/**
 * Build the embeddable documentation: one ES module that a page or a bundler
 * loads, with its types. No bundler (ADR 0002): tsc writes CommonJS, and each
 * file becomes a function in one file, with a few lines that connect them.
 *
 *   node scripts/build-docs.ts [folder]      # default: build/docs
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRIES: Record<string, string> = {
  "@apiward/engine": "engine/src/reading.js",
  "@apiward/format-openapi/reading": "format-openapi/src/reading.js",
};

const UNSAFE: Readonly<Record<string, string>> = { "<": "\\u003c", ">": "\\u003e", "\u2028": "\\u2028", "\u2029": "\\u2029" };
/** Data as JavaScript. Some pages put scripts into their HTML, where `</script>` in a text would end it. */
export const literal = (value: unknown): string => JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => UNSAFE[c] ?? c);

export function buildDocs(out: string): { readonly files: number; readonly bytes: number; readonly packed: number } {
  mkdirSync(join(ROOT, "build"), { recursive: true });
  const made = mkdtempSync(join(ROOT, "build", "docs-js-"));
  try {
    // Types are checked by `npm run typecheck`
    execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.docs.build.json"), "--outDir", made], { stdio: "inherit" });
    const names = new Map<string, number>();
    const modules: string[] = [];
    const add = (file: string): number => {
      const known = names.get(file);
      if (known !== undefined) return known;
      const id = names.size;
      names.set(file, id);
      const name = relative(made, file).split(sep).join("/");
      if (!existsSync(file)) throw new Error(`${name} is missing`);
      const text = readFileSync(file, "utf8");
      if (file.endsWith(".json")) modules[id] = `(module) => { module.exports = ${literal(JSON.parse(text))}; }`;
      else {
        if (/\bimport\s*\(|\bimport\.meta\b/.test(text)) throw new Error(`${name}: this can't be put into one file`);
        const body = text.replace(/\brequire\("([^"]+)"\)/g, (_, spec: string) => {
          const target = spec.startsWith(".") ? resolve(dirname(file), spec) : ENTRIES[spec] === undefined ? undefined : join(made, ENTRIES[spec]);
          if (target === undefined) throw new Error(`${name}: unknown import ${spec}`);
          return `require(${add(target)})`;
        });
        modules[id] = `(module, exports, require) => { // ${name}\n${body}}`;
      }
      return id;
    };
    const entry = add(join(made, "docs/src/embed.js"));
    const { version } = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as { version: string };
    const loader = `const modules = [
${modules.join(",\n")}
];
const loaded = [];
function require(id) {
  const known = loaded[id];
  if (known !== undefined) return known.exports;
  const module = (loaded[id] = { exports: {} });
  modules[id](module, module.exports, require);
  return module.exports;
}
`;
    // The typecheck sees the whole engine, so a name that isn't in this part of it would only be missing in the browser
    const engine = names.get(join(made, ENTRIES["@apiward/engine"] as string)) as number;
    const has = new Set(runInNewContext(`${loader}Object.keys(require(${engine}))`, { URL }) as string[]);
    const lost = new Set(modules.flatMap((m) => [...m.matchAll(/\bengine_1\.(\w+)/g)].map((found) => found[1] as string)).filter((name) => !has.has(name)));
    if (lost.size > 0) throw new Error(`packages/engine/src/reading.ts doesn't export ${[...lost].join(", ")}`);
    const text = `/*! Apiward ${version} | Apache-2.0 | https://github.com/rahuljhs/apiward */
${loader}export const { ApiwardDocs, renderDocs } = require(${entry});
`;
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "apiward-docs.js"), text);
    const types = readFileSync(join(ROOT, "packages/docs/src/public.ts"), "utf8");
    writeFileSync(join(out, "apiward-docs.d.ts"), `${types}
export declare const ApiwardDocs: { new (): ApiwardDocsElement; prototype: ApiwardDocsElement };

/** Puts the documentation into an element of the page. */
export declare function renderDocs(target: Element, options: DocsOptions): ApiwardDocsElement;

declare global {
  interface HTMLElementTagNameMap {
    "apiward-docs": ApiwardDocsElement;
  }
}
`);
    return { files: names.size, bytes: Buffer.byteLength(text), packed: gzipSync(text).length };
  } finally {
    rmSync(made, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { files, bytes, packed } = buildDocs(resolve(process.argv[2] ?? join(ROOT, "build", "docs")));
  process.stdout.write(`✔ apiward-docs.js: ${files} files in one, ${Math.round(bytes / 1024)} kB, ${Math.round(packed / 1024)} kB compressed\n`);
}
