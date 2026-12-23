/** The mocks and the documentation of what was checked. */
import type { FormatPack } from "@apiward/engine";
import { openSession, type Session, type SessionApi } from "@apiward/docs";
import { hostFor, pathOf, uriOf, type ApiSummary, type RunInput } from "./run.ts";

/** `fetched` are the files that the check has already loaded. */
export async function prepareMocks(input: RunInput, apis: readonly ApiSummary[], packs: readonly FormatPack[], fetched: Readonly<Record<string, string>> = {}): Promise<Session> {
  const { host } = hostFor({ ...input, fetch: async (url) => {
    const text = fetched[url];
    if (text === undefined) throw new Error("not loaded"); // the check has said why
    return { ok: true, status: 200, text: async () => text };
  } });
  const out: SessionApi[] = [];
  for (const { id, format, entry } of apis) {
    const pack = packs.find((p) => p.id === format);
    if (pack?.mock === undefined || entry === undefined) continue;
    out.push({ id, pack, graph: await pack.assemble(input.url === undefined ? uriOf(entry) : entry, host) });
  }
  return openSession(out, pathOf);
}
