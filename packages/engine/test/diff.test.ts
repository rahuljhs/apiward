import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ApiGraph, FormatPack } from "../src/format.ts";
import { fromValue, type Document } from "../src/model.ts";
import {
  classify,
  deref,
  diffApis,
  diffExitCode,
  matchBy,
  PairGuard,
  PairMemo,
  renderChangelog,
  type ChangeCatalog,
  type ChangeKind,
  type RawChange,
} from "../src/diff/index.ts";

function doc(uri: string, value: unknown): Document {
  const text = JSON.stringify(value);
  return { uri, text, root: fromValue(value, uri) };
}

function graph(d: Document): ApiGraph {
  return { entry: d, documents: new Map([[d.uri, d]]), diagnostics: [], resolve: () => undefined };
}

/** A toy pack whose catalog reports whatever the test gives it. */
function toyPack(changes: (before: Document, after: Document) => RawChange[], kinds: ChangeKind[]): FormatPack {
  const diff: ChangeCatalog = { kinds, diff: ({ before, after }) => changes(before.entry as Document, after.entry as Document) };
  return {
    id: "toy",
    detect: () => 1,
    parse: () => ({ diagnostics: [] }),
    assemble: async () => graph(doc("mem:///x", {})),
    version: () => "1",
    supports: () => true,
    types: () => ({ root: "Root", types: {} }),
    refOf: () => undefined,
    compliance: () => [],
    diff,
  };
}

const KINDS: ChangeKind[] = [
  { id: "field-removed", classify: { input: "risky", output: "breaking" }, description: "d", why: "w" },
  { id: "field-added", classify: "safe", description: "d", why: "w" },
];

describe("diff helpers", () => {
  it("matchBy splits removed, added and matched, first key wins", () => {
    const m = matchBy(["a1", "b1", "b2"], ["b3", "c1"], (s) => s[0] as string);
    assert.deepEqual(m, { removed: ["a1"], added: ["c1"], matched: [["b1", "b3"]] });
  });

  it("classify: listed direction, else none → safe, else both, else breaking", () => {
    assert.equal(classify(KINDS[0] as ChangeKind, "input"), "risky");
    assert.equal(classify(KINDS[0] as ChangeKind, "none"), "safe", "unlisted none: carries no data, safe (ADR 0009 item 7)");
    assert.equal(classify({ ...(KINDS[0] as ChangeKind), classify: { none: "risky" } }, "none"), "risky", "listed none wins");
    assert.equal(classify({ ...(KINDS[0] as ChangeKind), classify: { both: "risky" } }, "output"), "risky", "input/output fall back to both");
    assert.equal(classify({ ...(KINDS[0] as ChangeKind), classify: { input: "safe" } }, "output"), "breaking", "then to breaking");
    assert.equal(classify({ ...(KINDS[0] as ChangeKind), classify: { both: "safe" } }, "none"), "safe");
  });

  it("PairGuard and PairMemo key on both nodes plus a tag", () => {
    const a = fromValue({});
    const b = fromValue({});
    const g = new PairGuard();
    assert.equal(g.enter(a, b, "in"), true);
    assert.equal(g.enter(a, b, "in"), false);
    assert.equal(g.enter(a, b, "out"), true);
    assert.equal(g.enter(b, a, "in"), true);
    const m = new PairMemo<number>();
    m.set(a, b, "x", 1);
    assert.equal(m.get(a, b, "x"), 1);
    assert.equal(m.get(b, a, "x"), undefined);
  });

  it("deref follows chains and stops on cycles", () => {
    const d = doc("mem:///d", { a: { ref: "b" }, b: { ref: "a" }, c: { ref: "z" } });
    const g: ApiGraph = {
      ...graph(d),
      resolve: (from, ref) => {
        const node = (from.root.kind === "object" && from.root.entries.find((e) => e.key === ref)?.value) || undefined;
        return node === undefined ? undefined : { doc: from, node, pointer: [ref] };
      },
    };
    const refOf = (n: Parameters<FormatPack["refOf"]>[0]) =>
      n.kind === "object" ? (n.entries.find((e) => e.key === "ref")?.value as { value?: string } | undefined)?.value : undefined;
    const start = { doc: d, pointer: ["a"], node: (d.root.kind === "object" && d.root.entries[0]?.value) as never };
    const end = deref(g, start, refOf); // a → b → a → … gives up after 64 hops
    assert.ok(end.pointer[0] === "a" || end.pointer[0] === "b");
    const c = { doc: d, pointer: ["c"], node: (d.root.kind === "object" && d.root.entries[2]?.value) as never };
    assert.deepEqual(deref(g, c, refOf).pointer, ["c"], "unresolvable ref stays put");
  });
});

describe("diffApis", () => {
  const before = doc("file:///repo/a.json", { x: 1 });
  const after = doc("file:///repo/b.json", { y: 2 });
  const raw = (b: Document, a: Document): RawChange[] => [
    { kind: "field-added", direction: "output", message: "y added", subject: "T.y", group: "T", after: { doc: a, pointer: ["y"], node: a.root } },
    { kind: "field-removed", direction: "output", message: "x removed", subject: "T.x", group: "T", before: { doc: b, pointer: ["x"], node: b.root } },
    { kind: "mystery", direction: "input", message: "something", subject: "T.z" },
  ];
  const pack = toyPack(raw, KINDS);

  it("classifies, sorts breaking first, locates relative to root and fails same-version breaks", () => {
    const r = diffApis(graph(before), graph(after), pack, { root: "file:///repo/" });
    assert.deepEqual(
      r.changes.map((c) => [c.class, c.kind, c.fails]),
      [
        ["breaking", "mystery", true],
        ["breaking", "field-removed", true],
        ["safe", "field-added", false],
      ],
    );
    assert.deepEqual(r.changes[1]?.before, { uri: "a.json", pointer: "/x", start: { line: 1, column: 1 } });
    assert.deepEqual(r.summary, { breaking: 2, risky: 0, safe: 1, acknowledged: 0, failing: 2 });
    assert.equal(diffExitCode(r), 2);
  });

  it("successor lineage and acknowledgements (exact, prefix, expired)", () => {
    assert.equal(diffExitCode(diffApis(graph(before), graph(after), pack, { lineage: "successor" })), 0);
    const r = diffApis(graph(before), graph(after), pack, {
      today: "2027-03-01",
      acknowledgements: [
        { kind: "field-removed", subject: "T.*", reason: "planned", owner: "@team" },
        { kind: "mystery", subject: "T.z", reason: "old", expires: "2027-02-01" },
      ],
    });
    assert.deepEqual(r.summary, { breaking: 2, risky: 0, safe: 1, acknowledged: 1, failing: 1 });
    assert.deepEqual(r.changes.find((c) => c.kind === "field-removed")?.acknowledged, { reason: "planned", owner: "@team" });
  });

  it("reports packs without a catalog and unreadable revisions as tool errors", () => {
    const { diff: _omit, ...noDiff } = pack;
    void _omit;
    assert.equal(diffExitCode(diffApis(graph(before), graph(after), noDiff)), 3);
    const broken: ApiGraph = { documents: new Map(), diagnostics: [], resolve: () => undefined };
    assert.deepEqual(diffApis(broken, graph(after), pack).toolErrors, ["the base revision could not be read"]);
  });

  it("renders a Markdown changelog and escapes message text", () => {
    const md = renderChangelog(diffApis(graph(before), graph(after), pack, { lineage: "successor" }), { includeSafe: false });
    assert.equal(
      md,
      [
        "2 breaking · 0 risky · 1 safe",
        "",
        "_This is a new API version (`supersedes`): breaking changes are reported but allowed._",
        "",
        "## Breaking changes (2)",
        "",
        "- something",
        "",
        "### `T`",
        "",
        "- x removed",
        "",
      ].join("\n"),
    );
    const none = toyPack(() => [], KINDS);
    assert.equal(renderChangelog(diffApis(graph(before), graph(after), none)), "No changes to the API contract.\n");
    const tricky = toyPack(() => [{ kind: "field-added", direction: "none", message: "a_b <c> *d*", subject: "s" }], KINDS);
    assert.match(renderChangelog(diffApis(graph(before), graph(after), tricky)), /- a\\_b \\<c\\> \\\*d\\\*/);
  });
});
