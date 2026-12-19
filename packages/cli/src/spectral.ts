/** Spectral rulesets on disk. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { convertRuleset, type Conversion, type RulesetFiles } from "@apiward/format-openapi";

export const readFile = (path: string): string | undefined => (statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8") : undefined);

export const rulesetFiles = (read: (path: string) => string | undefined = readFile, name: (path: string) => string = (p) => p): RulesetFiles => ({
  read: (uri) => (uri.startsWith("file:") ? read(fileURLToPath(uri)) : undefined),
  name: (uri) => name(uri.startsWith("file:") ? fileURLToPath(uri) : uri),
});

export const convertFile = (file: string, options: { readonly namespace: string; readonly recommendedRules: readonly string[] }): Conversion =>
  convertRuleset(pathToFileURL(resolve(file)).href, rulesetFiles(), options);

/** The ruleset Spectral would pick up in a folder. */
export function findRuleset(dir: string): string | undefined {
  return [".spectral.yaml", ".spectral.yml", ".spectral.json", ".spectral.js", ".spectral.mjs", ".spectral.ts"].map((f) => resolve(dir, f)).find((f) => existsSync(f));
}

export function displaySource(file: string, dir: string): string {
  const rel = relative(dir, file);
  return rel.startsWith("..") ? basename(file) : rel;
}
