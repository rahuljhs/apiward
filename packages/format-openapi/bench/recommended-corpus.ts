// Downloads the pinned real-world corpus (recommended-corpus.json) into bench/corpus/ (gitignored),
// verifies sha256, then runs the apiward:recommended rules on it plus bench/specs/{github,stripe}.json.
// Usage: node packages/format-openapi/bench/recommended-corpus.ts [--fetch-only] [--show <rule>]
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

interface Entry {
  name: string;
  url: string;
  sha256: string;
}

const dir = fileURLToPath(new URL(".", import.meta.url));
const { specs } = JSON.parse(readFileSync(`${dir}recommended-corpus.json`, "utf8")) as { specs: Entry[] };
mkdirSync(`${dir}corpus`, { recursive: true });
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

let failed = false;
const files: string[] = [];
for (const spec of specs) {
  const path = `${dir}corpus/${spec.name}.yaml`;
  if (!(existsSync(path) && sha256(readFileSync(path)) === spec.sha256)) {
    const res = await fetch(spec.url);
    if (!res.ok) {
      console.error(`✖ ${spec.name}: HTTP ${res.status}`);
      failed = true;
      continue;
    }
    const data = new Uint8Array(await res.arrayBuffer());
    if (sha256(data) !== spec.sha256) {
      console.error(`✖ ${spec.name}: sha256 mismatch`);
      failed = true;
      continue;
    }
    writeFileSync(path, data);
  }
  files.push(path);
}
for (const big of ["github", "stripe"]) {
  const path = fileURLToPath(new URL(`../../../bench/specs/${big}.json`, import.meta.url));
  if (existsSync(path)) files.push(path);
}
if (failed) process.exitCode = 1;
if (!process.argv.includes("--fetch-only")) {
  const extra = process.argv.slice(2).filter((a) => a !== "--fetch-only");
  spawnSync(process.execPath, [`${dir}run-recommended.ts`, ...files, ...extra], { stdio: "inherit" });
}
