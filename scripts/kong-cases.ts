#!/usr/bin/env node
/**
 * What decK and Kong really do with the descriptions in test/fixtures/kong/specs.json, which the
 * rules of apiward:kong are tested against, with the names that decK gives, and what they do with the
 * plugin files in plugin-files.json. Needs Docker; no network between the containers.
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
/** Each has the plugins (`yaml` where the notation matters), and optionally what differs in the description. `deckOnly`: Kong itself doesn't read it, decK does. */
const files = JSON.parse(readFileSync(join(FIXTURES, "plugin-files.json"), "utf8")) as { api: object; cases: Record<string, { api?: object; file?: unknown; yaml?: string; deckOnly?: boolean }> };
const work = mkdtempSync(join(tmpdir(), "apiward-kong-"));
try {
  // decK's image has no shell, so its program runs in Kong's
  const deck = docker("create", DECK).trim();
  docker("cp", `${deck}:/usr/local/bin/deck`, join(work, "deck"));
  docker("rm", deck);
  mkdirSync(join(work, "cases"));
  for (const [name, spec] of Object.entries(specs)) writeFileSync(join(work, "cases", `${name}.json`), JSON.stringify(spec));
  mkdirSync(join(work, "files"));
  for (const [name, c] of Object.entries(files.cases)) {
    writeFileSync(join(work, "files", `${name}.json`), JSON.stringify({ ...files.api, ...c.api }));
    writeFileSync(join(work, "files", `${name}.plugins`), c.yaml ?? JSON.stringify(c.file));
    if (c.deckOnly) writeFileSync(join(work, "files", `${name}.deckonly`), "");
  }
  writeFileSync(
    join(work, "run.sh"),
    `one() {
  /work/deck file openapi2kong --analytics=false -s $1.json -o $1.yaml > $1.deck 2>&1 || return 0
  /work/deck file openapi2kong --analytics=false --format json -s $1.json -o $1.names > /dev/null 2>&1
  KONG_PREFIX=/tmp/$1 KONG_DATABASE=off kong config parse $1.yaml > $1.kong 2>&1 && touch $1.ok
}
withFile() {
  export DECK_SERVICE=orders-api DECK_ON=true
  cp $1.plugins $1-plugins.yaml
  { /work/deck file openapi2kong --analytics=false -s $1.json -o $1.kong.yaml && /work/deck file merge --analytics=false $1.kong.yaml $1-plugins.yaml -o $1.yaml && /work/deck file validate --analytics=false $1.yaml; } > $1.deck 2>&1 || return 0
  if [ -e $1.deckonly ]; then touch $1.ok; return; fi
  KONG_PREFIX=/tmp/f-$1 KONG_DATABASE=off kong config parse $1.yaml > $1.kong 2>&1 && touch $1.ok
}
export -f one withFile
cd /work/cases && ls *.json | sed 's/.json$//' | xargs -P 4 -I{} bash -c 'one {}; true'
cd /work/files && ls *.plugins | sed 's/.plugins$//' | xargs -P 4 -I{} bash -c 'withFile {}; true'
chmod -R a+rwX /work
`,
  );
  chmodSync(work, 0o755);
  docker("run", "--rm", "--network", "none", "--user", "0", "-v", `${work}:/work`, KONG, "bash", "/work/run.sh");

  const outcome = (folder: string, names: readonly string[]) =>
    Object.fromEntries(
      names.map((name) => {
        const file = (kind: string) => join(work, folder, `${name}.${kind}`);
        return [name, existsSync(file("ok")) ? "ok" : existsSync(file("kong")) ? "kong refuses it" : existsSync(file("deck")) ? "deck refuses it" : "not run"];
      }),
    );
  const results: Record<string, Record<string, unknown>> = {
    recorded: outcome("cases", Object.keys(specs)),
    "plugin-files-recorded": outcome("files", Object.keys(files.cases)),
    names: Object.fromEntries(Object.keys(specs).filter((name) => existsSync(join(work, "cases", `${name}.names`))).map((name) => [name, namesIn(readFileSync(join(work, "cases", `${name}.names`), "utf8"), name === "characters" ? Infinity : 20)])),
  };
  for (const [name, now] of Object.entries(results)) {
    const path = join(FIXTURES, `${name}.json`);
    if (process.argv.includes("--write")) {
      writeFileSync(path, `${JSON.stringify(now, null, 2)}\n`);
      process.stdout.write(`✔ recorded ${Object.keys(now).length} cases in ${name}.json\n`);
      continue;
    }
    const before = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const different = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((c) => JSON.stringify(before[c]) !== JSON.stringify(now[c]));
    for (const c of different) process.stdout.write(`✖ ${name}, ${c}: recorded ${JSON.stringify(before[c])}, now ${JSON.stringify(now[c])}\n`);
    if (different.length > 0) process.exitCode = 1;
    else process.stdout.write(`✔ decK and Kong do what is recorded for all ${Object.keys(now).length} cases in ${name}.json\n`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

/** The names of the services, each with its routes: not all, if there are very many, unless each shows a character. */
function namesIn(kong: string, max: number): Record<string, string[]> {
  // Without a title, decK makes a new name up each time
  const { services = [] } = JSON.parse(kong.replace(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?=["_])/g, "<any>")) as { services?: { name: string; routes?: { name: string }[] }[] };
  return Object.fromEntries(services.map((s) => [s.name, (s.routes ?? []).map((r) => r.name).sort().slice(0, max)]));
}
