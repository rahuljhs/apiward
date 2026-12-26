/** `apiward:secrets`: a credential that is found isn't printed by anything that shows the finding. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "../src/lsp/server.ts";
import type { Message } from "../src/lsp/rpc.ts";
import { runMcp } from "../src/mcp/server.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const env = { ...process.env, NO_COLOR: "1" };
const temp = mkdtempSync(join(tmpdir(), "apiward-secrets-"));
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

// In pieces: a whole one in a file looks like a leak
const TOKEN = "ghp_" + "k3Vx9QmT2bLr7YwN" + "c5HsJ8dFg4ZpR6uKa1Ee";
const PASSWORD = "vK8mq2" + "ZrT4";
const OWN = "acme_" + "t5r8k2m9q4w7";
const description = (more = "") => `openapi: 3.1.0
info: { title: A, version: "1", description: "Try ${TOKEN}" }
servers: [{ url: "https://anna:${PASSWORD}@a.example.com" }]
x-own: ${OWN}
x-names: { ${TOKEN}: 1 }
paths: {}
${more}`;
const CONFIG = 'extends: [apiward:secrets]\nrules: { acme/token: { secret: "acme_[a-z0-9]{12}" } }\napis: { a: { entry: a.yaml } }\n';
const IDS = ["secrets/known-token", "secrets/url-credentials", "acme/token"];

let n = 0;
function project(config = CONFIG): string {
  const dir = join(temp, `p${n++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, ".apiward.yaml"), config);
  writeFileSync(join(dir, "a.yaml"), description());
  return dir;
}
const run = (dir: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", env });
  return { status, text: stdout + stderr };
};
/** Not even a part of one. */
const hidden = (text: string, what: string) => {
  for (const secret of [TOKEN, PASSWORD, OWN]) for (const part of [secret.slice(0, 9), secret.slice(-8)]) assert.ok(!text.includes(part), `${what} has a part of a credential`);
};
const shows = (text: string, what: string) => {
  for (const id of IDS) assert.ok(text.includes(id), `${what} has no ${id}`);
  hidden(text, what);
};

describe("a credential that was found", () => {
  it("isn't in any report", () => {
    const dir = project();
    for (const format of ["text", "json", "sarif", "junit"]) {
      const { status, text } = run(dir, "check", "--format", format);
      assert.equal(status, 1, text);
      shows(text, format);
    }
  });

  it("isn't in the operations and references that --trace adds", () => {
    const dir = project();
    const schema = (name: string) => `{ get: { responses: { "200": { description: OK, content: { application/json: { schema: { $ref: "#/components/schemas/${name}" } } } } } } }`;
    writeFileSync(join(dir, "a.yaml"), description(`components: { schemas: { S: { default: ${TOKEN}, example: ${OWN}, type: string }, ${OWN}: { $ref: "#/components/schemas/S" } } }\n`).replace("paths: {}", `paths: { /a: ${schema("S")}, /b: ${schema(OWN)}, /c/${TOKEN}: ${schema("S")} }`));
    const { text } = run(dir, "check", "--format", "json", "--trace");
    assert.match(text, /"name": "GET \/a"/);
    assert.match(text, /"more": 2/);
    shows(text, "--trace");
  });

  it("isn't in a baseline, a comparison, or what --fix says", () => {
    const dir = project();
    writeFileSync(join(dir, "before.json"), run(dir, "check", "--format", "json").text);
    writeFileSync(join(dir, "a.yaml"), description(`x-more: "${TOKEN}"\n`));
    const compared = run(dir, "check", "--compare", "before.json", "--all").text;
    assert.match(compared, /1 new/);
    hidden(compared, "--compare");
    hidden(run(dir, "check", "--fix").text, "--fix");
    assert.equal(readFileSync(join(dir, "a.yaml"), "utf8"), description(`x-more: "${TOKEN}"\n`));
    hidden(run(dir, "baseline").text, "apiward baseline");
    shows(readFileSync(join(dir, ".apiward/baselines/a.json"), "utf8"), "the baseline");
    assert.equal(run(dir, "check").status, 0);
  });

  it("isn't in the answers of the service", async () => {
    const proc = spawn(process.execPath, [MAIN, "serve", "--port", "0"], { cwd: project(), env });
    try {
      let out = "";
      for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
      let url: string | undefined;
      for (let i = 0; i < 1000 && url === undefined && proc.exitCode === null; i++) {
        await new Promise((r) => setTimeout(r, 20));
        url = /listening on (http:\S+)/.exec(out)?.[1];
      }
      const res = await fetch(`${url}/v1/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api: "a", spec: description() }) });
      shows(await res.text(), "POST /v1/check");
      hidden(out, "the log");
    } finally {
      proc.kill("SIGKILL");
    }
  });

  it("isn't in what agents get over MCP", async () => {
    const [input, output] = [new PassThrough(), new PassThrough()];
    const ended = runMcp(input, output, { folder: project(), main: MAIN });
    let text = "";
    const answered = new Promise<void>((resolve) => output.on("data", (d: Buffer) => (text += d.toString("utf8")).includes("\n") && resolve()));
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", arguments: {}, _meta } })}\n`);
    await answered;
    input.end();
    await ended;
    shows(text, "MCP");
  });

  it("isn't in what editors get", async () => {
    const uri = pathToFileURL(join(project(), "a.yaml")).href;
    const sent: Message[] = [];
    const server = new Server((m) => sent.push(m), 0);
    await server.handle({ id: 1, method: "initialize", params: { capabilities: {} } });
    await server.handle({ method: "textDocument/didOpen", params: { textDocument: { uri, text: description() } } });
    const found = () => sent.some((m) => m.method === "textDocument/publishDiagnostics" && ((m.params as any).diagnostics as unknown[]).length > 0);
    for (let i = 0; i < 1000 && !found(); i++) await new Promise((r) => setTimeout(r, 20));
    await server.handle({ id: 2, method: "textDocument/codeAction", params: { textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, context: { diagnostics: [] } } });
    shows(JSON.stringify(sent), "the editor");
  });
});

describe("apiward:secrets in a config", () => {
  it("is said to be missing when only a severity of it is there", () => {
    const { text } = run(project("extends: []\nrules: { secrets/jwt: error }\napis: { a: { entry: a.yaml } }\n"), "check");
    assert.match(text, /"secrets\/jwt" does nothing without apiward:secrets in extends/);
  });

  it("a rule with secret can come from a pack, and have tests", () => {
    const dir = project("extends: [./pack]\napis: { a: { entry: a.yaml } }\n");
    mkdirSync(join(dir, "pack"));
    writeFileSync(join(dir, "pack/apiward-pack.yaml"), 'name: "@acme/rules"\nversion: 1.0.0\nrules:\n  acme/token: { secret: "acme_[a-z0-9]{12}", tests: { pass: [good.yaml], fail: [{ file: bad.yaml, expect: [{ pointer: /x-own }] }] } }\n');
    writeFileSync(join(dir, "pack/good.yaml"), 'openapi: 3.1.0\ninfo: { title: A, version: "1" }\npaths: {}\nx-own: acme_<token>\n');
    writeFileSync(join(dir, "pack/bad.yaml"), description());
    assert.match(run(dir, "check").text, /acme\/token/);
    const tested = run(dir, "rules", "test");
    assert.equal(tested.status, 0, "the tests of the rule pass");
    hidden(tested.text, "rules test");
  });
});
