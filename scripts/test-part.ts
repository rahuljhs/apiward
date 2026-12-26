#!/usr/bin/env node
// One part of `npm test`, for CI: node scripts/test-part.ts 1/3
// Takes the files from package.json, so that the parts together are always all of the tests.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const [part] = process.argv.slice(2);
if (part === undefined || !/^[1-9]\d*\/[1-9]\d*$/.test(part)) throw new Error("say which part: node scripts/test-part.ts 1/3");
const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { scripts: { test: string } };
const files = [...scripts.test.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
if (scripts.test !== ["node --test", ...files.map((f) => `"${f}"`)].join(" ")) throw new Error(`can't split "${scripts.test}"`);
process.exitCode = spawnSync(process.execPath, ["--test", `--test-shard=${part}`, ...files], { cwd: root, stdio: "inherit" }).status ?? 1;
