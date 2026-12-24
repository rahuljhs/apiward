import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, fixAll, MemoryHost } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { writeFixed } from "../src/fix.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-fix-")));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
let n = 0;
function project(files: Record<string, string>) {
  const dir = join(temp, String(n++));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return {
    dir,
    run: (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } }),
    read: (name: string) => readFileSync(join(dir, name), "utf8"),
  };
}

const spec = (body: string, version = "3.0.4") => `openapi: ${version}\ninfo: { title: T, version: 1.0.0 }\npaths:\n  /pets:\n    get:\n${body.replace(/^/gm, "      ")}\n`;
const OK = 'responses:\n  "200": { description: OK }';

describe("check --fix", () => {
  it("corrects mistakes, also those a correction reveals, and keeps the rest of the file", () => {
    const p = project({ "api.yaml": spec('sumary: Pets # list\nresponsse: # all\n  "200": { descripton: OK }') });
    const r = p.run("check", "api.yaml", "--fix");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(p.read("api.yaml"), spec('summary: Pets # list\nresponses: # all\n  "200": { description: OK }'));
    assert.match(r.stdout, /^fixed {2}api\.yaml:6 {2}Rename to "summary" {2}\(oas3\.0\/schema-valid\)$/m);
    assert.match(r.stdout, /✔ Fixed 3 problems in 1 file/);
    assert.match(p.run("check", "api.yaml", "--fix").stdout, /Nothing to fix automatically/);
  });

  it("corrects what a named file refers to, also with a config in another folder", () => {
    const p = project({
      "api.yaml": spec('responses:\n  "200": { description: OK, content: { a/b: { schema: { $ref: "schemas/pet.yaml" } } } }'),
      "schemas/pet.yaml": "type: object\ndescripton: A pet\n",
      "conf/strict.yaml": "extends: []\napis:\n  other: { entry: other.yaml }\n",
    });
    const r = p.run("check", "api.yaml", "--fix", "--config", "conf/strict.yaml");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(p.read("schemas/pet.yaml"), "type: object\ndescription: A pet\n");
  });

  it("--dry-run writes nothing and keeps the exit code of the files as they are", () => {
    const text = spec(`sumary: Pets\n${OK}`);
    const p = project({ "api.yaml": text });
    const r = p.run("check", "api.yaml", "--fix", "--dry-run");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /would fix {2}api\.yaml:6[^]*Would fix 1 problem in 1 file; nothing was written[^]*"sumary" is not allowed/);
    assert.equal(p.read("api.yaml"), text);
    assert.equal(p.run("check", "api.yaml", "--dry-run").status, 3);
  });

  it("keeps a JSON report clean", () => {
    const p = project({ "api.yaml": spec(`sumary: Pets\n${OK}`) });
    const r = p.run("check", "api.yaml", "--fix", "--format", "json", "--no-recommended");
    assert.deepEqual(JSON.parse(r.stdout).issues, []);
    assert.match(r.stderr, /fixed {2}api\.yaml:6/);
  });

  it("keeps a byte order mark and Windows line endings", () => {
    const p = project({ "api.yaml": "\uFEFF" + spec(`sumary: Pets\n${OK}`).replaceAll("\n", "\r\n") });
    assert.equal(p.run("check", "api.yaml", "--fix").status, 0);
    assert.equal(p.read("api.yaml"), "\uFEFF" + spec(`summary: Pets\n${OK}`).replaceAll("\n", "\r\n"));
  });

  it("in a project: fixes shared files once, and leaves waived issues and files outside alone", () => {
    const shared = "Pet:\n  type: object\n  descripton: A pet\nCat:\n  descripton: Accepted\n";
    const p = project({
      "in/.apiward.yaml": "apis:\n  a: { entry: a.yaml }\n  b: { entry: b.yaml }\n",
      "in/.apiward/waivers.yaml": '- rule: oas3.0/schema-valid\n  pointer: /Cat/descripton\n  reason: Because\n',
      ...Object.fromEntries(["a", "b"].map((f) => [`in/${f}.yaml`, spec(`responses:\n  "200": { description: OK, content: { a/b: { schema: { properties: { x: { $ref: "shared.yaml#/Pet" }, z: { $ref: "shared.yaml#/Cat" }, y: { $ref: "../out.yaml#/Dog" } } } } } }`)])),
      "in/shared.yaml": shared,
      "out.yaml": "Dog: { descripton: Outside }\n",
    });
    const r = spawnSync(process.execPath, [MAIN, "check", "--fix"], { cwd: join(p.dir, "in"), encoding: "utf8" });
    assert.match(r.stdout, /Fixed 1 problem in 1 file/, r.stdout + r.stderr);
    assert.equal(p.read("in/shared.yaml"), shared.replace("descripton: A pet", "description: A pet"));
    assert.equal(p.read("out.yaml"), "Dog: { descripton: Outside }\n");
    assert.match(r.stderr, /out\.yaml has problems that could be fixed, but it is outside the project/);
  });

  it("doesn't overwrite a file that changed meanwhile", async () => {
    const p = project({ "a.yaml": "a: 1\n" });
    const uri = pathToFileURL(join(p.dir, "a.yaml")).href;
    assert.equal(await writeFixed({ uri, before: "a: 2\n", after: "b: 2\n" }), false);
    assert.equal(p.read("a.yaml"), "a: 1\n");
  });
});

describe("check --fix leaves decisions to people", () => {
  const schema = (s: string, more = "") => spec(`parameters:\n  - { name: q, in: query, schema: ${s} }\n${OK}`) + `components:\n  schemas:\n    UserV1: { type: string }\n    Pet: { type: string }\n${more}`;
  const cases: [name: string, text: string][] = [
    ["a field of another version or place", schema("{ type: string, examples: [a] }")],
    ["a $ref to a similar name", schema('{ $ref: "#/components/schemas/UserV2" }')],
    ["a short word", spec(`parameters: [{ name: q, in: qery, schema: {} }]\n${OK}`)],
    ["a number that quotes would turn into text", spec(OK) + "x-version: 1.10\n"],
    ["missing operationId, security and tags, and http", spec(`tags: [pets]\n${OK}`) + "tags: [{ name: users }]\nservers: [{ url: http://api.acme.io }]\n"],
    ["an undeclared path parameter", spec(OK).replace("/pets", "/pets/{id}")],
  ];
  for (const [name, text] of cases) {
    it(name, async () => {
      const uri = "file:///a.yaml";
      const run = await fixAll(new MemoryHost({ [uri]: text }), (host) => check([{ id: "a", entry: uri }], { host, packs: [openapiPack], recommended: true }), () => true);
      assert.ok(run.result.issues.length > 0);
      assert.deepEqual(run.fixed, []);
    });
  }
  it("but fixes a $ref that only differs in capitals", async () => {
    const uri = "file:///a.yaml";
    const run = await fixAll(new MemoryHost({ [uri]: schema('{ $ref: "#/components/schemas/pet" }') }), (host) => check([{ id: "a", entry: uri }], { host, packs: [openapiPack] }), () => true);
    assert.deepEqual(run.fixed.map((f) => f.title), ['Change to "#/components/schemas/Pet"']);
  });
});
