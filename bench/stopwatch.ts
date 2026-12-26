/**
 * Adds up time by stage. A stage inside another one stops the clock of the outer one, so no time counts twice, and
 * what is outside all stages is `rest`. For one thing at a time: stages that overlap can't be told apart.
 */
export class Stopwatch {
  readonly ms: Record<string, number> = { rest: 0 };
  readonly #now: () => number;
  readonly #running: string[] = ["rest"];
  #since: number;

  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
    this.#since = now();
  }

  start(stage: string): void {
    this.lap();
    this.#running.push(stage);
  }

  stop(): void {
    this.lap();
    this.#running.pop();
  }

  /** Gives the time until now to the stage that is running. */
  lap(): void {
    const now = this.#now();
    const stage = this.#running.at(-1) ?? "rest";
    this.ms[stage] = (this.ms[stage] ?? 0) + now - this.#since;
    this.#since = now;
  }

  run<T>(stage: string, work: () => T): T {
    this.start(stage);
    try {
      return work();
    } finally {
      this.stop();
    }
  }

  async wait<T>(stage: string, work: () => Promise<T>): Promise<T> {
    this.start(stage);
    try {
      return await work();
    } finally {
      this.stop();
    }
  }
}

/** The one in the middle, or halfway between the two there. */
export function median(numbers: readonly number[]): number {
  const sorted = numbers.toSorted((a, b) => a - b);
  const half = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[half] as number) : ((sorted[half - 1] as number) + (sorted[half] as number)) / 2;
}
