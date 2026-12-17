import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  at,
  check,
  decodePointer,
  exitCode,
  get,
  isString,
  MemoryHost,
  parseJson,
  type ApiGraph,
  type Document,
  type FormatPack,
  type Rule,
} from "../src/index.ts";

/** A tiny made-up format: { "toy": "1", "items": [ { "name": "…" } | { "$ref": "#/…" } ] } */
function toyPack(extraRules: Rule[] = []): FormatPack {
  const requireName: Rule = {
    meta: { id: "toy/item-name", category: "compliance", severity: "error", why: "Items need names.", docs: "", locked: true },
    create: (ctx) => ({
      visit: {
        Item: (node, visit) => {
          if (!isString(get(node, "name"))) ctx.report(visit, { message: "Item has no name" });
        },
      },
    }),
  };
  const refResolves: Rule = {
    meta: { id: "toy/ref-resolves", category: "compliance", severity: "error", why: "", docs: "" },
    create: (ctx) => ({
      visit: {},
      reference: (_node, ref, visit, target) => {
        if (target === undefined) ctx.report(visit, { message: `Cannot resolve ${ref}` });
      },
    }),
  };
  return {
    id: "toy",
    detect: (_uri, text) => (text.includes('"toy"') ? 1 : 0),
    parse: parseJson,
    async assemble(entryUri, host): Promise<ApiGraph> {
      const parsed = parseJson(await host.readText(entryUri), entryUri);
      const documents = new Map<string, Document>();
      if (parsed.doc) documents.set(entryUri, parsed.doc);
      return {
        ...(parsed.doc && { entry: parsed.doc }),
        documents,
        diagnostics: parsed.diagnostics,
        resolve(from, ref) {
          if (!ref.startsWith("#")) return undefined;
          const pointer = decodePointer(ref.slice(1));
          const node = pointer && at(from.root, pointer);
          return pointer && node ? { doc: from, node, pointer } : undefined;
        },
      };
    },
    version: (g) => {
      const v = get(g.entry?.root, "toy");
      return isString(v) ? v.value : undefined;
    },
    supports: (v) => v === "1",
    types: () => ({
      root: "Root",
      types: {
        Root: { properties: { items: "ItemList", defs: "Defs" } },
        ItemList: { items: "Item" },
        Defs: { additionalProperties: "Item" },
      },
    }),
    refOf: (node) => {
      const r = get(node, "$ref");
      return isString(r) ? r.value : undefined;
    },
    compliance: () => [requireName, refResolves, ...extraRules],
  };
}

const run = (json: unknown, rules: Rule[] = [], context?: string) =>
  check([{ id: "toy-api", entry: "mem:///api.json" }], {
    host: new MemoryHost({ "mem:///api.json": JSON.stringify(json) }),
    packs: [toyPack(rules)],
    ...(context && { context }),
  });

describe("engine walk", () => {
  it("visits typed nodes and reports with pointers", async () => {
    const result = await run({ toy: "1", items: [{ name: "a" }, {}] });
    assert.deepEqual(
      result.issues.map((i) => [i.ruleId, i.location.pointer, i.message]),
      [["toy/item-name", "/items/1", "Item has no name"]],
    );
    assert.equal(exitCode(result), 1);
  });

  it("follows references, reports at the target, and survives cycles", async () => {
    const result = await run({
      toy: "1",
      items: [{ $ref: "#/defs/a" }, { $ref: "#/defs/loop" }, { $ref: "#/nope" }],
      defs: { a: {}, loop: { $ref: "#/defs/loop" } },
    });
    assert.deepEqual(
      result.issues.map((i) => [i.ruleId, i.location.pointer]),
      // Sorted by source position: /items/2 comes before /defs/a in the file.
      [
        ["toy/ref-resolves", "/items/2"],
        ["toy/item-name", "/defs/a"],
      ],
    );
  });

  it("turns a crashing rule into an issue instead of aborting", async () => {
    const boom: Rule = {
      meta: { id: "toy/boom", category: "design", severity: "warn", why: "", docs: "" },
      create: () => ({
        visit: {
          Item: () => {
            throw new Error("kaput");
          },
        },
      }),
    };
    const result = await run({ toy: "1", items: [{ name: "a" }] }, [boom]);
    assert.ok(result.issues.some((i) => i.ruleId === "apiward/rule-crashed" && i.message.includes("kaput")));
  });

  it("applies per-context severity and skips rules that are off", async () => {
    const style: Rule = {
      meta: { id: "toy/style", category: "naming", severity: { dev: "off", ci: "warn" }, why: "", docs: "" },
      create: (ctx) => ({ visit: { Item: (_n, v) => ctx.report(v, { message: "style" }) } }),
    };
    const dev = await run({ toy: "1", items: [{ name: "a" }] }, [style], "dev");
    const ci = await run({ toy: "1", items: [{ name: "a" }] }, [style], "ci");
    assert.equal(dev.issues.length, 0);
    assert.deepEqual(ci.issues.map((i) => i.severity), ["warn"]);
    assert.equal(exitCode(ci), 0);
  });

  it("reports missing files and unknown formats as tool errors (exit 3)", async () => {
    const missing = await check([{ id: "x", entry: "mem:///missing.json" }], {
      host: new MemoryHost(),
      packs: [toyPack()],
    });
    assert.equal(exitCode(missing), 3);
    const unknown = await check([{ id: "x", entry: "mem:///a.json" }], {
      host: new MemoryHost({ "mem:///a.json": "{}" }),
      packs: [toyPack()],
    });
    assert.equal(exitCode(unknown), 3);
  });

  it("produces stable fingerprints that ignore line positions", async () => {
    const a = await run({ toy: "1", items: [{}] });
    const b = await run({ toy: "1", items: [{}], extra: "moves nothing that matters" });
    assert.equal(a.issues[0]?.fingerprint, b.issues[0]?.fingerprint);
  });
});
