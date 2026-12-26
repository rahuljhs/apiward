/** Milliseconds that this thread has used the processor. Unlike the time on a clock, it doesn't count waiting for the tests that run beside it. */
export const cpuTime = (): number => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};
