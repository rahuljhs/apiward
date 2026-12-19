import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { get, parseJson, parseYaml, rewrite, type Document, type Node, type ObjectNode, type Plan, type PlanEntry } from "@apiward/engine";

const read = (text: string, uri = "file:///a.yaml"): Document => (uri.endsWith("json") ? parseJson : parseYaml)(text, uri).doc as Document;

/** Everything built anew, with changes to the objects that have a key. */
function rebuild(node: Node, change: (node: ObjectNode, entries: PlanEntry[]) => PlanEntry[] = (_, e) => e): Plan {
  if (node.kind === "scalar") return node;
  if (node.kind === "array") return { make: "array", like: node, items: node.items.map((v, index) => ({ value: rebuild(v, change), source: { array: node, index } })) };
  return { make: "object", like: node, entries: change(node, node.entries.map((e) => ({ key: e.key, value: rebuild(e.value, change), source: e }))) };
}

const YAML = `# top
a: &x   # note on it
  # before b
  b: 1 # after b
  c: |
    line
      more

  # before d
  d: "q"

# before f
f:
- one # c1
# before two
- k: v
  l: [1, 2]
- - nested
  - x
g: { z: 'hello', y: {a: 1} }
h: plain
  continued
i:
'k q': >+
  folded


# end
`;

describe("rewrite", () => {
  it("gives back the same text when nothing changes", () => {
    for (const [text, uri] of [
      [YAML, "file:///a.yaml"],
      [YAML.replaceAll("\n", "\r\n"), "file:///a.yaml"],
      ['{\n    "a": [\n        1,\n        {"b": null}\n    ],\n    "c": {}\n}\n', "file:///a.json"],
      ['{"a":[1,{"b":null}],"c":{}}', "file:///a.json"],
    ] as const) {
      const doc = read(text, uri);
      const { text: out, kept } = rewrite(doc, rebuild(doc.root));
      assert.equal(kept, true);
      assert.equal(out, text);
    }
  });

  it("keeps the comments of what stays, in a deeper place too", () => {
    const doc = read("a:\n  # about b\n  b: 1 # one\n  c:\n    - x # first\n    # second\n    - y\nd: 2\n");
    const a = doc.root.kind === "object" ? doc.root.entries[0] : undefined;
    const plan: Plan = { make: "object", like: doc.root, entries: [{ key: "top", value: { make: "object", entries: [{ key: "renamed", value: a?.value as Node, source: a }] } }] };
    assert.equal(rewrite(doc, plan).text, "top:\n  renamed:\n    # about b\n    b: 1 # one\n    c:\n      - x # first\n      # second\n      - y\n");
  });

  it("writes new values in the style of the place", () => {
    const add = (node: ObjectNode, entries: PlanEntry[]): PlanEntry[] => (get(node, "a") === undefined ? entries : [...entries, { key: "new", value: { make: "value", value: { list: ["x", { z: "yes" }] } } }]);
    const of = (text: string, uri?: string) => {
      const doc = read(text, uri);
      const r = rewrite(doc, rebuild(doc.root, add));
      assert.equal(r.kept, true);
      return r.text;
    };
    assert.equal(of("o:\n    a: 1\n"), 'o:\n    a: 1\n    new:\n      list:\n        - x\n        - z: "yes"\n');
    assert.equal(of("o: { a: 1 }\n"), 'o: { a: 1, new: { list: [x, { z: "yes" }] } }\n');
    assert.equal(of('{"o":{"a":1}}'), '{"o":{"a":1,"new":{"list":["x",{"z":"yes"}]}}}'); // JSON in a .yaml file
    assert.equal(of('{"o":{"a":1}}', "file:///a.json"), '{"o":{"a":1,"new":{"list":["x",{"z":"yes"}]}}}');
    assert.equal(of('{\n\t"a": 1\n}', "file:///a.json"), '{\n\t"a": 1,\n\t"new": {\n\t\t"list": [\n\t\t\t"x",\n\t\t\t{\n\t\t\t\t"z": "yes"\n\t\t\t}\n\t\t]\n\t}\n}');
  });

  it("keeps the quotes of a value that it replaces", () => {
    for (const q of ["", '"', "'"]) {
      const doc = read(`v: ${q}3.0.0${q} # version\n`);
      const plan = rebuild(doc.root, (_, [e]) => [{ ...(e as PlanEntry), value: { make: "value", value: "3.1.0" } }]);
      assert.equal(rewrite(doc, plan).text, `v: ${q}3.1.0${q} # version\n`);
    }
  });

  it("still has the right values when a style can't be kept", () => {
    const doc = read("a: &x { b: 1 }\nc: *x\n");
    const plan = rebuild(doc.root, (node, entries) => (get(node, "b") === undefined ? entries : [...entries, { key: "n", value: { make: "value", value: 2 } }]));
    const { text } = rewrite(doc, plan);
    const again = read(text);
    assert.equal((get(get(again.root, "a"), "n") as { value: unknown }).value, 2);
    assert.equal((get(get(again.root, "c"), "n") as { value: unknown }).value, 2);
  });
});
