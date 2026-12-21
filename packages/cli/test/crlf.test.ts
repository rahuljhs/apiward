import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { check, diffApis, MemoryHost, type FormatPack } from "@apiward/engine";
import { loadGraph } from "../src/diff.ts";
import { packs } from "../src/runner.ts";

/** Git on Windows checks files out with CRLF. Every result must be where it is with LF. */

const ROOTS = ["../../web/samples", "../../format-openapi/test/fixtures"].map((p) => fileURLToPath(new URL(p, import.meta.url)));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(?:ya?ml|json|graphql)$/.test(name) ? [path] : [];
  });
const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n");

/** Every file of a folder in memory, with LF or CRLF. */
function host(dir: string, ending: (text: string) => string): MemoryHost {
  return new MemoryHost(new Map(files(dir).map((f) => [`mem:///${relative(dir, f).split(sep).join("/")}`, ending(readFileSync(f, "utf8"))])));
}

async function found(dir: string, entry: string, ending: (text: string) => string) {
  const pack = packs.find((p) => p.detect(entry, readFileSync(join(dir, entry), "utf8")) > 0.5) as FormatPack;
  const api = pack.assembleFiles !== undefined ? { id: "a", format: pack.id, files: [`mem:///${entry}`] } : { id: "a", format: pack.id, entry: `mem:///${entry}` };
  const result = await check([api], { host: host(dir, ending), packs, root: "mem:///", recommended: true });
  return result.issues.map((i) => `${i.location.uri}:${i.location.range.start.line}:${i.location.range.start.column}-${i.location.range.end.line}:${i.location.range.end.column} ${i.ruleId} ${i.message}`);
}

describe("files with CRLF", () => {
  for (const root of ROOTS) {
    for (const path of files(root)) {
      const text = readFileSync(path, "utf8");
      if (!/^\s*(?:\{[\s\S]*"(?:openapi|swagger)"|(?:openapi|swagger):)|\btype\s+Query\b/m.test(text)) continue;
      const dir = join(path, "..");
      const entry = relative(dir, path).split(sep).join("/");
      it(`${relative(join(root, "../.."), path).split(sep).join("/")}: the same results, at the same places`, async () => {
        const lf = await found(dir, entry, (t) => t);
        assert.deepEqual(await found(dir, entry, crlf), lf);
      });
    }
  }

  it("breaking changes are at the same places", async () => {
    const dir = fileURLToPath(new URL("../../web/samples/changes", import.meta.url));
    const pack = packs.find((p) => p.id === "openapi") as FormatPack;
    const changes = async (ending: (text: string) => string) => {
      const h = host(dir, ending);
      const [before, after] = [await loadGraph(pack, h, "mem:///old/bookshop-1.4.yaml", undefined), await loadGraph(pack, h, "mem:///new/bookshop-1.5.yaml", undefined)];
      return diffApis(before, after, pack, { root: "mem:///" }).changes.map((c) => `${c.kind} ${c.after?.start.line}:${c.after?.start.column} ${c.before?.start.line}:${c.before?.start.column} ${c.message}`);
    };
    const lf = await changes((t) => t);
    assert.ok(lf.length > 3);
    assert.deepEqual(await changes(crlf), lf);
  });
});
