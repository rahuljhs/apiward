/** For the tests with hostile input, `slow-input-*.test.ts`. They are several files, so that they run at the same time. */
import assert from "node:assert/strict";

/** Text built to make regular expressions backtrack. Each is read in about the time it takes to read it (code scanning alerts). */
export const MB = 1_000_000;
/** Milliseconds that this thread has used the processor. Unlike the time on a clock, it doesn't count waiting for the tests that run beside it. */
export const cpuTime = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};
export const quick = <T>(what: string, run: () => T, most = 1000): T => {
  const start = cpuTime();
  const result = run();
  const ms = cpuTime() - start;
  assert.ok(ms < most, `${what}: ${ms.toFixed(0)} ms`);
  return result;
};
