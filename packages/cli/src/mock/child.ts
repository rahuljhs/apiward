/** The process of one uploaded description. Whatever it does with memory or time ends with it. */
import { MemoryHost, type MockAnswer } from "@apiward/engine";
import { answerFrom, mountsOf, problem, type MockHead, type Mount } from "@apiward/mock";
import { loadApi, MockProblem } from "./load.ts";

export type ToChild =
  | { readonly load: { readonly name: string; readonly text: string; readonly seed: number; readonly invalidStatus: number; readonly strict?: boolean } }
  | { readonly id: number; readonly head: MockHead; readonly body: string };

export interface Loaded {
  readonly bases: readonly string[];
  readonly operations: number;
  /** What leads nowhere. */
  readonly problems: readonly string[];
}

export type FromChild = { readonly loaded: Loaded } | { readonly failed: string } | { readonly id: number; readonly answer: MockAnswer } | { readonly id: number; readonly error: string };

const send = (message: FromChild) => void process.send?.(message);
/** What the server keeps for each mock has to stay small. */
const MOST_PROBLEMS = 20;
const LONGEST_PROBLEM = 300;
const MOST_BASES = 20;
const LONGEST_BASE = 300;
/** Bytes. The server has the answer in memory until it is sent. */
const LARGEST_ANSWER = 10 * 1024 * 1024;
let mounts: readonly Mount[] = [];

const clip = (text: string) => (text.length > LONGEST_PROBLEM ? `${text.slice(0, LONGEST_PROBLEM)}…` : text);

async function load({ name, text, ...options }: Extract<ToChild, { load: unknown }>["load"]): Promise<void> {
  const file = `${name}.${/^\s*\{/.test(text) ? "json" : "yaml"}`;
  const uri = `mem:///${file}`;
  const short = (t: string) => t.replaceAll(uri, file);
  try {
    // The host has only this text: a $ref can't read files of the server
    const api = await loadApi({ id: name, entry: uri, status: "active" }, new MemoryHost({ [uri]: text }), options, "/");
    if (typeof api === "string") throw new MockProblem(api);
    const all = mountsOf([api]);
    mounts = all.filter((m) => m.base.length <= LONGEST_BASE).slice(0, MOST_BASES);
    if (mounts.length === 0) throw new MockProblem(`the paths of its servers are longer than ${LONGEST_BASE} characters`);
    const problems = api.mock.problems.slice(0, MOST_PROBLEMS).map((p) => clip(short(p.message)));
    if (api.mock.problems.length > MOST_PROBLEMS) problems.push(`and ${api.mock.problems.length - MOST_PROBLEMS} more such problems; apiward check shows them`);
    if (all.length > mounts.length) problems.push(`it has ${all.length} servers with different paths, and the mock is only at ${mounts.length} of them`);
    send({ loaded: { bases: mounts.map((m) => m.base), operations: api.mock.operations.length, problems } });
  } catch (err) {
    if (err instanceof RangeError) return send({ failed: "the description is nested too deeply" });
    if (!(err instanceof MockProblem)) throw err;
    send({ failed: clip(short(err.message)) });
  }
}

// One after the other: requests can come while the description is still being read
let last: Promise<void> = Promise.resolve();
process.on("message", (message: ToChild) => {
  last = last.then(async () => {
    if ("load" in message) return load(message.load);
    const { id, head, body } = message;
    try {
      const answer = await answerFrom(mounts, head, async () => body);
      const size = Buffer.byteLength(answer.body) + JSON.stringify([answer.headers, answer.issues ?? [], answer.warnings ?? []]).length;
      send({ id, answer: size <= LARGEST_ANSWER ? answer : problem(500, "INTERNAL_ERROR", "The mock can't answer", `the answer has more than ${LARGEST_ANSWER / 1024 / 1024} MB`) });
    } catch (err) {
      send({ id, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    }
  });
});
// Ctrl+C in a terminal goes to every process. The server decides when this one ends
process.on("SIGINT", () => undefined);
process.on("disconnect", () => process.exit());
