import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Effort } from "../src/schema/compile.ts";
import { matches } from "../src/schema/match.ts";

test("patterns that aren't used any more leave the memory, also when their expressions are kept", () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const used = () => {
    gc();
    return process.memoryUsage().heapUsed / 1e6;
  };
  // Nested repeats: the native engine doesn't get these, so each has a program of its own
  const kept = Array.from({ length: 8000 }, (_, i) => new RegExp(`^(?:(?:a${i}|b)+c{1,60})+$`, "u"));
  const run = (from: number, to: number) => {
    for (const r of kept.slice(from, to)) matches(r, "a1bbccbbcc", new Effort(1e6));
  };
  run(0, 2000);
  const before = used();
  run(2000, 8000);
  const more = used() - before;
  assert.ok(more < 15, `${more.toFixed(1)} MB more for 6,000 patterns`);
  assert.equal(kept.length, 8000);
});
