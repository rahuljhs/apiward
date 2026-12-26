import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

test("check: keeps nothing of a description once it is done", () => {
  // Without a pause: what lives until the end of a task, such as the target of a WeakRef, has to be gone too
  const code = `
    const { check, MemoryHost } = await import(${url("../../engine/src/index.ts")});
    const { openapiPack } = await import(${url("../src/index.ts")});
    const schemas = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => ["S" + i, { type: "object", description: "x".repeat(200), required: ["a"], properties: { a: { type: "string", default: "b", example: "c" } } }]));
    const text = JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, paths: {}, components: { schemas } });
    const used = [];
    for (let i = 0; i < 9; i++) {
      await check([{ id: "a", entry: "mem:///a.json" }], { host: new MemoryHost({ "mem:///a.json": text }), packs: [openapiPack], root: "mem:///", recommended: true });
      gc();
      used.push(process.memoryUsage().heapUsed / 1024 / 1024);
    }
    console.log(JSON.stringify(used));`;
  const { stdout, stderr } = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", code], { encoding: "utf8" });
  assert.notEqual(stdout, "", stderr);
  const used = JSON.parse(stdout) as number[];
  // One check can still be in memory for a moment, so a single number says little. What is kept for good raises the lowest ones too
  const lowest = (from: number, to: number) => Math.min(...used.slice(from, to));
  assert.ok(lowest(5, 9) - lowest(0, 4) < 5, `MB after each check: ${used.map((n) => n.toFixed(0)).join(" ")}`);
});

test("check: an API and its issues that are kept, as the editor does, keep little else", () => {
  const code = `
    const { check, MemoryHost } = await import(${url("../../engine/src/index.ts")});
    const { openapiPack } = await import(${url("../src/index.ts")});
    const names = Array.from({ length: 10000 }, (_, i) => "S" + i);
    // Each has a default. The first has a name in "required" that no property has, and a discriminator that isn't required: that has a fix
    const schemas = Object.fromEntries(names.map((n) => [n, { type: "object", ...(n === "S0" ? { required: ["descripton"], discriminator: { propertyName: "kind" } } : {}), properties: { kind: { type: "string" }, description: { type: "string", default: "b" }, list: { type: "array", items: { properties: { c: { type: "string" }, d: { type: "string" } } } } } }]));
    const paths = Object.fromEntries(names.map((n) => ["/" + n, { get: { responses: { 200: { description: "", content: { "application/json": { schema: { $ref: "#/components/schemas/" + n } } } } } } }]));
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, paths, components: { schemas } }) });
    const graph = await openapiPack.assemble("mem:///a.json", host);
    const used = () => (gc(), process.memoryUsage().heapUsed / 1024 / 1024);
    const run = async (only) => {
      const rules = [...openapiPack.compliance("3.0.3"), ...openapiPack.recommended("3.0.3")].map((r) => r.meta.id);
      const noisy = rules.filter((r) => r.startsWith("apiward/") && !/typo|required-prop|returned-prop/.test(r));
      const off = only ? rules : noisy;
      return check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [{ ...openapiPack, assemble: async () => graph }], root: "mem:///", recommended: true, overrides: new Map(off.map((r) => [r, "off"])) });
    };
    await run(true);
    const before = used();
    const result = await run(false);
    await new Promise((r) => setTimeout(r, 10));
    const after = used();
    console.error(result.issues.map((i) => i.ruleId).slice(0, 3).join());
    console.log(JSON.stringify([before, after, result.issues.length, graph.documents.size]));`;
  const { stdout, stderr } = spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", code], { encoding: "utf8" });
  assert.notEqual(stdout, "", stderr);
  const [before, after, issues] = JSON.parse(stdout) as [number, number, number];
  assert.ok(issues > 0 && issues < 20, `${issues} issues, such as ${stderr}`);
  assert.ok(after - before < 2, `${before.toFixed(0)} MB before the check, ${after.toFixed(0)} MB after`);
  if (process.env["SHOW"]) console.log(before, after, issues);
});
