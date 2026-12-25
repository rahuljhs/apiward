import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-watch-")));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill();
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
let n = 0;

function watching(files: Record<string, string>, ...args: string[]) {
  const dir = join(temp, String(n++));
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  const proc = spawn(process.execPath, [MAIN, "check", "--watch", ...args], { cwd: dir, env: { ...process.env, NO_COLOR: "1" } });
  running.push(proc);
  let out = "";
  let wake = () => {};
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => ((out += d), wake()));
  proc.on("exit", () => wake());
  /** What it printed for the next run. */
  const next = async (): Promise<string> => {
    const limit = Date.now() + 20_000;
    for (;;) {
      const end = /Ctrl-C to stop\n/.exec(out);
      if (end) {
        const run = out.slice(0, end.index);
        out = out.slice(end.index + end[0].length);
        return run;
      }
      if (proc.exitCode !== null || Date.now() > limit) throw new Error(`no result (exit code ${proc.exitCode}): ${out}`);
      await new Promise<void>((r) => { const t = setTimeout(r, 300); wake = () => (clearTimeout(t), r()); });
    }
  };
  return { dir, proc, write, next, output: () => out };
}

const SPEC = `openapi: 3.1.0
info: { title: T, version: 1.0.0 }
paths:
  /pets: { get: { responses: { "200": { description: OK, content: { a/b: { schema: { $ref: "shared.yaml#/Pet" } } } } } } }
`;
const CONFIG = "extends: []\napis:\n  shop: { entry: api.yaml }\n";

describe("check --watch", () => {
  it("checks again when a file an API uses changes, however it is saved", async () => {
    const w = watching({ ".apiward.yaml": CONFIG, "api.yaml": SPEC, "shared.yaml": "Pet: { type: string }\n", "other.yaml": "a: 1\n" });
    assert.match(await w.next(), /No problems in 1 API[^]*\] Watching 3 files\. $/);
    w.write("other.yaml", "a: 2\n"); // not used
    w.write("shared.yaml", "Pet: { type: strng }\n");
    assert.match(await w.next(), /shared\.yaml:1:14 {2}error[^]*\] shared\.yaml changed: 1 new\. Watching 3 files\. $/);
    // Many editors write a new file and move it into place
    w.write("new.tmp", "Pet: { type: string }\n");
    renameSync(join(w.dir, "new.tmp"), join(w.dir, "shared.yaml"));
    assert.match(await w.next(), /shared\.yaml changed: 1 fixed/);
    unlinkSync(join(w.dir, "shared.yaml"));
    assert.match(await w.next(), /file "shared\.yaml" not found[^]*changed: 1 new/);
    w.write("shared.yaml", "Pet: { type: string }\n");
    assert.match(await w.next(), /1 fixed/);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(w.output(), "", "nothing more without a change");
  });

  it("survives mistakes in the configuration, and follows what it names", async () => {
    const w = watching({ ".apiward.yaml": CONFIG.replace("entry", "entri"), "api.yaml": SPEC, "shared.yaml": "Pet: {}\n" });
    assert.match(await w.next(), /\.apiward\.yaml:3:\d+: [^]*entri/);
    w.write(".apiward.yaml", CONFIG);
    assert.match(await w.next(), /No problems/);
    w.write(".apiward.yaml", CONFIG.replace("[]", "[./pack]"));
    assert.match(await w.next(), /apiward: /);
    w.write("pack/apiward-pack.yaml", "name: p\nversion: 1.0.0\nrules:\n  p/summary: { given: $.paths.*.get, then: { field: summary, function: truthy }, message: Needs a summary, why: W }\n");
    const run = await w.next();
    assert.match(run, /apiward-pack\.yaml changed/);
  });

  it("notices new files that a pattern matches, also in new folders", async () => {
    const w = watching({ ".apiward.yaml": 'extends: []\napis:\n  g: { files: ["schema/**/*.graphql"] }\n', "schema/a.graphql": "type Query { a: Int }\n" });
    assert.match(await w.next(), /No problems/);
    mkdirSync(join(w.dir, "schema/sub"));
    await w.next();
    w.write("schema/sub/b.graphql", "type B { x: Missing }\n");
    assert.match(await w.next(), /Missing[^]*1 new/);
  });

  it("notices new files in a folder that is skipped unless a pattern names it", async () => {
    const w = watching({ ".apiward.yaml": 'extends: []\napis:\n  a: { files: ["packages/**/*.gql"] }\n  g: { files: ["packages/*/build/*.graphql"] }\n', "packages/shop/a.gql": "type Query { a: Int }\n", "packages/shop/build/a.graphql": "type Query { a: Int }\n" });
    assert.match(await w.next(), /No problems/);
    w.write("packages/shop/build/b.graphql", "type B { x: Missing }\n");
    assert.match(await w.next(), /Missing[^]*1 new/);
  });

  it("follows a config that is named for a file in a folder", async () => {
    const w = watching({ "conf/rules.yaml": "extends: []\napis:\n  other: { entry: other.yaml }\n", "specs/api.yaml": SPEC.replace("shared", "../shared"), "shared.yaml": "Pet: {}\n" }, "specs/api.yaml", "--config", "conf/rules.yaml");
    assert.match(await w.next(), /No problems in 1 API/);
    w.write("conf/rules.yaml", 'extends: []\nrules: { t/title: { message: Wrong title, given: "$.info.title", then: { function: pattern, match: "^Z" } } }\napis:\n  other: { entry: other.yaml }\n');
    assert.match(await w.next(), /Wrong title[^]*rules\.yaml changed: 1 new/);
  });

  it("works on a single file, and refuses options that write", async () => {
    const w = watching({ "api.yaml": SPEC, "shared.yaml": "Pet: {}\n" }, "api.yaml", "--no-recommended");
    assert.match(await w.next(), /No problems/);
    const bad = watching({ "api.yaml": SPEC }, "api.yaml", "--fix");
    await new Promise((r) => bad.proc.on("exit", r));
    assert.equal(bad.proc.exitCode, 3);
    assert.match(bad.output(), /--watch only shows results/);
  });
});
