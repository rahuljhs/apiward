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
  assert.ok((used[8] as number) - (used[2] as number) < 5, `MB after each check: ${used.map((n) => n.toFixed(0)).join(" ")}`);
});
