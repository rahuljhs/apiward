import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runMcp } from "../src/mcp/server.ts";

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
function connect(folder: string, options: { main?: string; timeoutMs?: number } = {}) {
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
    writeFileSync(slow, `import { writeFileSync } from "node:fs"; setTimeout(() => writeFileSync(${JSON.stringify(mark)}, ""), 1500);`);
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
