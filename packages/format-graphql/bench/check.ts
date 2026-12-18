// Usage: node packages/format-graphql/bench/check.ts <schema.graphql>... (timing + first findings per file)
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { check, HostError, type Host } from "../../engine/src/index.ts";
import { graphqlPack } from "../src/index.ts";
const host: Host = { async readText(uri) { try { return await readFile(new URL(uri), "utf8"); } catch { throw new HostError("not-found", uri); } } };
for (const f of process.argv.slice(2)) {
  const t = performance.now();
  const r = await check([{ id: f.split("/").pop()!, files: [pathToFileURL(resolve(f)).href] }], { host, packs: [graphqlPack] });
  console.log(f.split("/").pop(), (performance.now() - t).toFixed(0) + "ms", r.issues.length, r.apis[0]?.toolErrors);
  for (const i of r.issues.slice(0, 15)) console.log("  ", i.ruleId, i.location.pointer, "|", i.message);
}
