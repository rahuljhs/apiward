import assert from "node:assert/strict";
import { it } from "node:test";
import { diffApis, MemoryHost, parseYaml, toValue } from "../../packages/engine/src/index.ts";
import { openapiPack } from "../../packages/format-openapi/src/index.ts";
import { EXTENDED, extend, review, yaml } from "../../bench/agents/tasks.ts";

const seeds = [...Array.from({ length: 12 }, (_, i) => [i + 1, 12] as const), [101, 48] as const, [102, 48] as const];

it("plants ten breaking and ten safe changes that don't undo each other", async () => {
  for (const [seed, size] of seeds) {
    const made = review(seed, size);
    const host = new MemoryHost({ "mem:///old.yaml": yaml(made.old), "mem:///new.yaml": yaml(made.new) });
    const { changes } = diffApis(await openapiPack.assemble("mem:///old.yaml", host), await openapiPack.assemble("mem:///new.yaml", host), openapiPack);
    const found = changes.filter((c) => c.class === "breaking").map((c) => `${c.subject} ${c.message}`);
    assert.deepEqual([made.breaking.length, made.safe.length], [10, 10]);
    assert.deepEqual(made.breaking.filter((b) => !found.some((f) => b.named(f))).map((b) => b.kind), [], `API ${seed}: not there`);
    assert.deepEqual(found.filter((f) => !made.breaking.some((b) => b.named(f))), [], `API ${seed}: breaking, but not in the list`);
  }
});

it("makes the same API for the same number", () => {
  assert.equal(yaml(review(3, 12).new), yaml(review(3, 12).new));
  assert.notEqual(yaml(review(3, 12).new), yaml(review(4, 12).new));
});

it("writes YAML that is read back as it was", () => {
  const { new: spec } = review(2, 12);
  assert.deepEqual(toValue(parseYaml(yaml(spec), "mem:///a.yaml").doc!.root), spec);
});

it("starts with an API in which no wish is done yet", () => {
  const spec = extend();
  const done = Object.entries(EXTENDED).filter(([, test]) => { try { return test(spec); } catch { return false; } }).map(([what]) => what);
  assert.deepEqual(done, ["new products can still have labels of 80 characters"]);
});
