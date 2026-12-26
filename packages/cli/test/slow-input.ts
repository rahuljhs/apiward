/** For the tests with hostile input, `slow-input-*.test.ts`. They are several files, so that they run at the same time. */
import assert from "node:assert/strict";

/** Text built to make regular expressions backtrack. Each is read in about the time it takes to read it (code scanning alerts). */
export const MB = 1_000_000;
export const quick = <T>(what: string, run: () => T, most = 1000): T => {
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  assert.ok(ms < most, `${what}: ${ms.toFixed(0)} ms`);
  return result;
};
