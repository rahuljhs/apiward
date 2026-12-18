import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { classify, HostError, type Host } from "../../engine/src/index.ts";
import { graphqlPack, GRAPHQL_CHANGE_KINDS } from "../src/index.ts";
const host: Host = { async readText(uri) { try { return await readFile(new URL(uri), "utf8"); } catch { throw new HostError("not-found", uri); } } };
// Usage: node packages/format-graphql/bench/diff.ts <before.graphql> <after.graphql>
const [a, b] = process.argv.slice(2);
const t = performance.now();
const before = await graphqlPack.assembleFiles!([pathToFileURL(resolve(a)).href], host);
const after = await graphqlPack.assembleFiles!([pathToFileURL(resolve(b)).href], host);
const changes = graphqlPack.diff!.diff({ before, after, beforeVersion: "2025", afterVersion: "2025" });
console.log("diff ms", (performance.now() - t).toFixed(0), "changes", changes.length);
const byKind = new Map<string, number>(); const byClass = new Map<string, number>();
for (const c of changes) {
  const kind = GRAPHQL_CHANGE_KINDS.find((k) => k.id === c.kind)!;
  const cls = classify(kind, c.direction);
  byKind.set(`${c.kind} [${c.direction}] → ${cls}`, (byKind.get(`${c.kind} [${c.direction}] → ${cls}`) ?? 0) + 1);
  byClass.set(cls, (byClass.get(cls) ?? 0) + 1);
}
console.log(Object.fromEntries(byClass));
for (const [k, n] of [...byKind].sort((x, y) => y[1] - x[1])) console.log(String(n).padStart(5), k);
for (const kind of new Set(changes.map((c) => c.kind))) console.log("e.g.", changes.find((c) => c.kind === kind)!.message);
