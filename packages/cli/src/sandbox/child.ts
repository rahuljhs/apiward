/**
 * Tier 3 sandbox process. Started by ./index.ts with Node's permission model:
 * it may read only this file and the rule modules; no other file access,
 * network, child processes, workers or native addons. Talks over the IPC channel.
 * Keep this file free of file imports (built-in node: modules only): the sandbox
 * can't read any other file.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

/**
 * Load a rule module as an ES module whatever the surrounding package.json says
 * ("type": "commonjs" is npm's default): read it, strip TypeScript types, and
 * import the result from a data: URL. Rules are single self-contained files.
 */
async function loadModule(uri: string): Promise<unknown> {
  let source = readFileSync(fileURLToPath(uri), "utf8");
  if (/\.[mc]?ts$/i.test(uri)) source = stripTypeScriptTypes(source, { mode: "strip" });
  return import(`data:text/javascript;base64,${Buffer.from(`${source}\n//# sourceURL=${uri}`).toString("base64")}`);
}

type Seg = string | number;
type Json = unknown;

interface RuleModule {
  readonly id: string;
  readonly given: unknown;
  check(value: Json, ctx: unknown): unknown;
  readonly [k: string]: unknown;
}

const loaded = new Map<string, RuleModule>(); // rule id → module
const send = (msg: unknown) => void process.send!(msg);

function getAt(value: Json, pointer: readonly Seg[]): Json {
  let cur = value;
  for (const seg of pointer) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[seg as number] : Object.hasOwn(cur, seg) ? (cur as Record<string, Json>)[seg as string] : undefined;
  }
  return cur;
}

function decodePointer(p: string): Seg[] {
  if (p === "" || p === "#") return [];
  return p.replace(/^#/, "").slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** The place in a `$ref` is part of an address, so it can be percent-encoded. */
function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

function definitionOf(m: RuleModule): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["id", "category", "severity", "why", "howToFix", "docs", "formats", "versions", "given"]) if (m[k] !== undefined) out[k] = structuredClone(m[k]);
  return out;
}

async function describe(modules: readonly string[]) {
  const ok: { module: string; definition: Record<string, unknown> }[] = [];
  const errors: { module: string; message: string }[] = [];
  for (const uri of modules) {
    try {
      const mod = (await loadModule(uri)) as { default?: RuleModule };
      const def = mod.default;
      if (def === undefined || typeof def !== "object") throw new Error("the module has no default export");
      if (typeof def.check !== "function") throw new Error("the default export needs a check(value, ctx) function");
      if (typeof def.id !== "string") throw new Error('the default export needs an "id"');
      loaded.set(def.id, def);
      ok.push({ module: uri, definition: definitionOf(def) });
    } catch (err) {
      errors.push({ module: uri, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { modules: ok, errors };
}

interface Job {
  api: { id: string; format: string; version: string };
  context: string;
  documents: { uri: string; value: Json }[];
  targets: { rule: string; doc: number; pointer: Seg[]; type?: string; key?: Seg }[];
  options: Record<string, Record<string, unknown>>;
}

async function run(job: Job) {
  const findings: { rule: string; doc: number; pointer: Seg[]; message: string }[] = [];
  const crashes: { rule: string; message: string }[] = [];
  const crashed = new Set<string>();
  const byUri = new Map(job.documents.map((d) => [d.uri, d.value]));
  for (const t of job.targets) {
    const mod = loaded.get(t.rule);
    if (mod === undefined || crashed.has(t.rule)) continue;
    const docValue = job.documents[t.doc]?.value;
    const value = t.key !== undefined ? t.key : getAt(docValue, t.pointer);
    const ctx = Object.freeze({
      api: job.api,
      version: job.api.version,
      format: job.api.format,
      context: job.context,
      type: t.type,
      options: job.options[t.rule] ?? {},
      pointer: (...segs: Seg[]) => [...t.pointer, ...segs],
      resolve: (ref: string) => {
        const hash = ref.indexOf("#");
        const file = hash === -1 ? ref : ref.slice(0, hash);
        let target = docValue;
        if (file !== "") {
          const base = job.documents[t.doc]?.uri ?? "";
          target = URL.canParse(file, base) ? byUri.get(new URL(file, base).href) : undefined;
        }
        return getAt(target, decodePointer(hash === -1 ? "" : decodeFragment(ref.slice(hash))));
      },
      report: (r: { message?: unknown; at?: unknown }) => {
        if (typeof r?.message !== "string") throw new Error("ctx.report needs { message: string }");
        const at = r.at === undefined ? t.pointer : typeof r.at === "string" ? decodePointer(r.at) : Array.isArray(r.at) ? (r.at as Seg[]) : t.pointer;
        findings.push({ rule: t.rule, doc: t.doc, pointer: at.map((s) => (typeof s === "number" ? s : String(s))), message: r.message });
      },
    });
    try {
      await mod.check(value, ctx);
    } catch (err) {
      crashed.add(t.rule);
      crashes.push({ rule: t.rule, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { findings, crashes };
}

// Rule code must not write to the parent's protocol; console output goes to stderr.
console.log = console.info = console.debug = console.error;

process.on("message", async (msg: { id: number; op: string; modules?: string[]; job?: Job }) => {
  try {
    if (msg.op === "describe") send({ id: msg.id, ok: true, result: await describe(msg.modules ?? []) });
    else if (msg.op === "run") send({ id: msg.id, ok: true, result: await run(msg.job!) });
    else send({ id: msg.id, ok: false, error: `unknown op ${msg.op}` });
  } catch (err) {
    send({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
send({ ready: true });
