import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runMcp } from "../src/mcp/server.ts";
import { sandboxUnsupported } from "../src/sandbox/index.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
type Json = any;

const api = (limit: string, more = "") => `openapi: 3.1.0
info: { title: A, version: "1" }
paths:
  /a:
    get:
      parameters: [{ name: limit, in: query, schema: { type: integer${limit} } }]
      responses: { "200": { description: OK } }
${more}`;
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

/** A client that writes lines and waits for the answer to each request. */
function connect(folder: string, options: { main?: string; timeoutMs?: number; context?: string } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const ended = runMcp(input, output, { folder, main: MAIN, ...options });
  const messages: Json[] = [];
  const waiting = new Set<() => void>();
  let rest = "";
  output.on("data", (d: Buffer) => {
    const lines = (rest + d.toString("utf8")).split("\n");
    rest = lines.pop() as string;
    for (const l of lines) messages.push(JSON.parse(l));
    for (const w of [...waiting]) w();
  });
  const until = (is: (m: Json) => boolean) =>
    new Promise<Json>((resolve) => {
      const look = () => {
        const found = messages.find(is);
        if (found === undefined) return;
        waiting.delete(look);
        resolve(found);
      };
      waiting.add(look);
      look();
    });
  let next = 0;
  const write = (m: unknown) => input.write(`${typeof m === "string" ? m : JSON.stringify(m)}\n`);
  const ask = (method: string, params: object = {}, meta: object | null = META) => {
    const id = ++next;
    write({ jsonrpc: "2.0", id, method, params: { ...params, ...(meta !== null ? { _meta: meta } : {}) } });
    return until((m) => m.id === id);
  };
  const call = async (name: string, args: object = {}) => {
    const { result, error } = await ask("tools/call", { name, arguments: args });
    assert.equal(error, undefined, JSON.stringify(error));
    const [{ text }] = result.content;
    return { failed: result.isError as boolean, text: text as string, json: () => JSON.parse(text) as Json };
  };
  return { ask, call, write, until, messages, close: () => (input.end(), ended) };
}

describe("apiward mcp", () => {
  let folder: string;
  let c: ReturnType<typeof connect>;
  before(() => {
    folder = mkdtempSync(join(tmpdir(), "apiward-mcp-"));
    mkdirSync(join(folder, "project"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: join(folder, "project"), stdio: "ignore" });
    const write = (name: string, text: string) => writeFileSync(join(folder, name), text);
    write("outside.yaml", api(""));
    write("project/.apiward.yaml", "apis:\n  a: { entry: a.yaml }\n");
    write("project/a.yaml", api(", maximum: 100"));
    write("project/old.yaml", api(", maximum: 100"));
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    write("project/a.yaml", api(", maximum: 50"));
    write("project/bad.yaml", api("", "  /b/{id}:\n    get: { responses: { '200': { description: OK } } }\n"));
    write("project/broken.yaml", "openapi: 3.1.0\ninfo: [\n");
    c = connect(join(folder, "project"));
  });
  after(async () => {
    assert.equal(await c.close(), 0);
    rmSync(folder, { recursive: true, force: true });
  });

  it("says what it can do, in the current version of the protocol", async () => {
    const { result } = await c.ask("server/discover");
    assert.equal(result.resultType, "complete");
    assert.ok(result.supportedVersions.includes("2026-07-28"));
    assert.deepEqual(result.capabilities, { tools: {} });
    const list = (await c.ask("tools/list")).result;
    assert.deepEqual(list.tools.map((t: Json) => t.name), ["check", "diff", "explain"]);
    assert.deepEqual([list.resultType, list.cacheScope, typeof list.ttlMs], ["complete", "public", "number"]);
    for (const t of list.tools) assert.deepEqual([t.inputSchema.type, t.inputSchema.additionalProperties, t.annotations.readOnlyHint], ["object", false, true]);
  });

  it("checks files, and says how to fix each rule once", async () => {
    const r = await c.call("check", { files: ["bad.yaml"] });
    assert.equal(r.failed, false);
    const { pass, totals, issues, rules } = r.json();
    assert.deepEqual([pass, totals.errors], [false, 1]);
    assert.deepEqual([issues[0].rule, issues[0].severity, issues[0].file], ["oas3.1/path-params-declared", "error", "bad.yaml"]);
    assert.ok(issues[0].line > 1 && rules["oas3.1/path-params-declared"].howToFix);
    const one = (await c.call("check", { files: ["bad.yaml"], limit: 1 })).json();
    assert.deepEqual([one.issues.length, one.omitted, one.totals], [1, issues.length - 1, totals]);
  });

  it("checks the project, and only the APIs that are named", async () => {
    assert.deepEqual((await c.call("check")).json().apis, ["a"]);
    const r = await c.call("check", { apis: ["nope"] });
    assert.ok(r.failed);
    assert.match(r.text, /no API named "nope"/);
  });

  it("finds breaking changes since a revision, and between two files", async () => {
    for (const args of [{ base: "HEAD" }, { old: "old.yaml", new: "a.yaml" }]) {
      const { pass, totals, changes } = (await c.call("diff", args)).json();
      assert.deepEqual([pass, totals.failing, changes[0].kind, changes[0].file], [false, 1, "constraint-tightened", "a.yaml"]);
      assert.ok(changes[0].instead);
    }
  });

  it("explains a rule", async () => {
    assert.match((await c.call("explain", { rule: "oas3.1/path-params-declared" })).text, /Why it matters/);
    assert.match((await c.call("explain", { rule: "oas3.1/nope" })).text, /Unknown rule/);
  });

  it("never says that something passes that couldn't be read", async () => {
    for (const [name, args] of [["check", { files: ["broken.yaml"] }], ["diff", { old: "old.yaml", new: "broken.yaml" }]] as const) {
      const r = await c.call(name, args);
      assert.ok(r.failed || r.json().pass === false, `${name}: ${r.text}`);
    }
  });

  it("tells the agent which arguments are wrong", async () => {
    const wrong: [string, object, RegExp][] = [
      ["check", { file: "a.yaml" }, /unknown argument "file"; check takes files, apis, limit/],
      ["check", { files: "a.yaml" }, /"files" must be a list/],
      ["check", { files: [] }, /"files" must be a list/],
      ["check", { limit: 0 }, /"limit" must be a whole number/],
      ["check", { files: ["nope.yaml"] }, /there is no file "nope.yaml"/],
      ["check", { files: ["../outside.yaml"] }, /is outside/],
      ["check", { files: [join(folder, "outside.yaml")] }, /is outside/],
      ["diff", {}, /give either "base", or both "old" and "new"/],
      ["diff", { base: "HEAD", old: "a.yaml" }, /give either/],
      ["diff", { base: "--output=x" }, /"base" must be a branch/],
      ["diff", { base: "nope" }, /not a git revision/],
      ["explain", {}, /"rule" is missing/],
      ["explain", { rule: "--version" }, /"rule" must be an ID/],
    ];
    for (const [name, args, message] of wrong) {
      const r = await c.call(name, args);
      assert.ok(r.failed, JSON.stringify(args));
      assert.match(r.text, message);
    }
  });

  it("answers what isn't right with the errors of the protocol", async () => {
    const code = async (...a: Parameters<typeof c.ask>) => (await c.ask(...a)).error.code;
    assert.equal(await code("tools/call", { name: "nope" }), -32602);
    assert.equal(await code("tools/call", { name: "check", arguments: [] }), -32602);
    assert.equal(await code("resources/list"), -32601);
    assert.equal(await code("ping"), -32601);
    assert.equal(await code("tools/list", {}, {}), -32602);
    assert.equal(await code("tools/list", {}, { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }), -32602);
    const { error } = await c.ask("tools/list", {}, { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" });
    assert.deepEqual([error.code, error.data.requested], [-32022, "1900-01-01"]);
    c.write("{");
    await c.until((m) => m.error?.code === -32700);
    c.write([]);
    c.write({ jsonrpc: "2.0", id: null, method: "ping" });
    c.write({ jsonrpc: "2.0", method: "notifications/unknown" });
    c.write("x".repeat(5 * 1024 * 1024));
    await c.until((m) => /too long/.test(m.error?.message));
    assert.ok((await c.ask("tools/list")).result, "it goes on");
  });

  it("works with clients for earlier versions", async () => {
    const old = connect(join(folder, "project"));
    const { result } = await old.ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, null);
    assert.deepEqual([result.protocolVersion, result.serverInfo.name, result.capabilities], ["2025-06-18", "apiward", { tools: {} }]);
    old.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.deepEqual((await old.ask("ping", {}, null)).result, {});
    const { tools, resultType } = (await old.ask("tools/list", {}, null)).result;
    assert.deepEqual([tools.length, resultType], [3, undefined]);
    assert.equal((await old.ask("tools/call", { name: "explain", arguments: { rule: "apiward/likely-typo" } }, null)).result.isError, false);
    assert.equal((await old.ask("initialize", { protocolVersion: "2025-03-26" }, null)).result.protocolVersion, "2025-11-25");
    await old.close();
  });

  it("stops what is cancelled or takes too long, and what still runs at the end", async () => {
    const slow = join(folder, "slow.mjs");
    const mark = join(folder, "mark");
    writeFileSync(slow, 'import { writeFileSync } from "node:fs"; setTimeout(() => writeFileSync(new URL("mark", import.meta.url), ""), 1500);');
    const s = connect(join(folder, "project"), { main: slow });
    s.write({ jsonrpc: "2.0", id: "x", method: "tools/call", params: { name: "check", _meta: META } });
    await new Promise((r) => setTimeout(r, 200));
    s.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "x" } });
    s.write({ jsonrpc: "2.0", id: "y", method: "tools/call", params: { name: "check", _meta: META } });
    await s.ask("tools/list");
    await s.close();
    await new Promise((r) => setTimeout(r, 1800));
    assert.deepEqual([s.messages.some((m) => m.id === "x" || m.id === "y"), existsSync(mark)], [false, false]);
    const t = connect(join(folder, "project"), { main: slow, timeoutMs: 300 });
    const r = await t.call("check");
    assert.ok(r.failed);
    assert.match(r.text, /stopped after/);
    await t.close();
  });

  /** A repository with these files, and a client for a folder in it. */
  const project = async (files: Record<string, string>, use: (c: ReturnType<typeof connect>, root: string, git: (...a: string[]) => void) => Promise<void>, options: { in?: string; timeoutMs?: number; context?: string } = {}) => {
    const root = mkdtempSync(join(tmpdir(), "apiward-mcp-"));
    const git = (...a: string[]) => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: root, stdio: "ignore" });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    const client = connect(join(root, options.in ?? "."), options);
    try {
      await use(client, root, git);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  };

  it("refuses names of APIs that don't exist, in diff too", async () => {
    for (const apis of [["b"], ["a", "b"]]) {
      const r = await c.call("diff", { base: "HEAD", apis });
      assert.ok(r.failed, r.text);
      assert.match(r.text, /no API named "b"/);
    }
    await project({ ".apiward.yaml": "apis:\n  a: { entry: a.yaml }\n  gone: { entry: gone.yaml }\n", "a.yaml": api(""), "gone.yaml": api("") }, async (client, root) => {
      writeFileSync(join(root, ".apiward.yaml"), "apis:\n  a: { entry: a.yaml }\n");
      rmSync(join(root, "gone.yaml"));
      const { pass, changes } = (await client.call("diff", { base: "HEAD", apis: ["gone"] })).json();
      assert.deepEqual([pass, changes[0].kind], [false, "api-removed"], "the base revision has it");
    });
  });

  it("uses the severities of CI, or of the context it is started with", async () => {
    const files = { ".apiward.yaml": "extends: [apiward:recommended]\napis:\n  a: { entry: a.yaml }\nrules:\n  apiward/operation-description: { severity: { dev: info, ci: error } }\n", "a.yaml": api("") };
    for (const [context, pass] of [[undefined, false], ["dev", true]] as const) await project(files, async (client) => assert.equal((await client.call("check")).json().pass, pass), context === undefined ? {} : { context });
    const own = { ...files, ".apiward.yaml": `context: release\n${files[".apiward.yaml"].replace("ci: error", "release: error")}` };
    await project(own, async (client) => assert.equal((await client.call("check")).json().pass, false, "the context of the project"));
  });

  it("names files as they are, from the folder it was started for", async () => {
    const files = { ".apiward.yaml": "apis:\n  a: { entry: services/my api.yaml }\n  b: { entry: other/b.yaml }\n", "services/my api.yaml": api(", maximum: 9"), "other/b.yaml": api(", maximum: 9") };
    await project(files, async (client, root) => {
      for (const f of ["services/my api.yaml", "other/b.yaml"]) writeFileSync(join(root, f), api(", maximum: 5"));
      const { changes } = (await client.call("diff", { base: "HEAD" })).json();
      assert.deepEqual(changes.map((x: Json) => x.file).sort(), [`${realpathSync(root).split(sep).join("/")}/other/b.yaml`, "my api.yaml"].sort());
      assert.ok((await client.call("check")).json().issues.some((i: Json) => i.file === "my api.yaml"), "check does the same");
    }, { in: "services" });
  });

  it("says which mandatory rules fail, also those that the description waives", async () => {
    const waived = api("").replace("      responses:", "      x-apiward-waive: [{ rule: apiward/operation-description, reason: later }]\n      responses:");
    await project({ ".apiward.yaml": "extends: [apiward:recommended]\napis:\n  a: { entry: a.yaml }\ngate: { mandatory: [apiward/operation-description] }\n", "a.yaml": waived }, async (client) => {
      const r = (await client.call("check", { limit: 1 })).json();
      assert.deepEqual([r.pass, r.mandatoryRulesThatFail], [false, { a: ["apiward/operation-description"] }]);
      assert.deepEqual([r.issues[0].rule, r.issues[0].mandatory, r.issues[0].acceptedIn], ["apiward/operation-description", true, "the description"]);
    });
    const files = { ".apiward.yaml": "apis:\n  a: { entry: a.yaml }\ngate: { mandatory: [oas3.1/path-params-declared] }\n", "a.yaml": api("").replace("description: OK", "$ref: ./broken.yaml"), "broken.yaml": "a: [\n" };
    await project(files, async (client, root) => {
      execFileSync(process.execPath, [MAIN, "baseline"], { cwd: root, stdio: "ignore" });
      const issue = (await client.call("check")).json().issues[0];
      assert.deepEqual([issue.rule, issue.mandatory, issue.acceptedIn], ["yaml/syntax", true, "the baseline"]);
    });
  });

  it("doesn't write a lock file", async () => {
    const pack = "node_modules/@acme/standards";
    const files = {
      ".apiward.yaml": 'extends: ["npm:@acme/standards"]\napis:\n  a: { entry: a.yaml }\n',
      "a.yaml": api(""),
      [`${pack}/package.json`]: '{ "name": "@acme/standards", "version": "1.0.0" }',
      [`${pack}/apiward-pack.yaml`]: 'name: "@acme/standards"\nversion: 1.0.0\nrules:\n  acme/described:\n    message: "needs a description"\n    given: $.info\n    then: { field: description, function: truthy }\n',
    };
    await project(files, async (client, root) => {
      const { issues } = (await client.call("check")).json();
      assert.ok(issues.some((i: Json) => i.rule === "acme/described"));
      assert.match((await client.call("explain", { rule: "acme/described" })).text, /Defined in: node_modules\/@acme\/standards\/apiward-pack\.yaml/);
      await client.call("diff", { base: "HEAD" });
      assert.equal(existsSync(join(root, "apiward.lock")), false);
      execFileSync(process.execPath, [MAIN, "check"], { cwd: root, stdio: "ignore", env: { ...process.env } });
      assert.ok(existsSync(join(root, "apiward.lock")), "the command itself writes one");
    });
  });

  it("also stops a rule that never ends", { skip: sandboxUnsupported() }, async () => {
    const rule = 'export default { id: "acme/loop", category: "design", severity: "warn", why: "It never ends.", given: "$", check() { console.error("pid " + process.pid); while (true) {} } };\n';
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const files = { ".apiward.yaml": "apis:\n  a: { entry: a.yaml }\nrules:\n  acme/loop: { module: loop.ts }\n", "a.yaml": api(""), "loop.ts": rule };
    await project(files, async (client) => {
      const r = await client.call("check");
      assert.ok(r.failed);
      assert.match(r.text, /stopped after/);
      const pid = Number(/pid (\d+)/.exec(r.text)?.[1]);
      assert.ok(pid > 0, r.text);
      for (let i = 0; i < 50 && alive(pid); i++) await new Promise((done) => setTimeout(done, 100));
      const left = alive(pid);
      if (left) process.kill(pid, "SIGKILL");
      assert.equal(left, false, "the sandbox is gone");
    }, { timeoutMs: 4000 });
  });

  it("stops what runs when a signal ends the server", { skip: sandboxUnsupported() ?? (process.platform === "win32" ? "Windows has no such signals" : undefined) }, async () => {
    const rule = 'export default { id: "acme/loop", category: "design", severity: "warn", why: "It never ends.", given: "$", check() { while (true) {} } };\n';
    await project({ ".apiward.yaml": "apis:\n  a: { entry: a.yaml }\nrules:\n  acme/loop: { module: loop.ts }\n", "a.yaml": api(""), "loop.ts": rule }, async (_, root) => {
      const server = spawn(process.execPath, [MAIN, "mcp", root], { stdio: ["pipe", "ignore", "ignore"] });
      server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", _meta: META } })}\n`);
      /** The processes below the server. */
      const below = () => {
        const all = execFileSync("ps", ["-Ao", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number) as [number, number]);
        const found: number[] = [];
        for (const left = [server.pid as number]; left.length > 0; ) {
          const parent = left.pop();
          for (const [pid, ppid] of all) if (ppid === parent) { found.push(pid); left.push(pid); }
        }
        return found;
      };
      let started: number[] = [];
      for (let i = 0; i < 100 && started.length < 2; i++) {
        await new Promise((done) => setTimeout(done, 100));
        started = below();
      }
      server.kill("SIGTERM");
      const code = await new Promise((done) => server.on("close", done));
      const alive = () => started.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
      for (let i = 0; i < 50 && alive().length > 0; i++) await new Promise((done) => setTimeout(done, 100));
      const left = alive();
      for (const pid of left) process.kill(pid, "SIGKILL");
      assert.ok(started.length >= 2, "the command and its sandbox ran");
      assert.deepEqual([code, left], [143, []]);
    });
  });

  it("runs from the command line, and ends with its input", async () => {
    const child = spawn(process.execPath, [MAIN, "mcp", join(folder, "project")], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } })}\n`);
    while (!out.includes("\n")) await new Promise((r) => child.stdout.once("data", r));
    child.stdin.end();
    assert.equal(await new Promise((r) => child.on("close", r)), 0);
    assert.equal(JSON.parse(out).result.tools.length, 3);
  });
});
