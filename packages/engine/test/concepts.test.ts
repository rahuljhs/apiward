import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  at,
  check,
  decodePointer,
  encodePointer,
  get,
  isString,
  MemoryHost,
  parseJson,
  type ApiGraph,
  type Concept,
  type Document,
  type FormatPack,
  type Rule,
  type TypeDef,
} from "../src/index.ts";

/**
 * A made-up format exercising ADR 0009's interface:
 * { "toy": "1", "shapes": { name: { kind: "circle"|"box", … } }, "defs": { … }, "ops": ["name"] }
 */
function toyPack(): FormatPack {
  const types: Record<string, TypeDef> = {
    Root: { properties: { defs: "DefMap", shapes: "ShapeMap" } },
    ShapeMap: { additionalProperties: "Shape", childConcepts: ["Type"] },
    DefMap: { additionalProperties: "Shape" },
    Shape: { select: { key: "kind", types: { circle: "Circle", box: "Box" } }, properties: { note: "Note" } },
    Circle: { properties: { radius: "Number", note: "Note", hidden: "Flag" } },
    Box: { properties: { parts: "PartMap", note: "Note" } },
    PartMap: { additionalProperties: "Shape", childConcepts: ["Field"] },
    Note: { concepts: ["Description"] },
    Number: {},
    Flag: { select: { types: { true: "Hidden" } } },
    Hidden: { concepts: ["Deprecation"] },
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
    types: () => ({ root: "Root", types }),
    refOf: (node) => {
      const r = get(node, "$ref");
      return isString(r) ? r.value : undefined;
    },
    compliance: () => [],
    // `ops` names shapes that are operations: a name-based concept, like GraphQL's root fields.
    *concepts(graph) {
      const doc = graph.entry;
      const ops = get(doc?.root, "ops");
      if (doc === undefined || ops?.kind !== "array") return;
      for (const item of ops.items) {
        if (!isString(item)) continue;
        const node = get(get(doc.root, "shapes"), item.value);
        if (node !== undefined) yield { concept: "Operation", doc, pointer: ["shapes", item.value], node, type: "Shape" };
      }
    },
    resolveName(graph, name) {
      const doc = graph.entry;
      const node = get(get(doc?.root, "shapes"), name);
      return doc && node ? { doc, node, pointer: ["shapes", name] } : undefined;
    },
  };
}

/** A rule that records every visit it gets, as "<key> <pointer>". */
function recorder(keys: string[], seen: string[], extra?: (ctx: Parameters<Rule["create"]>[0]) => void): Rule {
  return {
    meta: { id: "test/recorder", category: "design", severity: "warn", why: "", docs: "" },
    create: (ctx) => {
      extra?.(ctx);
      const visit: Record<string, (n: unknown, v: { pointer: readonly (string | number)[]; type: string; concept?: Concept }) => void> = {};
      for (const k of keys) visit[k] = (_n, v) => seen.push(`${k} ${encodePointer(v.pointer)} ${v.type}${v.concept ? ` ${v.concept}` : ""}`);
      return { visit };
    },
  };
}

const API = {
  toy: "1",
  // defs come first so defs/knob is walked as a plain Shape before a part reaches it via $ref.
  defs: { knob: { kind: "circle", radius: 1 } },
  shapes: {
    wheel: { kind: "circle", radius: 2, note: "round", hidden: true },
    crate: { kind: "box", parts: { lid: { kind: "box" }, knob: { $ref: "#/defs/knob" } } },
    blob: { kind: "unknown", note: "no kind match" },
    old: { kind: "circle", hidden: false },
  },
  ops: ["wheel", "missing"],
};

async function visits(keys: string[], extra?: (ctx: Parameters<Rule["create"]>[0]) => void) {
  const seen: string[] = [];
  await check([{ id: "toy", entry: "mem:///api.json" }], {
    host: new MemoryHost({ "mem:///api.json": JSON.stringify(API) }),
    packs: [toyPack()],
    rules: [recorder(keys, seen, extra)],
  });
  return seen.sort();
}

describe("format-pack interface (ADR 0009)", () => {
  it("select: the node's own key picks its type; unknown values keep the declared type", async () => {
    assert.deepEqual(await visits(["Circle", "Box", "Shape"]), [
      "Box /shapes/crate Box",
      "Box /shapes/crate/parts/lid Box",
      "Circle /defs/knob Circle",
      "Circle /shapes/old Circle",
      "Circle /shapes/wheel Circle",
      "Shape /shapes/blob Shape",
    ]);
  });

  it("select without key: a scalar's own value (only `true` is a Deprecation)", async () => {
    assert.deepEqual(await visits(["concept:Deprecation"]), ["concept:Deprecation /shapes/wheel/hidden Hidden Deprecation"]);
  });

  it("structural concepts from concepts and childConcepts, once per node, through $refs", async () => {
    assert.deepEqual(await visits(["concept:Type", "concept:Field", "concept:Description"]), [
      "concept:Description /shapes/blob/note Note Description",
      "concept:Description /shapes/wheel/note Note Description",
      "concept:Field /defs/knob Circle Field",
      "concept:Field /shapes/crate/parts/lid Box Field",
      "concept:Type /shapes/blob Shape Type",
      "concept:Type /shapes/crate Box Type",
      "concept:Type /shapes/old Circle Type",
      "concept:Type /shapes/wheel Circle Type",
    ]);
  });

  it("a node first reached without a concept still gets it on a later route", async () => {
    // defs/knob is walked as a plain Shape under `defs` first, then reached as a part (Field) via $ref.
    const seen = await visits(["Circle", "concept:Field"]);
    assert.equal(seen.filter((s) => s.startsWith("Circle /defs/knob")).length, 1, "type visitors fire once");
    assert.ok(seen.includes("concept:Field /defs/knob Circle Field"), seen.join("\n"));
  });

  it("computed concepts come from FormatPack.concepts; resolveName is on the context", async () => {
    let resolved: string | undefined;
    let missing: unknown = "unset";
    const seen = await visits(["concept:Operation"], (ctx) => {
      resolved = encodePointer(ctx.resolveName("crate")?.pointer ?? []);
      missing = ctx.resolveName("nope");
    });
    assert.deepEqual(seen, ["concept:Operation /shapes/wheel Shape Operation"]);
    assert.equal(resolved, "/shapes/crate");
    assert.equal(missing, undefined);
  });

  it("no concept visitors: no concept work, same visits as before", async () => {
    assert.deepEqual(await visits(["Box"]), ["Box /shapes/crate Box", "Box /shapes/crate/parts/lid Box"]);
  });
});
