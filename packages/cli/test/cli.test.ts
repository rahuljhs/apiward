import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sandboxUnsupported } from "../src/sandbox/index.ts";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spec(withParam: boolean): string {
  return JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Orders", version: "1.0.0" },
    paths: {
      "/orders/{id}": {
        get: {
          operationId: "getOrder",
          ...(withParam && { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }] }),
          responses: { "200": { description: "The order" } },
        },
      },
    },
  });
}

let dir = "";
const run = (...args: string[]) =>
  spawnSync(process.execPath, [main, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

describe("apiward CLI", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "apiward-cli-"));
    writeFileSync(join(dir, "clean.json"), spec(true));
    writeFileSync(join(dir, "bad.json"), spec(false));
  });
  after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it("exits 0 on a clean spec", () => {
    const r = run("check", "clean.json", "--no-recommended");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /No problems in 1 API/);
  });

  it("says what a file is missing without a project, and that a project's rules aren't used", () => {
    const r = run("check", "clean.json");
    assert.deepEqual([r.status, r.stderr], [0, ""]);
    assert.match(r.stdout, /apiward\/operation-description/);
    assert.equal(run("check", "clean.json", "--recommended").stdout, r.stdout, "the old option still works");
    writeFileSync(join(dir, ".apiward.yaml"), "extends: []\napis: { a: { entry: clean.json, generated: true } }\nmock: {}\n");
    assert.match(run("check", "clean.json").stderr, /^apiward: \.apiward\.yaml isn't used when files are named/);
    const project = run("check");
    assert.equal(project.stderr, "apiward: mock in .apiward.yaml does nothing yet\napiward: apis.a.generated in .apiward.yaml does nothing yet\n");
    assert.match(project.stdout, /No problems in 1 API/);
    assert.equal(run("check", "--no-recommended").status, 3);
    rmSync(join(dir, ".apiward.yaml"));
  });

  it("uses a config that is named for the files that are named", () => {
    mkdirSync(join(dir, "conf"), { recursive: true });
    const config = (text: string) => writeFileSync(join(dir, "conf/strict.yaml"), text);
    const rule = (severity: string) => `{ t/title: { message: No, severity: ${severity}, given: "$.info.title", then: { function: pattern, match: "^Z" } } }`;
    config(`extends: []\nrules: ${rule("error")}\napis:\n  other: { entry: ../bad.json }\n`);
    const named = run("check", "clean.json", "--config", "conf/strict.yaml");
    assert.deepEqual([named.status, named.stderr], [1, ""], named.stdout);
    assert.match(named.stdout, /t\/title/);
    assert.ok(!named.stdout.includes("apiward/") && !named.stdout.includes("bad.json"), named.stdout);
    assert.deepEqual(JSON.parse(run("check", "clean.json", "--config", "conf/strict.yaml", "--format", "json").stdout).apis.map((a: { api: string }) => a.api), ["clean.json"]);

    // The same as without the file, if it is an API of the project
    config(`extends: []\nrules: ${rule("error")}\napis:\n  mine: { entry: ../clean.json, rules: { t/title: warn } }\n  other: { entry: ../bad.json }\n`);
    const mine = run("check", "clean.json", "--config", "conf/strict.yaml");
    assert.equal(mine.status, 0, mine.stdout + mine.stderr);
    assert.equal(mine.stdout, run("check", "--api", "mine", "--config", "conf/strict.yaml").stdout);

    assert.equal(run("check", "clean.json", "--config", "nowhere.yaml").status, 3);
    assert.equal(run("check", "clean.json", "--config", "conf/strict.yaml", "--no-recommended").status, 3);

    // Whatever the names are: one like an API, with characters that addresses write in another way, in a folder
    mkdirSync(join(dir, "conf/sub"));
    for (const name of ["[v1] ~a.json", "sub/x.json"]) writeFileSync(join(dir, "conf", name), spec(true));
    config(`extends: []\nrules: ${rule("error")}\napis:\n  clean.json: { entry: ../bad.json }\n  odd: { entry: "[v1] ~a.json", rules: { t/title: off } }\n`);
    const ids = (...files: string[]) => JSON.parse(run("check", ...files, "--config", "conf/strict.yaml", "--format", "json").stdout).apis.map((a: { api: string }) => a.api).sort();
    assert.deepEqual(ids("clean.json", "bad.json", "conf/[v1] ~a.json", "conf/sub/x.json"), ["./clean.json", "clean.json", "conf/sub/x.json", "odd"]);
    assert.equal(run("check", "conf/[v1] ~a.json", "--config", "conf/strict.yaml").status, 0);

    // Places are relative to this folder, and what the file refers to can be fixed
    const sarif = run("check", "clean.json", "--config", "conf/strict.yaml", "--format", "sarif").stdout;
    assert.deepEqual(JSON.parse(sarif).runs[0].results.map((r: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }) => r.locations[0]?.physicalLocation.artifactLocation.uri), ["clean.json"]);
    const alone = JSON.parse(run("check", "clean.json", "--config", "conf/strict.yaml", "--format", "json").stdout).issues;
    writeFileSync(join(dir, "same.yaml"), readFileSync(join(dir, "conf/strict.yaml"), "utf8").replace("../bad.json", "bad.json").replace('"[v1]', '"conf/[v1]'));
    const near = JSON.parse(run("check", "clean.json", "--config", "same.yaml", "--format", "json").stdout).issues;
    assert.deepEqual(alone.map((i: { fingerprint: string }) => i.fingerprint), near.map((i: { fingerprint: string }) => i.fingerprint));
    rmSync(join(dir, "same.yaml"));

    // Files in waivers are relative to the project, and an API that isn't here is no problem
    mkdirSync(join(dir, "conf/.apiward"), { recursive: true });
    const waive = (file: string) => writeFileSync(join(dir, "conf/.apiward/waivers.yaml"), `- { rule: t/title, file: ${file}, pointer: /info/title, reason: Because }\n`);
    config(`extends: []\nrules: ${rule("error")}\napis:\n  far: { entry: //specs/api.yaml }\n`);
    waive("clean.json");
    assert.equal(run("check", "clean.json", "--config", "conf/strict.yaml").status, 1);
    waive("../clean.json");
    assert.equal(run("check", "clean.json", "--config", "conf/strict.yaml").status, 0);
    rmSync(join(dir, "conf/.apiward"), { recursive: true });

    // An API whose address can't be read isn't checked as if it were none of the project's: that would pass without its rules
    writeFileSync(join(dir, "100%.json"), spec(true));
    config('extends: []\napis:\n  odd: { entry: "../100%.json" }\n');
    const odd = run("check", "100%.json", "--config", "conf/strict.yaml");
    assert.deepEqual([odd.status, odd.stdout], [3, run("check", "--api", "odd", "--config", "conf/strict.yaml").stdout]);
    rmSync(join(dir, "100%.json"));

    // One file of several stands for its API
    writeFileSync(join(dir, "conf/a.graphql"), "type Query { b: B }\n");
    writeFileSync(join(dir, "conf/b.graphql"), "type B { id: ID }\n");
    config('extends: []\napis:\n  graph: { files: ["*.graphql"] }\n');
    const graph = run("check", "conf/a.graphql", "--config", "conf/strict.yaml");
    assert.equal(graph.status, 0, graph.stdout + graph.stderr);
    assert.deepEqual(ids("conf/a.graphql", "conf/b.graphql"), ["graph"]);
    rmSync(join(dir, "conf"), { recursive: true });
  });

  it("knows the files of the project behind links", { skip: process.platform === "win32" ? "links need rights" : undefined }, () => {
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real/a.yaml"), "openapi: 3.1.0\ninfo: { title: T, version: 1.0.0, sumary: S }\npaths: {}\n");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    symlinkSync(join(dir, "real/a.yaml"), join(dir, "real/latest.yaml"));
    mkdirSync(join(dir, "real/conf"));
    writeFileSync(join(dir, "real/conf/c.yaml"), "extends: []\napis:\n  a: { entry: ../a.yaml }\n  latest: { entry: ../latest.yaml }\n");
    const ids = (file: string) => JSON.parse(run("check", file, "--config", "real/conf/c.yaml", "--format", "json").stdout).apis.map((a: { api: string }) => a.api);
    assert.deepEqual([ids("real/latest.yaml"), ids("link/a.yaml"), ids("link/latest.yaml")], [["latest"], ["a"], ["latest"]]);

    // Waivers too, whichever side has the link, and with characters that addresses write in another way
    mkdirSync(join(dir, "real/w/.apiward"), { recursive: true });
    writeFileSync(join(dir, "real/w/c.yaml"), 'extends: []\nrules: { t/title: { message: No, severity: error, given: "$.info.title", then: { function: pattern, match: "^Z" } } }\napis: {}\n');
    writeFileSync(join(dir, "real/w/.apiward/waivers.yaml"), '- { rule: t/title, file: "../[v1] o.json", pointer: /info/title, reason: Because }\n');
    for (const name of ["[v1] o.json", "p.json"]) writeFileSync(join(dir, "real", name), spec(true));
    const status = (file: string, folder: string) => run("check", file, "--config", `${folder}/w/c.yaml`).status;
    assert.deepEqual([status("real/[v1] o.json", "real"), status("real/[v1] o.json", "link"), status("link/[v1] o.json", "real"), status("link/p.json", "real")], [0, 0, 0, 1]);
    // In a folder that neither has the config nor this file
    const fixed = spawnSync(process.execPath, [main, "check", "../a.yaml", "--fix", "--config", "c.yaml"], { cwd: join(dir, "real/conf"), encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
    assert.match(readFileSync(join(dir, "real/a.yaml"), "utf8"), /summary: S/);
    for (const name of ["real", "link"]) rmSync(join(dir, name), { recursive: true });
  });

  it("tells you about a pattern in a rule that can't work", () => {
    const rules = (pattern: string) => writeFileSync(join(dir, ".apiward.yaml"), `extends: []\napis: { a: { entry: clean.json } }\nrules:\n  t/a:\n    message: M\n    given: "$..properties[?search(key(@), '${pattern}')]"\n    then: { function: truthy }\n`);
    rules("^am");
    const warned = run("check");
    assert.equal(warned.status, 0, warned.stderr);
    assert.match(warned.stderr, /^apiward: t\/a: .*"\^" in the pattern '\^am' is an ordinary character here/);
    rules("\\\\\\\\w+");
    const refused = run("check");
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /\.apiward\.yaml:6.*t\/a: .*can never match/);
    rmSync(join(dir, ".apiward.yaml"));
  });

  it("does so for a rule in JavaScript", { skip: sandboxUnsupported() }, () => {
    writeFileSync(join(dir, ".apiward.yaml"), "extends: []\napis: { a: { entry: clean.json } }\nrules:\n  t/a: { module: ./a.js }\n");
    writeFileSync(join(dir, "a.js"), `export default { id: "t/a", given: "$..properties[?search(key(@), '^am')]", check() {} };`);
    const r = run("check");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /^apiward: t\/a: .*ordinary character/);
    assert.equal(r.stderr.trim().split("\n").length, 1, "once");
    rmSync(join(dir, ".apiward.yaml"));
  });

  it("exits 1 and names the rule for an undeclared path parameter", () => {
    const r = run("check", "bad.json");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /path-params-declared/);
    assert.match(r.stdout, /bad\.json:\d+:\d+/);
  });

  it("exits 3 for a missing file", () => {
    const r = run("check", "missing.json");
    assert.equal(r.status, 3);
    assert.match(r.stdout, /file not found/);
  });

  it("upgrades a file in place, to another file, or not at all", () => {
    const old = 'openapi: 3.0.0 # v\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents:\n  schemas:\n    A: { nullable: true, type: string }\n';
    const now = old.replace("3.0.0", "3.1.0").replace("nullable: true, type: string", 'type: [string, "null"]');
    const read = (name: string) => readFileSync(join(dir, name), "utf8");
    writeFileSync(join(dir, "old.yaml"), old);
    const dry = run("upgrade", "old.yaml", "--dry-run");
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /^Would upgrade old\.yaml from 3\.0\.0 to 3\.1\.0\n\n {2}Compared with before: nothing changes for clients\.\n/);
    assert.equal(read("old.yaml"), old);
    assert.equal(run("upgrade", "old.yaml", "--output", "new.yaml").status, 0);
    assert.deepEqual([read("old.yaml"), read("new.yaml")], [old, now]);
    assert.equal(run("upgrade", "old.yaml", "--to", "3.2").status, 0);
    assert.equal(read("old.yaml"), now.replace("3.1.0", "3.2.0"));
    const again = run("upgrade", "old.yaml");
    assert.deepEqual([again.status, again.stdout], [0, "old.yaml is OpenAPI 3.2.0 already\n\n"]);
    assert.equal(run("upgrade", "old.yaml", "--to", "3.1").status, 3);
    assert.equal(run("upgrade", "old.yaml", "--to", "4").status, 3);
    assert.equal(run("upgrade", "missing.yaml").status, 3);
  });

  it("upgrades the APIs of a project, and says where rule IDs change", () => {
    const project = mkdtempSync(join(dir, "project-"));
    const api = 'openapi: 3.0.0\ninfo: { title: T, version: "1" }\npaths: {}\ncomponents:\n  schemas:\n    A: { $ref: "shared.yaml#/S" }\n';
    writeFileSync(join(project, ".apiward.yaml"), "apis:\n  a: { entry: a.yaml }\n  b: { entry: b.yaml }\n  g: { files: [g.graphql] }\nrules:\n  oas3.0/examples-valid: warn\n");
    for (const f of ["a.yaml", "b.yaml"]) writeFileSync(join(project, f), api);
    writeFileSync(join(project, "shared.yaml"), "S: { type: string, nullable: true }\n");
    writeFileSync(join(project, "g.graphql"), "type Query { a: Int }\n");
    const r = spawnSync(process.execPath, [main, "upgrade"], { cwd: project, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Upgraded a from 3\.0\.0 to 3\.1\.0 in 2 files[^]*Upgraded b from 3\.0\.0 to 3\.1\.0\n[^]*check the ones in \.apiward\.yaml/);
    assert.equal(readFileSync(join(project, "shared.yaml"), "utf8"), 'S: { type: [string, "null"] }\n');
  });

  it("says which accepted problems moved with an upgrade from Swagger 2.0, and only then", () => {
    const upgraded = (text: string) => {
      const project = mkdtempSync(join(dir, "project-"));
      writeFileSync(join(project, ".apiward.yaml"), "extends: []\napis: { a: { entry: a.yaml } }\n");
      writeFileSync(join(project, "a.yaml"), text);
      const go = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { cwd: project, encoding: "utf8" }).stdout;
      go("baseline");
      return go("upgrade");
    };
    const info = 'info: { title: T, version: "1" }\npaths: {}\n';
    assert.match(upgraded(`swagger: "2.0"\n${info}definitions: { X: { type: strin } }\n`), /are below \/components now, so check \.apiward\/baselines\/a\.json/);
    assert.doesNotMatch(upgraded(`openapi: 3.0.0\n${info}components: { schemas: { X: { type: strin } } }\n`), /baseline|Rule IDs/);
  });

  it("writes SARIF 2.1.0", () => {
    const r = run("check", "bad.json", "--format", "sarif");
    const log = JSON.parse(r.stdout);
    assert.equal(log.version, "2.1.0");
    assert.equal(log.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, "bad.json");
  });

  it("writes JUnit XML", () => {
    const r = run("check", "bad.json", "clean.json", "--format", "junit");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /<failure type="oas3/);
    assert.match(r.stdout, / file="bad\.json" line="\d+"/);
    assert.match(r.stdout, /<testsuite name="clean\.json"/);
  });

  it("writes JSON to a file with --output", () => {
    const r = run("check", "clean.json", "--format", "json", "--output", "out.json");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  });

  it("explains a rule", () => {
    const r = run("explain", "oas3.1/path-params-declared");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Why it matters/);
  });

  it("prints help and rejects bad usage", () => {
    assert.equal(run("--help").status, 0);
    assert.equal(run("check").status, 3);
    assert.equal(run("check", "clean.json", "--format", "xml").status, 3);
    assert.equal(run("frobnicate").status, 3);
  });

  it("has help for each command, with what belongs to it", () => {
    const all = run("--help").stdout;
    const commands = [...all.matchAll(/^ {2}([a-z]+(?: [a-z]+)?) {2}/gm)].map((m) => m[1] as string);
    // Those that the command line knows
    const source = readFileSync(main, "utf8");
    const known = [...source.matchAll(/^ {4}case "([a-z]+)":/gm)].map((m) => m[1] as string);
    assert.deepEqual([...new Set(commands.map((c) => c.split(" ")[0]))].sort(), known.sort());
    const texts = commands.map((c) => run(...c.split(" "), "--help"));
    for (const [i, r] of texts.entries()) {
      assert.deepEqual([r.status, r.stderr], [0, ""]);
      assert.match(r.stdout, new RegExp(`^apiward ${commands[i]}: .+\\n[^]*\\nUsage:\\n[^]*\\nExamples?:\\n {2}[^]*\\nExit codes: .+\\nGuide: https:`));
      const [, guide = ""] = /docs\/(\S+)\n$/.exec(r.stdout) ?? [];
      assert.ok(existsSync(fileURLToPath(new URL(`../../../docs/${guide}`, import.meta.url))), guide);
    }
    // No option without a place where one can read about it. --recommended is only there for old scripts
    const options = /\n {6}options: \{\n([^]*?)\n {6}\},/.exec(source)?.[1] ?? "";
    const missing = [...options.matchAll(/^ {8}"?([a-z-]+)"?: \{/gm)].map((m) => m[1] as string).filter((o) => !["recommended", "color", "help", "version"].includes(o) && !texts.some((t) => t.stdout.includes(`--${o}`)));
    assert.deepEqual(missing, []);
    assert.doesNotMatch(run("init", "--help").stdout, /--port/);
    assert.equal(run("help", "mock").stdout, run("mock", "--help").stdout);
    assert.equal(run("rules", "--help").stdout, run("rules", "test", "--help").stdout);
    const typo = run("moc", "--help");
    assert.deepEqual([typo.status, typo.stderr], [3, 'apiward: unknown command: moc; did you mean mock?\nRun "apiward --help" for usage.\n']);
    assert.match(run("mock", "--port", "x").stderr, /Run "apiward mock --help" for usage/);
  });
});
