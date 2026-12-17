// Downloads the pinned benchmark specs into bench/specs/ (gitignored) and verifies their sha256.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

interface SpecEntry {
  name: string;
  url: string;
  sha256: string;
}

const benchDir = fileURLToPath(new URL(".", import.meta.url));
const { specs } = JSON.parse(readFileSync(`${benchDir}specs.json`, "utf8")) as { specs: SpecEntry[] };
mkdirSync(`${benchDir}specs`, { recursive: true });

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
let failed = false;

for (const spec of specs) {
  const path = `${benchDir}specs/${spec.name}.json`;
  if (existsSync(path) && sha256(readFileSync(path)) === spec.sha256) {
    console.log(`✔ ${spec.name}: already present`);
    continue;
  }
  const res = await fetch(spec.url);
  if (!res.ok) {
    console.error(`✖ ${spec.name}: HTTP ${res.status} for ${spec.url}`);
    failed = true;
    continue;
  }
  const data = new Uint8Array(await res.arrayBuffer());
  const actual = sha256(data);
  if (actual !== spec.sha256) {
    console.error(`✖ ${spec.name}: sha256 mismatch (expected ${spec.sha256}, got ${actual})`);
    failed = true;
    continue;
  }
  writeFileSync(path, data);
  console.log(`✔ ${spec.name}: downloaded ${(data.length / 1e6).toFixed(1)} MB`);
}
if (failed) process.exitCode = 1;
