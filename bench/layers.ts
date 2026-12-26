/**
 * What the parts of Apiward cost that `npm run bench` doesn't measure: the service, the mock server, the editor's
 * server and `verify`. Each runs as people run it, in a process of its own, and is measured from the outside: time,
 * processor time, and memory, also after many requests. Nothing is sent anywhere.
 *
 *   npm run bench:layers [-- --only serve,mock] [-- --json] [-- <name>=<folder of a package> ...]
 *
 * Without a folder it builds and measures this code. With several, it compares them, for example with one from npm.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readMessages, writeMessage, type Message } from "../packages/cli/src/lsp/rpc.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIG = join(ROOT, "bench", "specs", "github.json");
const { values, positionals } = parseArgs({ allowPositionals: true, options: { only: { type: "string" }, json: { type: "boolean", default: false } } });
if (!existsSync(BIG)) throw new Error('missing github.json; run "npm run bench:fetch" first');

type Row = readonly [what: string, value: number, unit: string];
const dir = mkdtempSync(join(tmpdir(), "apiward-layers-"));
const running = new Set<ChildProcess>();
process.on("exit", () => {
  for (const p of running) p.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(1));

const file = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = (list: readonly number[], part: number) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * part))] as number;

/** Memory in MB and processor time in ms, of a process and all that it started. */
function used(p: ChildProcess): { readonly mb: number; readonly cpu: number } {
  const all = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss=,time="], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().split(/\s+/));
  const of = new Set([String(p.pid)]);
  for (let before = 0; before !== of.size; ) {
    before = of.size;
    for (const [pid, parent] of all) if (of.has(parent as string)) of.add(pid as string);
  }
  const mine = all.filter(([pid]) => of.has(pid as string));
  // 1-02:03:04.56, 02:03.45
  const ms = (time: string) => time.split(/[-:]/).reverse().reduce((sum, part, i) => sum + Number(part) * ([1, 60, 3600, 86400][i] as number), 0) * 1000;
  return { mb: mine.reduce((sum, [, , rss]) => sum + Number(rss) / 1024, 0), cpu: mine.reduce((sum, [, , , time]) => sum + ms(time as string), 0) };
}

function start(main: string, args: readonly string[], stdin: "pipe" | "ignore" = "ignore"): ChildProcess {
  const p = spawn(process.execPath, [main, ...args], { cwd: dir, stdio: [stdin, stdin === "pipe" ? "pipe" : "ignore", "ignore"] });
  running.add(p);
  p.on("exit", () => running.delete(p));
  return p;
}
const stop = (p: ChildProcess) => new Promise<void>((done) => {
  p.on("exit", () => done());
  p.kill("SIGTERM");
  setTimeout(() => p.kill("SIGKILL"), 3000).unref();
});
async function ready(url: string, p: ChildProcess): Promise<void> {
  for (let i = 0; i < 1500; i++) {
    if (p.exitCode !== null) throw new Error(`it stopped with ${p.exitCode}`);
    if (await fetch(url).then((r) => r.arrayBuffer().then(() => true), () => false)) return;
    await wait(10);
  }
  throw new Error(`${url} doesn't answer`);
}
/** `count` requests, a few at a time. */
async function load(count: number, together: number, send: (i: number) => Promise<Response>): Promise<{ readonly ms: number[]; readonly each: number }> {
  const ms: number[] = [];
  let next = 0;
  const began = performance.now();
  await Promise.all(Array.from({ length: together }, async () => {
    while (next < count) {
      const t = performance.now();
      const res = await send(next++);
      const text = await res.text();
      if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 300)}`);
      ms.push(performance.now() - t);
    }
  }));
  return { ms, each: (count / (performance.now() - began)) * 1000 };
}
/** Processor time in the background, when nothing is asked: in ms for each second. */
async function idle(p: ChildProcess): Promise<number> {
  const before = used(p).cpu;
  await wait(5000);
  return (used(p).cpu - before) / 5;
}

/** Of GitHub, with examples that match their schemas. */
const OPERATIONS = ["/users/a", "/gists/1", "/repos/a/b/commits", "/licenses", "/rate_limit", "/user", "/repos/a/b/tags", "/feeds"];

const SMALL = `openapi: 3.1.0
info: { title: Orders, version: 1.0.0, description: Orders of a shop }
servers: [{ url: https://api.example.com }]
paths:
  /orders:
    get:
      operationId: listOrders
      parameters: [{ name: limit, in: query, schema: { type: integer, minimum: 1, maximum: 100 } }]
      responses: { "200": { description: Orders, content: { application/json: { schema: { type: array, items: { $ref: "#/components/schemas/Order" } } } } } }
    post:
      operationId: createOrder
      requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/Order" } } } }
      responses: { "201": { description: Created, content: { application/json: { schema: { $ref: "#/components/schemas/Order" } } } } }
  /orders/{id}:
    get:
      operationId: getOrder
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses: { "200": { description: An order, content: { application/json: { schema: { $ref: "#/components/schemas/Order" } } } } }
components:
  schemas:
    Order: { type: object, required: [id, total], properties: { id: { type: string }, total: { type: number }, status: { type: string, enum: [open, paid, sent] }, lines: { type: array, items: { type: object, properties: { name: { type: string }, count: { type: integer } } } } } }
`;

const layers: Record<string, (main: string, port: number) => Promise<Row[]>> = {
  async serve(main, port) {
    const url = `http://127.0.0.1:${port}`;
    const t = performance.now();
    const p = start(main, ["serve", "--port", String(port), "--max-body", "50"]);
    await ready(`${url}/health`, p);
    const rows: Row[] = [["until it answers", performance.now() - t, "ms"]];
    await wait(1000);
    rows.push(["memory at rest", used(p).mb, "MB"], ["processor at rest", await idle(p), "ms/s"]);
    const check = (spec: string) => fetch(`${url}/v1/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ spec }) });
    await load(200, 4, () => check(SMALL));
    const cpu = used(p).cpu;
    const small = await load(2000, 8, () => check(SMALL));
    rows.push(["small check, median", at(small.ms, 0.5), "ms"], ["small check, 95%", at(small.ms, 0.95), "ms"], ["small checks", small.each, "/s"], ["processor for one", (used(p).cpu - cpu) / 2000, "ms"], ["memory after 2,200", used(p).mb, "MB"]);
    const big = readFileSync(BIG, "utf8");
    const first = await load(4, 1, () => check(big));
    rows.push(["check of GitHub (15 MB), median", at(first.ms, 0.5), "ms"], ["memory after 4", used(p).mb, "MB"]);
    await load(16, 2, () => check(big));
    rows.push(["memory after 20", used(p).mb, "MB"]);
    // Node gives memory back when nothing happens
    await wait(65_000);
    rows.push(["memory a minute later", used(p).mb, "MB"]);
    await stop(p);
    return rows;
  },

  async mock(main, port) {
    const url = `http://127.0.0.1:${port}`;
    const t = performance.now();
    const p = start(main, ["mock", BIG, "--port", String(port)]);
    await ready(`${url}/zen`, p);
    const rows: Row[] = [["GitHub, until it answers", performance.now() - t, "ms"]];
    await wait(1000);
    rows.push(["memory at rest", used(p).mb, "MB"], ["processor at rest", await idle(p), "ms/s"]);
    const once = await load(OPERATIONS.length, 1, (i) => fetch(url + OPERATIONS[i]));
    await load(400, 8, (i) => fetch(url + OPERATIONS[i % OPERATIONS.length]));
    const cpu = used(p).cpu;
    const many = await load(4000, 8, (i) => fetch(url + OPERATIONS[i % OPERATIONS.length]));
    rows.push(["first answer of an operation, slowest", at(once.ms, 1), "ms"], ["answer, median", at(many.ms, 0.5), "ms"], ["answer, 95%", at(many.ms, 0.95), "ms"], ["answers", many.each, "/s"], ["processor for one", (used(p).cpu - cpu) / 4000, "ms"], ["memory after 4,400", used(p).mb, "MB"]);
    await stop(p);
    return rows;
  },

  async editor(main) {
    const rows: Row[] = [];
    for (const [name, text, edits] of [["small file", SMALL, 200], ["GitHub (15 MB)", readFileSync(BIG, "utf8"), 12]] as const) {
      const path = file(name === "small file" ? "orders.yaml" : "github.json", text);
      const uri = pathToFileURL(path).href;
      const p = start(main, ["lsp", "--stdio"], "pipe");
      const told: (() => void)[] = [];
      readMessages(p.stdout!, (m: Message) => {
        if (m.method === "textDocument/publishDiagnostics" && (m.params as { uri: string }).uri === uri) for (const f of told.splice(0)) f();
        if (m.id !== undefined && m.method !== undefined) writeMessage(p.stdin!, { id: m.id, result: null });
      }, (e) => { throw e; });
      const next = () => new Promise<void>((done, fail) => {
        told.push(done);
        setTimeout(() => fail(new Error("no diagnostics")), 60_000).unref();
      });
      writeMessage(p.stdin!, { id: 1, method: "initialize", params: { capabilities: {}, workspaceFolders: null, rootUri: null } });
      writeMessage(p.stdin!, { method: "initialized", params: {} });
      let t = performance.now();
      const opened = next();
      writeMessage(p.stdin!, { method: "textDocument/didOpen", params: { textDocument: { uri, languageId: name === "small file" ? "yaml" : "json", version: 1, text } } });
      await opened;
      rows.push([`${name}: opened, with results`, performance.now() - t, "ms"], [`${name}: memory`, used(p).mb, "MB"]);
      const ms: number[] = [];
      const cpu = used(p).cpu;
      for (let i = 0; i < edits; i++) {
        t = performance.now();
        const changed = next();
        const now = text.replace(/("?title"?: )("?)/, (_, a: string, b: string) => `${a}${b}${i % 10} `);
        writeMessage(p.stdin!, { method: "textDocument/didChange", params: { textDocument: { uri, version: 2 + i }, contentChanges: [{ text: now }] } });
        await changed;
        ms.push(performance.now() - t);
      }
      rows.push([`${name}: an edit, until the results`, at(ms, 0.5), "ms"], [`${name}: processor for an edit`, (used(p).cpu - cpu) / edits, "ms"], [`${name}: memory after ${edits} edits`, used(p).mb, "MB"], [`${name}: processor at rest`, await idle(p), "ms/s"]);
      await stop(p);
    }
    return rows;
  },

  async verify(main) {
    const line = (i: number) => JSON.stringify({ request: { method: "GET", url: `/orders/${i}` }, response: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ id: String(i), total: i, status: "open", lines: [{ name: "a", count: 1 }] }) } });
    const spec = file("orders.yaml", SMALL);
    const rows: Row[] = [];
    for (const count of [1000, 100_000]) {
      const recording = file(`${count}.jsonl`, Array.from({ length: count }, (_, i) => line(i)).join("\n"));
      const t = performance.now();
      const p = start(main, ["verify", recording, "--spec", spec]);
      let mb = 0;
      const timer = setInterval(() => { mb = Math.max(mb, used(p).mb); }, 50);
      const code = await new Promise<number | null>((done) => p.on("exit", done));
      clearInterval(timer);
      if (code !== 0) throw new Error(`verify stopped with ${code}`);
      rows.push([`${count.toLocaleString("en")} requests`, performance.now() - t, "ms"], [`${count.toLocaleString("en")} requests, most memory`, mb, "MB"]);
    }
    return rows;
  },
};

const versions = positionals.map((p) => [p.slice(0, p.indexOf("=")), join(resolve(p.slice(p.indexOf("=") + 1)), "cli", "src", "main.js")] as const);
if (versions.length === 0) {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build.ts")], { stdio: "ignore" });
  versions.push(["this code", join(ROOT, "build", "apiward", "cli", "src", "main.js")]);
}
const only = values.only?.split(",") ?? Object.keys(layers);
const results: Record<string, Record<string, Record<string, string>>> = {};
let port = 4900;
for (const layer of only) {
  const measure = layers[layer];
  if (measure === undefined) throw new Error(`no layer "${layer}": ${Object.keys(layers).join(", ")}`);
  const table = (results[layer] = {} as Record<string, Record<string, string>>);
  for (const [name, main] of versions) {
    const rows = await measure(main, port++).catch((err: Error) => {
      process.stderr.write(`${layer} of ${name}: ${err.message}\n`);
      for (const p of running) p.kill("SIGKILL");
      return [];
    });
    for (const [what, value, unit] of rows) (table[what] ??= {})[name] = `${value.toFixed(value < 10 ? 1 : 0)} ${unit}`;
  }
  if (values.json) continue;
  process.stdout.write(`\n## ${layer}\n\n| | ${versions.map(([n]) => n).join(" | ")} |\n|---|${versions.map(() => "---:|").join("")}\n`);
  for (const [what, by] of Object.entries(table)) process.stdout.write(`| ${what} | ${versions.map(([n]) => by[n] ?? "").join(" | ")} |\n`);
}
if (values.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
