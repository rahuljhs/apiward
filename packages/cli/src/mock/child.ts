/** The process of one uploaded description. Whatever it does with memory or time ends with it. */
import { MemoryHost, type MockAnswer } from "@apiward/engine";
import { answerFrom, mountsOf, type MockHead, type Mount } from "@apiward/mock";
import { loadApi, MockProblem } from "./load.ts";

export type ToChild =
  | { readonly load: { readonly name: string; readonly text: string; readonly seed: number; readonly invalidStatus: number } }
  | { readonly id: number; readonly head: MockHead; readonly body: string };

export interface Loaded {
  readonly bases: readonly string[];
  readonly operations: number;
  /** What leads nowhere. */
  readonly problems: readonly string[];
}

export type FromChild = { readonly loaded: Loaded } | { readonly failed: string } | { readonly id: number; readonly answer: MockAnswer } | { readonly id: number; readonly error: string };

const send = (message: FromChild) => void process.send?.(message);
const MOST_PROBLEMS = 20;
let mounts: readonly Mount[] = [];

async function load({ name, text, seed, invalidStatus }: Extract<ToChild, { load: unknown }>["load"]): Promise<void> {
  const file = `${name}.${/^\s*\{/.test(text) ? "json" : "yaml"}`;
  const uri = `mem:///${file}`;
  const short = (t: string) => t.replaceAll(uri, file);
  try {
    // The host has only this text: a $ref can't read files of the server
    const api = await loadApi({ id: name, entry: uri, status: "active" }, new MemoryHost({ [uri]: text }), { seed, invalidStatus }, "/");
    if (typeof api === "string") throw new MockProblem(api);
    mounts = mountsOf([api]);
    const problems = api.mock.problems.slice(0, MOST_PROBLEMS).map((p) => short(p.message));
    send({ loaded: { bases: mounts.map((m) => m.base), operations: api.mock.operations.length, problems } });
  } catch (err) {
    if (err instanceof RangeError) return send({ failed: "the description is nested too deeply" });
    if (!(err instanceof MockProblem)) throw err;
    send({ failed: short(err.message) });
  }
}

// One after the other: requests can come while the description is still being read
let last: Promise<void> = Promise.resolve();
process.on("message", (message: ToChild) => {
  last = last.then(async () => {
    if ("load" in message) return load(message.load);
    const { id, head, body } = message;
    try {
      send({ id, answer: await answerFrom(mounts, head, async () => body) });
    } catch (err) {
      send({ id, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    }
  });
});
// Ctrl+C in a terminal goes to every process. The server decides when this one ends
process.on("SIGINT", () => undefined);
process.on("disconnect", () => process.exit());
