import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-mock-test-")));
const running: ChildProcess[] = [];
after(() => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let n = 0;
function project(files: Record<string, string>) {
  const dir = join(temp, String(n++));
  mkdirSync(dir);
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  for (const [name, text] of Object.entries(files)) write(name, text);
  return { dir, write };
}
async function start(files: Record<string, string>, args: string[] = []) {
  const { dir, write } = project(files);
  const proc = spawn(process.execPath, [MAIN, "mock", "--port", "0", ...args], { cwd: dir });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  const until = async (pattern: RegExp) => {
    for (let i = 0; i < 1000; i++) {
      const m = pattern.exec(out);
      if (m) return m;
      if (proc.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${pattern} did not come (exit code ${proc.exitCode}): ${out}`);
  };
  const url = (await until(/mocks on (http:\S+)[^]*operation/))[1] as string;
  return { proc, write, until, get: async (path: string, init?: RequestInit) => fetch(url + path, init), output: () => out };
}
/** What it says when it can't start. */
const refused = (files: Record<string, string>, args: string[] = []) => {
  const r = spawnSync(process.execPath, [MAIN, "mock", "--port", "0", ...args], { cwd: project(files).dir, encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  return r.stderr;
};

const spec = (value: number, base = "/v1", version = "3.1.0") => `openapi: ${version}
info: { title: Orders, version: 1.0.0 }
servers: [{ url: "https://api.example.com${base}" }]
paths:
  /n:
    get:
      responses: { "200": { description: OK, content: { application/json: { example: ${value} } } } }
`;

describe("apiward mock", () => {
  it("serves a file, picks up changes, and keeps the last good one", async () => {
    const m = await start({ "api.yaml": spec(1) }, ["api.yaml"]);
    assert.equal(await (await m.get("/v1/n")).json(), 1);
    m.write("api.yaml", spec(2));
    await m.until(/Loaded again: api\.yaml changed/);
    assert.equal(await (await m.get("/v1/n")).json(), 2);
    m.write("api.yaml", "openapi: [");
    await m.until(/api\.yaml changed and has a mistake, so the mock stays as it was/);
    assert.equal(await (await m.get("/v1/n")).json(), 2);
    m.write("api.yaml", spec(3));
    await m.until(/Loaded again[^]*Loaded again/);
    assert.equal(await (await m.get("/v1/n")).json(), 3);
  });

  it("tells about names that aren't in the contract, and refuses them with --strict", async () => {
    const text = spec(1).replace("get:\n", 'get:\n      parameters: [{ name: status, in: query, schema: { type: string } }]\n');
    for (const args of [[], ["--strict"]]) {
      const m = await start({ "api.yaml": text }, ["api.yaml", ...args]);
      assert.equal((await m.get("/v1/n?stauts=geheim")).status, args.length === 0 ? 200 : 422);
      await m.until(args.length === 0 ? /⚠ Query parameter "stauts" isn't in the contract\. Did you mean "status"\?  mock\/parameter-unknown/ : /✖ Query parameter "stauts"/);
      assert.doesNotMatch(m.output(), /geheim/);
    }
  });

  it("stops when it is asked to", { skip: process.platform === "win32" }, async () => {
    const m = await start({ "api.yaml": spec(1) }, ["api.yaml"]);
    await (await m.get("/v1/n")).text();
    m.proc.kill("SIGTERM");
    assert.equal(await new Promise((done) => m.proc.on("exit", done)), 0);
  });

  it("serves the APIs of the project together", async () => {
    const config = `extends: []
apis:
  orders-v1: { entry: v1.yaml, status: deprecated, sunset: 2027-06-30 }
  orders-v2: { entry: v2.yaml }
  same: { entry: v2.yaml }
  gone: { entry: nowhere.yaml, status: retired }
  graph: { format: graphql, files: ["*.graphql"] }
`;
    const files = { ".apiward.yaml": config, "v1.yaml": spec(1), "v2.yaml": spec(2, "/v2"), "a.graphql": "type Query { a: Int }\n" };
    const m = await start(files);
    const old = await m.get("/v1/n");
    assert.deepEqual([await old.json(), old.headers.get("deprecation"), old.headers.get("sunset")], [1, "@0", "Wed, 30 Jun 2027 23:59:59 GMT"]);
    assert.equal(await (await m.get("/same/v2/n")).json(), 2);
    assert.match(m.output(), /graph is not an OpenAPI description, and only those can be mocked, so it is left out/);
    assert.match(m.output(), /orders-v1: http:\S+\/v1 \(1 operation, deprecated\)/);
    const one = await start(files, ["orders-v2"]);
    assert.equal(await (await one.get("/v2/n")).json(), 2);
    assert.equal((await one.get("/v1/n")).status, 404);
  });

  it("gives no answer to the first requests for an operation", async () => {
    const file = (more = "") => `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /orders:
    post:
      operationId: create_order
      parameters: [{ name: Idempotency-Key, in: header, required: true, schema: { type: string } }]
      responses: { "201": { description: OK }, "503": { description: Busy } }
  /orders:pay:
    post: { responses: { "200": { description: OK } } }
${more}`;
    const m = await start({ "a.yaml": file() }, ["a.yaml", "--drop", "create_order", "--drop", "POST /orders:pay:2"]);
    const post = async (path: string, key?: string) => m.get(path, { method: "POST", ...(key !== undefined ? { headers: { "idempotency-key": key } } : {}) }).then((r) => r.status, () => "none");
    assert.equal(await post("/orders"), 422, "refused, so it doesn't count");
    assert.equal((await m.get("/orders?__code=503", { method: "POST" })).status, 503, "asked for, and not checked");
    assert.equal((await m.get("/orders?__code=204", { method: "POST", headers: { "idempotency-key": "k0" } })).status, 400, "the mock can't do that");
    assert.equal(await post("/orders", "k1"), "none");
    m.write("a.yaml", file("# changed\n"));
    await m.until(/Loaded again/);
    assert.equal(await post("/orders", "k1"), 201);
    assert.deepEqual([await post("/orders:pay"), await post("/orders:pay"), await post("/orders:pay")], ["none", "none", 200]);
    await m.until(/POST \/orders no answer \d+ ms, Idempotency-Key: k1\n[^]*POST \/orders 201 \d+ ms, Idempotency-Key: k1\n/);

    const files = { "a.yaml": file() };
    assert.match(refused(files, ["a.yaml", "--drop", "create_ordr:1"]), /there is no operation "create_ordr"; did you mean "create_order"\?/);
    for (const wrong of ["", ":1", "create_order:0"]) assert.match(refused(files, ["a.yaml", "--drop", wrong]), /--drop takes an operation/);
    assert.match(refused(files, ["--uploads", "x", "--drop", "create_order"]), /only without --uploads/);
  });

  it("uses --seed and --invalid-status", async () => {
    const api = `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /n:
    get:
      parameters: [{ name: q, in: query, schema: { type: integer } }]
      responses: { "200": { description: OK, content: { application/json: { schema: { type: integer, maximum: 1000000, minimum: 0 } } } } }
`;
    const [a, b] = await Promise.all([start({ "a.yaml": api }, ["a.yaml"]), start({ "a.yaml": api }, ["a.yaml", "--seed", "2", "--invalid-status", "400"])]);
    assert.notEqual(await (await a.get("/n")).json(), await (await b.get("/n")).json());
    assert.deepEqual([(await a.get("/n?q=x")).status, (await b.get("/n?q=x")).status], [422, 400]);
  });

  it("says why it can't start", async () => {
    assert.match(refused({}), /no \.apiward\.yaml found; name a file/);
    assert.match(refused({}, ["nope.yaml"]), /there is no file nope\.yaml/);
    assert.match(refused({ ".apiward.yaml": "apis: { a: { entry: a.yaml } }\n" }, ["b"]), /no file b, and no API with that name in \.apiward\.yaml, which has a/);
    assert.match(refused({ "a.graphql": "type Query { a: Int }\n" }, ["a.graphql"]), /only those can be mocked/);
    assert.match(refused({ "a.yaml": spec(1, "", "3.0") }, ["a.yaml"]), /must have three numbers, such as 3\.0\.4/);
    assert.match(refused({ "a.yaml": spec(1) }, ["a.yaml", "--seed", "x"]), /--seed must be a whole number/);
    const busy = createServer();
    await new Promise<void>((done) => busy.listen(0, "127.0.0.1", done));
    const { port } = busy.address() as { port: number };
    const proc = spawn(process.execPath, [MAIN, "mock", "a.yaml", "--port", String(port)], { cwd: project({ "a.yaml": spec(1) }).dir });
    let err = "";
    proc.stderr.on("data", (d) => (err += d));
    assert.equal(await new Promise((done) => proc.on("close", done)), 3);
    busy.close();
    assert.match(err, /is in use; choose another one with --port/);
  });

  it("gives files with the same name different addresses, and says what leads nowhere", async () => {
    const lost = (n: number) => spec(n).replace("  /n:", "  /lost: { $ref: nope.yaml }\n  /n:");
    const m = await start({ "api.yaml": lost(1), "api.yml": spec(2) }, ["api.yaml", "api.yml"]);
    assert.deepEqual([await (await m.get("/api/v1/n")).json(), await (await m.get("/api-2/v1/n")).json()], [1, 2]);
    assert.match(m.output(), /api\.yaml: "\$ref": "nope\.yaml" leads nowhere/);
  });
});
