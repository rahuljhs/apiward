import assert from "node:assert/strict";
import { it } from "node:test";
import { changed } from "../../bench/changed.ts";
import { median, Stopwatch } from "../../bench/stopwatch.ts";
import { diffApis, MemoryHost } from "../../packages/engine/src/index.ts";
import { openapiPack } from "../../packages/format-openapi/src/index.ts";

it("counts the time of a stage inside another one once", async () => {
  let now = 0;
  const watch = new Stopwatch(() => now);
  now = 1;
  await watch.wait("assemble", async () => {
    now = 3;
    await watch.wait("read", async () => void (now = 7));
    watch.run("parse", () => (now = 15));
    now = 31;
  });
  assert.throws(() => watch.run("parse", () => { now = 63; throw new Error("broken"); }), /broken/);
  now = 127;
  watch.lap();
  assert.deepEqual(watch.ms, { rest: 1 + 64, assemble: 2 + 16, read: 4, parse: 8 + 32 });
});

it("takes the middle of the numbers, whatever their order", () => {
  assert.equal(median([10, 9, 100]), 10);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
});

it("makes the same next version each time, with changes of each class", async () => {
  const schema = { type: "object", required: ["id"], properties: { id: { type: "string" }, state: { type: "string", enum: ["on", "off"] }, note: { type: "string" } } };
  const names = Array.from({ length: 250 }, (_, i) => `Thing${i}`);
  const old = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Things", version: "1" },
    paths: Object.fromEntries(names.map((name) => [`/${name}`, { get: { operationId: name, responses: { 200: { description: "It", content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } } } } } }])),
    components: { schemas: Object.fromEntries(names.map((name) => [name, schema])) },
  });
  const before: unknown = JSON.parse(old);
  const after = JSON.stringify(changed(before));
  assert.equal(JSON.stringify(before), old, "the one that was given is the same");
  assert.equal(JSON.stringify(changed(before)), after);

  const host = new MemoryHost({ "mem:///old.json": old, "mem:///new.json": after });
  const { changes, toolErrors } = diffApis(await openapiPack.assemble("mem:///old.json", host), await openapiPack.assemble("mem:///new.json", host), openapiPack);
  assert.deepEqual(toolErrors, []);
  assert.deepEqual([...new Set(changes.map((c) => `${c.class} ${c.kind}`))].sort(), [
    "breaking operation-removed",
    "breaking request-parameter-required-added",
    "breaking type-changed",
    "risky enum-value-added",
    "risky optional-property-removed",
    "safe operation-added",
    "safe optional-property-added",
    "safe request-parameter-added",
    "safe response-status-added",
  ]);
});
