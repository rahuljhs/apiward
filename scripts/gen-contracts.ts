#!/usr/bin/env node
/**
 * Write the OpenAPI descriptions of Apiward's own services to contracts/, so that a pull request
 * shows what it changes in them, and CI can look for breaking changes.
 *
 *   node scripts/gen-contracts.ts           # write
 *   node scripts/gen-contracts.ts --check   # exit 1 if a file is out of date (CI)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describeUploads } from "../packages/cli/src/mock/description.ts";
import { describeService } from "../packages/cli/src/serve/description.ts";

// Not the real version, or every release would change the files
const CONTRACTS = { "checks.json": describeService("current", true), "mocks.json": describeUploads("current", true) };

let outdated = false;
for (const [name, doc] of Object.entries(CONTRACTS)) {
  const file = fileURLToPath(new URL(`../contracts/${name}`, import.meta.url));
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (!process.argv.includes("--check")) {
    writeFileSync(file, text);
    process.stdout.write(`✔ wrote contracts/${name}\n`);
    continue;
  }
  let current = "";
  try {
    current = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  } catch {
    // missing
  }
  if (current === text) process.stdout.write(`✔ contracts/${name} is up to date\n`);
  else {
    process.stderr.write(`contracts/${name} is out of date: run npm run contracts\n`);
    outdated = true;
  }
}
if (outdated) process.exitCode = 1;
