#!/usr/bin/env node
/**
 * What decK and Kong really do with the descriptions in test/fixtures/kong/specs.json, which the
 * rules of apiward:kong are tested against. Needs Docker; no network between the containers.
 *
 *   node scripts/kong-cases.ts           # compare with what is recorded (CI)
 *   node scripts/kong-cases.ts --write   # record it, such as for a newer Kong
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DECK = "kong/deck:v1.71.0";
const KONG = "kong:3.9.1";
const FIXTURES = fileURLToPath(new URL("../packages/format-openapi/test/fixtures/kong/", import.meta.url));
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 26 });

const specs = JSON.parse(readFileSync(join(FIXTURES, "specs.json"), "utf8")) as Record<string, unknown>;
const work = mkdtempSync(join(tmpdir(), "apiward-kong-"));
try {
  // decK's image has no shell, so its program runs in Kong's
  const deck = docker("create", DECK).trim();
  docker("cp", `${deck}:/usr/local/bin/deck`, join(work, "deck"));
  docker("rm", deck);
  mkdirSync(join(work, "cases"));
  for (const [name, spec] of Object.entries(specs)) writeFileSync(join(work, "cases", `${name}.json`), JSON.stringify(spec));
  writeFileSync(
    join(work, "run.sh"),
    `one() {
  /work/deck file openapi2kong --analytics=false -s $1.json -o $1.yaml > $1.deck 2>&1 || return 0
  KONG_PREFIX=/tmp/$1 KONG_DATABASE=off kong config parse $1.yaml > $1.kong 2>&1 && touch $1.ok
}
export -f one
cd /work/cases && ls *.json | sed 's/.json$//' | xargs -P 4 -I{} bash -c 'one {}; true'
chmod -R a+rwX /work
`,
  );
  chmodSync(work, 0o755);
  docker("run", "--rm", "--network", "none", "--user", "0", "-v", `${work}:/work`, KONG, "bash", "/work/run.sh");

  const recorded: Record<string, string> = {};
  for (const name of Object.keys(specs)) {
    const file = (kind: string) => join(work, "cases", `${name}.${kind}`);
    recorded[name] = existsSync(file("ok")) ? "ok" : existsSync(file("kong")) ? "kong refuses it" : existsSync(file("deck")) ? "deck refuses it" : "not run";
  }
  const path = join(FIXTURES, "recorded.json");
  if (process.argv.includes("--write")) {
    writeFileSync(path, `${JSON.stringify(recorded, null, 2)}\n`);
    process.stdout.write(`✔ recorded ${Object.keys(recorded).length} cases\n`);
  } else {
    const before = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    const different = Object.keys(specs).filter((name) => before[name] !== recorded[name]);
    for (const name of different) process.stdout.write(`✖ ${name}: recorded "${before[name]}", now "${recorded[name]}"\n`);
    if (different.length > 0) process.exitCode = 1;
    else process.stdout.write(`✔ decK and Kong do what is recorded for all ${Object.keys(recorded).length} cases\n`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
