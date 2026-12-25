import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { check, MemoryHost, type MockAnswer } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { describeUploads, MOST_MOCKS } from "../src/mock/description.ts";
import { NotStarted, Processes } from "../src/mock/processes.ts";
import { contractOf } from "./contract.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const NODE = process.execPath; // one test changes it
const temp = realpathSync(mkdtempSync(join(tmpdir(), "apiward-uploads-test-")));
const running: ChildProcess[] = [];
after(async () => {
  await Promise.all(running.filter((p) => p.exitCode === null && p.signalCode === null).map((p) => new Promise((done) => (p.on("exit", done), p.kill("SIGKILL")))));
  rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const contract = contractOf(describeUploads("x", true));
let n = 0;
const folder = () => join(temp, String(n++));
async function start({ dir = folder(), args = [], env = {} }: { dir?: string; args?: string[]; env?: Record<string, string> } = {}) {
  const proc = spawn(NODE, [MAIN, "mock", "--uploads", dir, "--port", "0", ...args], { cwd: temp, env: { ...process.env, ...env } });
  running.push(proc);
  let out = "";
  for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
  for (let i = 0; i < 1000 && !/upload with/.test(out) && proc.exitCode === null; i++) await new Promise((r) => setTimeout(r, 20));
  const url = /mocks on (http:\S+)/.exec(out)?.[1]?.replace("0.0.0.0", "127.0.0.1");
  assert.ok(url !== undefined, out);
  /** Every answer has to be in the contract. The mocks have contracts of their own. */
  const get = async (path: string, init?: RequestInit) => {
    const r = await fetch(url + path, init);
    if (!path.startsWith("/m/")) contract.check({ method: init?.method ?? "GET", target: path, status: r.status, type: r.headers.get("content-type"), body: await r.clone().text() });
    return r;
  };
  const put = async (name: string, body: string, headers: Record<string, string> = {}) => {
    const r = await get(`/mocks/${name}`, { method: "PUT", body, headers });
    return { status: r.status, body: (await r.json()) as { urls: string[]; detail: string; problems: string[]; operations: number; expires: string; updated: string } };
  };
  return { dir, proc, url, get, put, output: () => out };
}
const spec = (value: unknown, more = "") => `openapi: 3.1.0
info: { title: Orders, version: 1.0.0 }
servers: [{ url: "https://api.example.com/v1" }]
paths:
  /n:
    get:
      parameters: [{ name: q, in: query, schema: { type: integer } }]
      responses: { "200": { description: OK, content: { application/json: { example: ${JSON.stringify(value)} } } } }
${more}`;

describe("apiward mock --uploads: the service describes itself", () => {
  for (const token of [false, true]) {
    it(`in a description without problems (token: ${token})`, async () => {
      const result = await check([{ id: "a", entry: "mem:///openapi.json" }], { host: new MemoryHost({ "mem:///openapi.json": JSON.stringify(describeUploads("1.0.0", token)) }), packs: [openapiPack], recommended: true });
      assert.deepEqual(result.apis[0]?.toolErrors, []);
      assert.deepEqual(result.issues.filter((i) => i.ruleId !== "apiward/schema-example").map((i) => `${i.ruleId} ${i.location.pointer} ${i.message}`), []);
    });
  }

  it("at /openapi.json, which needs no token", async () => {
    for (const [env, security] of [[{}, undefined], [{ APIWARD_TOKEN: "up" }, [{ token: [] }]]] as const) {
      const m = await start({ env });
      const r = await m.get("/openapi.json");
      assert.deepEqual([r.status, ((await r.json()) as { security?: unknown }).security], [200, security]);
      for (const path of ["/openapi.json", "/health"]) assert.deepEqual([(await m.get(path, { method: "HEAD" })).status, (await m.get(path, { method: "POST" })).status], [200, 405]);
    }
  });
});

describe("apiward mock --uploads", { concurrency: 2 }, () => {
  it("takes a description, serves it, replaces it and deletes it", async () => {
    const m = await start();
    const made = await m.put("orders", spec(1));
    assert.equal(made.status, 201);
    assert.deepEqual([made.body.urls, made.body.operations, made.body.problems], [[`${m.url}/m/orders/v1`], 1, []]);
    assert.equal(Math.round((Date.parse(made.body.expires) - Date.parse(made.body.updated)) / 86_400_000), 30);
    assert.equal(await (await fetch(`${made.body.urls[0]}/n?q=1`)).json(), 1);
    assert.equal((await m.get("/m/orders/v1/n?q=x")).status, 422);
    assert.equal((await m.get("/m/orders/v2/n")).status, 404);
    assert.equal((await m.get("/m/other/v1/n")).status, 404);

    assert.equal((await m.put("orders", spec(2))).status, 200);
    assert.equal(await (await m.get("/m/orders/v1/n")).json(), 2);
    // A mistake doesn't take the mock away
    for (const [wrong, why] of [["openapi: 3.1.0\n a: b: c", /^orders\.yaml: /], ["hello", /not an OpenAPI description/], ["", /as the body/], [spec(1).replace("3.1.0", "3.1"), /three numbers/]] as const) {
      const r = await m.put("orders", wrong);
      assert.ok(r.status === 422 || (wrong === "" && r.status === 400), String(r.status));
      assert.match(r.body.detail, why, wrong);
    }
    assert.equal(await (await m.get("/m/orders/v1/n")).json(), 2);
    assert.equal((await m.put("json", JSON.stringify({ openapi: "3.0.4", info: { title: "A", version: "1" }, paths: { "/a": { get: { responses: { 204: { description: "OK" } } } } } }))).status, 201);
    assert.equal((await m.get("/m/json/a")).status, 204);
    assert.deepEqual(((await (await m.get("/mocks")).json()) as { name: string }[]).map((x) => x.name), ["json", "orders"]);
    assert.equal((await m.get("/mocks/orders")).status, 200);
    assert.equal((await m.get("/mocks/orders", { method: "DELETE" })).status, 204);
    assert.deepEqual([(await m.get("/m/orders/v1/n")).status, (await m.get("/mocks/orders")).status], [404, 404]);
    assert.deepEqual(readdirSync(m.dir), ["mock-json.json"]);
  });

  it("refuses names that could be paths, and other methods", async () => {
    const m = await start();
    for (const name of ["..%2fx", "A", "-a", "a".repeat(64), "a.b", "a/b"]) assert.equal((await m.put(name, spec(1))).status, 400, name);
    assert.equal((await m.put("con", spec(1))).status, 201);
    assert.deepEqual([(await m.get("/mocks/a", { method: "POST" })).status, (await m.get("/mocks", { method: "PUT" })).status, (await m.get("/health")).status, (await m.get("/")).status], [405, 405, 200, 404]);
  });

  it("keeps mocks when it starts again, and deletes old ones", async () => {
    const dir = folder();
    const first = await start({ dir });
    for (const name of ["new", "old"]) await first.put(name, spec(name));
    await new Promise((done) => (first.proc.on("exit", done), first.proc.kill("SIGKILL")));
    const file = join(dir, "mock-old.json");
    writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), updated: new Date(Date.now() - 3 * 86_400_000).toISOString() }));
    writeFileSync(join(dir, "mock-broken.json"), "{");
    writeFileSync(join(dir, "notes.txt"), "mine");
    const second = await start({ dir, args: ["--keep", "2"] });
    assert.equal(await (await second.get("/m/new/v1/n")).json(), "new");
    assert.equal((await second.get("/m/old/v1/n")).status, 404);
    assert.match(second.output(), /mock-broken\.json is left out/);
    assert.deepEqual(readdirSync(dir).sort(), ["mock-broken.json", "mock-new.json", "notes.txt"]);
  });

  it("asks for tokens, and gives them to nobody", async () => {
    const m = await start({ args: ["--host", "0.0.0.0"], env: { APIWARD_TOKEN: "up", APIWARD_MOCK_TOKEN: "use" } });
    assert.deepEqual([(await m.put("a", spec(1))).status, (await m.put("a", spec(1), { authorization: "Bearer use" })).status, (await m.get("/mocks")).status, (await m.get("/mocks/a", { method: "DELETE" })).status], [401, 401, 401, 401]);
    assert.equal((await m.put("a", spec(1), { authorization: "Bearer up" })).status, 201);
    assert.equal((await m.get("/m/a/v1/n")).status, 401);
    assert.equal((await m.get("/m/a/v1/n", { headers: { "x-mock-token": "use" } })).status, 200);
    const r = spawnSync(NODE, [MAIN, "mock", "--uploads", folder(), "--host", "0.0.0.0", "--port", "0"], { cwd: temp, encoding: "utf8", timeout: 20_000, env: { ...process.env, APIWARD_TOKEN: undefined } });
    assert.equal(r.status, 3);
    assert.match(r.stderr, /set APIWARD_TOKEN/);
  });

  it("doesn't read files of the server", async () => {
    const m = await start();
    writeFileSync(join(temp, "secret.yaml"), "get: { responses: { '200': { description: OK, content: { application/json: { example: secret } } } } }\n");
    for (const ref of ["secret.yaml", "../secret.yaml", `file://${join(temp, "secret.yaml")}`, "http://127.0.0.1:1/x.yaml"]) {
      const r = await m.put("a", spec(1, `  /s: { $ref: ${JSON.stringify(ref)} }\n`));
      assert.ok(r.status === 422 || (r.status === 201 || r.status === 200) && r.body.problems.length === 1, JSON.stringify(r));
      assert.doesNotMatch(await (await m.get("/m/a/v1/s")).text(), /secret/);
    }
  });

  it("lets web pages that are being developed use the mocks, but not change them", async () => {
    const m = await start();
    await m.put("a", spec(1));
    const origin = "http://localhost:3000";
    assert.equal((await m.get("/m/a/v1/n", { headers: { origin } })).headers.get("access-control-allow-origin"), origin);
    const asked = await m.get("/mocks/a", { method: "OPTIONS", headers: { origin, "access-control-request-method": "PUT" } });
    assert.deepEqual([asked.status, asked.headers.get("access-control-allow-origin")], [405, null]);
    const { port } = new URL(m.url);
    const status = await new Promise((done) => request({ port, host: "127.0.0.1", path: "/mocks", headers: { host: "evil.example.com" } }, (res) => (res.resume(), done(res.statusCode))).end());
    assert.equal(status, 403);
  });

  it("has room for a number of mocks, also when several come at the same moment", async () => {
    const dir = folder();
    mkdirSync(dir);
    const old = { updated: new Date().toISOString(), bases: [""], operations: 1, problems: [], text: spec(1) };
    for (let i = 1; i < MOST_MOCKS; i++) writeFileSync(join(dir, `mock-old${i}.json`), JSON.stringify({ name: `old${i}`, ...old }));
    const m = await start({ dir });
    const both = await Promise.all(["a", "b"].map((name) => m.put(name, spec(1))));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 503]);
    const third = await m.put("c", spec(1));
    assert.deepEqual([third.status, (third.body as { code?: string }).code], [507, "NO_ROOM"]);
    assert.equal(((await (await m.get("/mocks")).json()) as unknown[]).length, MOST_MOCKS);
    assert.equal((await m.put("old1", spec(2))).status, 200); // one that is there can still change
  });

  it("runs more mocks than it has processes", async () => {
    const m = await start();
    const names = Array.from({ length: 11 }, (_, i) => `m${i}`);
    for (const name of names) assert.equal((await m.put(name, spec(name))).status, 201);
    // The first ones had to make room, and start again
    for (const name of [...names.slice(0, 3), "m10"]) assert.equal(await (await m.get(`/m/${name}/v1/n`)).json(), name);
  });

  it("stops a mock that needs too much time or memory, and the others go on", async () => {
    const m = await start({ args: ["--timeout", "8", "--max-body", "100"] });
    assert.equal((await m.put("good", spec(1))).status, 201);
    const slow = m.put("slow", `${spec(1)}x: [${"[a, b, c], ".repeat(4_000_000)}]\n`);
    for (let i = 0; i < 5; i++) assert.equal(await (await m.get("/m/good/v1/n")).json(), 1);
    const r = await slow;
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(r.body.detail, /took longer than 8 seconds|too much memory/);
    assert.equal(await (await m.get("/m/good/v1/n")).json(), 1);
    assert.deepEqual(readdirSync(m.dir), ["mock-good.json"]);
  });

  it("reads UTF-8 with a byte order mark, and refuses other encodings", async () => {
    const m = await start();
    assert.equal((await m.put("a", `\ufeff${spec("café")}`)).status, 201);
    assert.equal(await (await m.get("/m/a/v1/n")).json(), "café");
    const r = await m.get("/mocks/b", { method: "PUT", body: Buffer.from(spec("café"), "latin1") });
    assert.equal(r.status, 422);
    assert.match(await r.text(), /not valid UTF-8/);
  });

  it("isn't blocked by clients that don't send what they promised", async () => {
    const m = await start({ args: ["--timeout", "5"] });
    await m.put("a", spec(1).replace("get:", "post:"));
    const { port } = new URL(m.url);
    const stalled = Array.from({ length: 12 }, () => {
      const req = request({ port, host: "127.0.0.1", method: "POST", path: "/m/a/v1/n", headers: { "content-length": 10 * 1024 * 1024 } });
      req.write("x");
      return new Promise((done) => (req.on("response", (res) => (res.resume(), done(res.statusCode))), req.on("error", done)));
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await m.get("/m/a/v1/n", { method: "POST", body: "x" })).status, 200);
    assert.equal((await m.put("b", spec(2))).status, 201);
    assert.deepEqual(new Set(await Promise.all(stalled)), new Set([408]));
  });

  it("limits what one description can take from the others", async () => {
    const m = await start({ args: ["--max-body", "50"] });
    const servers = Array.from({ length: 5000 }, (_, i) => `{ url: /v${i} }`).join(", ");
    const lost = Array.from({ length: 25 }, (_, i) => `  /l${i}: { $ref: "x${i}${"y".repeat(5000)}.yaml" }\n`).join("");
    const r = await m.put("a", spec("x".repeat(11 * 1024 * 1024), lost).replace(/servers: .*/, `servers: [${servers}]`));
    assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 500));
    assert.equal(r.body.urls.length, 20);
    assert.equal(r.body.problems.length, 22);
    assert.ok(r.body.problems.every((p) => p.length < 310));
    assert.match(r.body.problems[20] as string, /and 5 more/);
    assert.match(r.body.problems[21] as string, /5000 servers/);
    const large = await m.get("/m/a/v0/n");
    assert.equal(large.status, 500);
    assert.match(await large.text(), /more than 10 MB/);
  });

  it("answers behind a proxy when it has a token, and keeps pages of descriptions apart", async () => {
    const m = await start({ env: { APIWARD_TOKEN: "up" } });
    const { port } = new URL(m.url);
    const ask = (path: string) =>
      new Promise<{ status: number | undefined; policy: unknown; text: string }>((done) =>
        request({ port, host: "127.0.0.1", path, headers: { host: "mocks.example.com", "x-forwarded-proto": "https", authorization: "Bearer up" } }, (res) => {
          let text = "";
          res.on("data", (d) => (text += d)).on("end", () => done({ status: res.statusCode, policy: res.headers["content-security-policy"], text }));
        }).end(),
      );
    await m.put("a", spec("<script>").replace("application/json", "text/html"), { authorization: "Bearer up" });
    assert.match((await ask("/mocks/a")).text, /"https:\/\/mocks\.example\.com\/m\/a\/v1"/);
    assert.deepEqual(await ask("/m/a/v1/n"), { status: 200, policy: "sandbox", text: "<script>" });
  });

  it("stops while uploads are waiting", { skip: process.platform === "win32" }, async () => {
    const m = await start();
    const large = spec(1, Array.from({ length: 30_000 }, (_, i) => `  /p${i}: { get: { responses: { "200": { description: OK } } } }\n`).join(""));
    const all = Array.from({ length: 4 }, () => m.put("a", large).catch(() => undefined));
    await new Promise((r) => setTimeout(r, 200));
    const start2 = performance.now();
    m.proc.kill("SIGTERM");
    assert.equal(await new Promise((done) => m.proc.on("exit", done)), 0);
    assert.ok(performance.now() - start2 < 10_000);
    await Promise.all(all);
  });

  it("starts when an old mock can't be deleted, and deletes what an upload left behind", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    const dir = folder();
    const first = await start({ dir });
    for (const name of ["a", "b"]) await first.put(name, spec(name));
    const temp2 = join(dir, ".apiward-00000000-0000-0000-0000-000000000000.tmp");
    writeFileSync(temp2, "");
    await new Promise((done) => (first.proc.on("exit", done), first.proc.kill("SIGKILL")));
    for (const name of ["a", "b"]) {
      const file = join(dir, `mock-${name}.json`);
      writeFileSync(file, readFileSync(file, "utf8").replace(/"updated":"[^"]+"/, '"updated":"2020-01-01T00:00:00.000Z"'));
    }
    chmodSync(dir, 0o500);
    try {
      const m = await start({ dir });
      assert.match(m.output(), /a is too old, but can't be deleted[^]*b is too old, but can't be deleted/);
    } finally {
      chmodSync(dir, 0o700);
    }
    await start({ dir });
    assert.deepEqual(readdirSync(dir), []);
  });

  it("says why it can't start", () => {
    const refused = (args: string[], env: Record<string, string> = {}) => spawnSync(NODE, [MAIN, "mock", "--port", "0", ...args], { cwd: temp, encoding: "utf8", timeout: 20_000, env: { ...process.env, ...env } });
    writeFileSync(join(temp, "file"), "");
    for (const [args, why] of [[["a.yaml", "--uploads", "x"], /only what is uploaded/], [["--uploads", "file"], /can't be used for uploads/], [["--keep", "3"], /only with --uploads/], [["--uploads", "x", "--keep", "0"], /--keep must be/]] as const) {
      const r = refused([...args]);
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, why);
    }
    assert.match(refused(["--uploads", "x"], { APIWARD_TOKEN: " " }).stderr, /APIWARD_TOKEN is set but empty/);
  });
});

// Not beside the tests above: some of them block this process for seconds
describe("processes of uploaded mocks", () => {
  const told = (a: MockAnswer) => [a.status, JSON.parse(a.body).code, a.headers["retry-after"]];
  it("ends what waits when a process can't be started, and counts only the time of each answer", async () => {
    const options = { seed: 1, invalidStatus: 422, timeoutMs: 20_000, most: 1, error: () => undefined };
    const real = process.execPath;
    try {
      process.execPath = join(temp, "no-such-program");
      const lost = new Processes(options);
      for (let i = 0; i < 3; i++) await assert.rejects(lost.start("a", spec(1))?.loaded ?? Promise.resolve(), (err: Error) => err instanceof NotStarted && /can't be started/.test(err.message));
      const head = { method: "GET", path: "/v1/n", query: "", headers: {} };
      assert.deepEqual(told(await lost.answer("a", async () => spec(1), head, "")), [503, "BUSY", "30"]);
    } finally {
      process.execPath = real;
    }
    // Together they take longer than one may
    const body = JSON.stringify(Array.from({ length: 400_000 }, (_, i) => i));
    const text = spec(1).replace("get:", "post:\n      requestBody: { content: { application/json: { schema: { type: array, items: { type: integer } } } } }");
    const head = { method: "POST", path: "/v1/n", query: "", headers: { "content-type": "application/json" } };
    const probe = new Processes(options);
    const one = probe.start("a", text);
    await one?.loaded;
    const began = performance.now();
    assert.equal((await one?.answer(head, body))?.status, 200);
    const each = performance.now() - began;
    probe.close();
    const queue = new Processes({ ...options, timeoutMs: Math.max(3000, each * 10) });
    const running2 = queue.start("a", text);
    await running2?.loaded;
    const answers = await Promise.all(Array.from({ length: 49 }, () => running2?.answer(head, body)));
    queue.close();
    assert.ok(answers.every((a) => a?.status === 200), answers.find((a) => a?.status !== 200)?.reason);
    assert.equal(queue.start("a", text), undefined);
  });

  it("tells only the requests that can work later to try again", { skip: process.platform === "win32" }, async () => {
    const head = { method: "GET", path: "/v1/n", query: "", headers: {} };
    for (const [how, first] of [["SIGSTOP", [504, "TIMEOUT", undefined]], ["SIGABRT", [413, "TOO_LARGE", undefined]], ["SIGKILL", [503, "BUSY", "30"]], ["SIGSEGV", [500, "INTERNAL_ERROR", undefined]]] as const) {
      const mocks = new Processes({ seed: 1, invalidStatus: 422, timeoutMs: 3000, most: 1, error: () => undefined });
      const mock = mocks.start("a", spec(1));
      await mock?.loaded;
      const { process: child } = mock as unknown as { process: ChildProcess };
      child.kill("SIGSTOP"); // so that no answer comes before the end
      await new Promise((r) => setTimeout(r, 200)); // it takes a moment, and another signal in between can get lost
      const answers = [1, 2, 3].map(() => mock?.answer(head, ""));
      // As V8 does when it has no memory left, and the system when others have taken it
      if (how !== "SIGSTOP") child.kill(how);
      if (how === "SIGABRT" || how === "SIGSEGV") child.kill("SIGCONT");
      assert.deepEqual((await Promise.all(answers)).map((a) => a && told(a)), [first, [503, "BUSY", "2"], [503, "BUSY", "2"]], how);
      mocks.close();
    }
  });

  it("doesn't stop a mock because the server itself was busy", async () => {
    const mocks = new Processes({ seed: 1, invalidStatus: 422, timeoutMs: 3000, most: 1, error: () => undefined });
    const mock = mocks.start("a", spec(1));
    await mock?.loaded;
    // The second one is what fails when the mock is stopped
    const answers = [1, 2].map(() => mock?.answer({ method: "GET", path: "/v1/n", query: "", headers: {} }, ""));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500);
    assert.deepEqual((await Promise.all(answers)).map((a) => a?.status), [200, 200]);
    mocks.close();
  });
});

describe("the contract of apiward mock --uploads", () => {
  it("has nothing that the tests above didn't use", () => assert.deepEqual(contract.unused(), []));
});
