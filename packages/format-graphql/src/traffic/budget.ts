/** Queries and answers can be made so that a small one takes very long. Work is limited by how long the texts are. */
export class TooLong extends Error {}

/** Extra steps for all requests to an API together. */
const EXTRA = 5_000_000;
const PER_CHARACTER = 10;
const PER_REQUEST = 2000;

export class Budget {
  private extra = EXTRA;
  private left = 0;
  private shared = 0;

  /** For one request. It can take half of what is left for all, so that it can't take it from the rest. */
  start(characters: number): void {
    this.left = PER_REQUEST + PER_CHARACTER * characters;
    this.shared = Math.floor(this.extra / 2);
  }

  /** For a message: a schema can have names and types that are very long, and each problem has them in it. */
  spendOn(message: string): void {
    this.spend(message.length >> 3);
  }

  spend(steps: number): void {
    this.left -= steps;
    if (this.left >= 0) return;
    this.shared += this.left;
    this.extra += this.left;
    this.left = 0;
    if (this.shared < 0) throw new TooLong();
  }
}
