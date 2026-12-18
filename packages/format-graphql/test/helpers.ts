import { check, MemoryHost } from "@apiward/engine";
import { graphqlPack } from "../src/index.ts";

/** Check an API made of in-memory SDL files; returns [ruleId, file, pointer] triples and messages. */
export async function run(files: Record<string, string>) {
  const uris = Object.keys(files).map((f) => `mem:///${f}`);
  const host = new MemoryHost(Object.fromEntries(Object.entries(files).map(([f, t]) => [`mem:///${f}`, t])));
  const result = await check([{ id: "api", files: uris }], { host, packs: [graphqlPack] });
  return {
    result,
    issues: result.issues.map((i) => [i.ruleId, i.location.uri.replace("mem:///", ""), i.location.pointer]),
    messages: result.issues.map((i) => i.message),
  };
}

export const QUERY = "type Query { ok: Boolean }\n";
