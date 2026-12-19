/** Runs the engine off the main thread. Messages: { id, input, old? } → { id, ok, output | oldError | error }, and { id, fix } → { id, ok, edit? }. A fix is one of the latest output.
 * { id, fixAll: input } → { id, ok, all | error }. { id, upgrade: { input, apis, to } } → { id, ok, upgraded | error }. */
import { RULE_FUNCTIONS } from "@apiward/engine";
import { graphqlPack } from "@apiward/format-graphql";
import { openapiPack } from "@apiward/format-openapi";
import { fixEdit, fixEverything, prepareOld, run, upgradeEverything, type ApiSummary, type OldVersion, type PreparedOld, type RunInput, type RunOutput } from "./run.ts";

interface Request {
  readonly id: number;
  readonly input: RunInput;
  readonly version: string;
  /** Which old version to compare with. Its files come with the first request that names it. */
  readonly oldId?: number;
  readonly old?: OldVersion;
}

interface FixRequest {
  readonly id: number;
  readonly fix: { readonly issue: number; readonly fix: number };
}

interface UpgradeRequest {
  readonly id: number;
  readonly upgrade: { readonly input: RunInput; readonly apis: readonly ApiSummary[]; readonly to: string };
}

const scope = self as unknown as {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent<Request | FixRequest | UpgradeRequest | { readonly id: number; readonly fixAll: RunInput }>) => void) | null;
};

const packs = [openapiPack, graphqlPack];
let kept: { readonly id: number; readonly old: Promise<PreparedOld> } | undefined;

let latest: RunOutput | undefined;

scope.onmessage = async (event) => {
  if ("fix" in event.data) {
    const { id, fix } = event.data;
    const edit = latest && fixEdit(latest, fix.issue, fix.fix);
    return scope.postMessage({ id, ok: true, edit });
  }
  if ("fixAll" in event.data) {
    const { id, fixAll } = event.data;
    try {
      return scope.postMessage({ id, ok: true, all: await fixEverything(fixAll, packs) });
    } catch (err) {
      return scope.postMessage({ id, ok: false, error: String(err) });
    }
  }
  if ("upgrade" in event.data) {
    const { id, upgrade } = event.data;
    try {
      return scope.postMessage({ id, ok: true, upgraded: await upgradeEverything(upgrade.input, upgrade.apis, upgrade.to) });
    } catch (err) {
      return scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const { id, input, version, oldId, old } = event.data;
  if (oldId !== undefined && old !== undefined) kept = { id: oldId, old: prepareOld(old, packs) };
  const comparing = oldId !== undefined && kept?.id === oldId ? kept.old : undefined;
  let prepared: PreparedOld | undefined;
  let oldError: string | undefined;
  try {
    prepared = await comparing;
  } catch (err) {
    oldError = err instanceof Error ? err.message : String(err);
  }
  try {
    const output = await run(input, packs, version, prepared);
    latest = output;
    scope.postMessage({ id, ok: true, output, oldError });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  }
};

scope.postMessage({ ready: true, functions: Object.keys(RULE_FUNCTIONS) });
