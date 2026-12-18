import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { closest, editFor, parseJson, parseYaml, type FixChange } from "../src/index.ts";

/** The text after a change, or undefined when it can't be made. */
function edit(text: string, change: FixChange, uri = "file:///a.yaml"): string | undefined {
  const { doc } = (uri.endsWith(".json") ? parseJson : parseYaml)(text, uri);
  assert.ok(doc);
  const e = editFor(doc, change);
  return e && text.slice(0, e.start) + e.text + text.slice(e.end);
}

describe("fixes: YAML", () => {
  const param = { name: "id", in: "path", required: true, schema: { type: "string" } };
  const cases: [name: string, before: string, change: FixChange, after: string | undefined][] = [
    ["renames a key, keeping the comment", "a:\n  foo: 1 # why\n", { rename: "bar", at: ["a", "foo"] }, "a:\n  bar: 1 # why\n"],
    ["keeps the quotes of a key", "'foo': 1\n", { rename: "bar", at: ["foo"] }, "'bar': 1\n"],
    ["won't rename onto an existing key", "foo: 1\nbar: 2\n", { rename: "bar", at: ["foo"] }, undefined],
    ["keeps the quotes of a value", "a: 'x'\nb: \"y\"\n", { set: "it's", at: ["a"] }, "a: 'it''s'\nb: \"y\"\n"],
    ["quotes what YAML would read as something else", "v: 1.10\n", { set: "1.10", at: ["v"] }, 'v: "1.10"\n'],
    ["adds after the preferred key and its comment", "get:\n  tags: [a] # t\n  # about r\n  responses: {}\n", { add: "operationId", value: "getA", at: ["get"], after: ["tags"] }, "get:\n  tags: [a] # t\n  operationId: getA\n  # about r\n  responses: {}\n"],
    ["adds after a block of text", "get:\n  description: |\n    One.\n\n    Two.\n  responses: {}\n", { add: "security", value: [], at: ["get"], after: ["description"] }, "get:\n  description: |\n    One.\n\n    Two.\n  security: []\n  responses: {}\n"],
    ["adds at the end of a file without a last newline", "a: 1", { add: "b", value: true, at: [] }, "a: 1\nb: true"],
    ["writes nested values as a block", "get:\n  responses: {}\n", { add: "parameters", value: [param], at: ["get"] }, "get:\n  responses: {}\n  parameters:\n    - name: id\n      in: path\n      required: true\n      schema:\n        type: string\n"],
    ["adds inside a list item", "- name: a\n  in: path\n- name: b\n", { add: "required", value: true, at: [0], after: ["in"] }, "- name: a\n  in: path\n  required: true\n- name: b\n"],
    ["appends to an unindented list", "tags:\n- name: a\n  x: 1 # c\ninfo: {}\n", { append: { name: "b" }, at: ["tags"] }, "tags:\n- name: a\n  x: 1 # c\n- name: b\ninfo: {}\n"],
    ["appends to a list written on one line", "tags: [{ name: a }]\n", { append: { name: "b" }, at: ["tags"] }, "tags: [{ name: a }, { name: b }]\n"],
    ["adds to an object written on one line", "a: { b: 1 }\n", { add: "c", value: "x y", at: ["a"] }, "a: { b: 1, c: x y }\n"],
    ["adds to an empty object", "a: {}\n", { add: "c", value: 1, at: ["a"] }, "a: { c: 1 }\n"],
    ["keeps Windows line endings", "a: 1\r\nb: 2\r\n", { add: "c", value: 3, at: [], after: ["a"] }, "a: 1\r\nc: 3\r\nb: 2\r\n"],
    ["won't change a value that an alias shares", "a: &x { n: 1 }\nb: *x\n", { add: "m", value: 2, at: ["b"] }, undefined],
    ["won't touch something that isn't there", "a: 1\n", { set: 2, at: ["b"] }, undefined],
  ];
  for (const [name, before, change, after] of cases) it(name, () => assert.equal(edit(before, change), after));
});

describe("fixes: JSON", () => {
  const json = (text: string, change: FixChange) => edit(text, change, "file:///a.json");
  it("follows the indentation around it", () =>
    assert.equal(json('{\n    "a": 1\n}\n', { add: "b", value: [{ n: 1 }], at: [] }), '{\n    "a": 1,\n    "b": [\n        {\n            "n": 1\n        }\n    ]\n}\n'));
  it("keeps one line on one line", () => assert.equal(json('{"a": [1]}', { append: 2, at: ["a"] }), '{"a": [1, 2]}'));
  it("always quotes", () => assert.equal(json('{"foo": "x"}', { rename: "bar", at: ["foo"] }), '{"bar": "x"}'));
  it("fills an empty object", () => assert.equal(json('{"a": {}}', { add: "b", value: null, at: ["a"] }), '{"a": { "b": null }}'));
});

describe("suggestions", () => {
  const known = ["description", "deprecated", "operationId", "in", "get", "put", "query"];
  for (const [word, want] of [
    ["descriptio", ["description"]],
    ["desciprtion", ["description"]],
    ["operationID", ["operationId"]],
    ["qurey", ["query"]],
    ["gut", ["get", "put"]],
    ["x", []],
    ["banana", []],
    ["query", []],
  ] as const) it(`${word} → ${want.join(", ") || "nothing"}`, () => assert.deepEqual(closest(word, known), want));
});
