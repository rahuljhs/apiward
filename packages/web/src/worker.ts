/** Runs the engine off the main thread. Messages: { id, input } → { id, ok, output | error }. */
import { RULE_FUNCTIONS } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { run, type RunInput } from "./run.ts";

interface Request {
  readonly id: number;
  readonly input: RunInput;
  readonly version: string;
}

const scope = self as unknown as {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent<Request>) => void) | null;
};

scope.onmessage = async (event) => {
  const { id, input, version } = event.data;
  try {
    const output = await run(input, [openapiPack, graphqlPack], version);
    scope.postMessage({ id, ok: true, output });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
};

scope.postMessage({ ready: true, functions: Object.keys(RULE_FUNCTIONS) });
