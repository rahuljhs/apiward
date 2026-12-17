import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { get, parseJson, positionAt, toValue, type Diagnostic, type Document, type Node } from "../src/index.ts";

const URI = "mem:///t.json";

function parse(text: string): Document {
  const r = parseJson(text, URI);
  assert.ok(r.doc, `expected a document, got ${JSON.stringify(r.diagnostics)}`);
  return r.doc;
}

function fail(text: string): Diagnostic {
  const r = parseJson(text, URI);
  assert.equal(r.doc, undefined, "expected a syntax error");
  assert.equal(r.diagnostics.length, 1);
  const d = r.diagnostics[0] as Diagnostic;
  assert.equal(d.ruleId, "json/syntax");
  return d;
}

const slice = (text: string, n: Node) => text.slice(n.range.start, n.range.end);

describe("parseJson: values", () => {
  it("parses the same values as JSON.parse", () => {
    const text = '{"a":[1,-2.5e3,0,-0,true,false,null,"s\\u00e9\\n"],"b":{},"c":[]}';
    assert.deepEqual(toValue(parse(text).root), JSON.parse(text));
    assert.ok(Object.is(toValue(parseJson("-0", URI).doc!.root), -0));
  });

  it("accepts all RFC whitespace and a leading BOM", () => {
    assert.deepEqual(toValue(parse("\uFEFF \t\r\n{ \"a\" : 1 }\n").root), { a: 1 });
  });
});

describe("parseJson: ranges", () => {
  const text = '{\n  "name": "héllo 🙂",\n  "esc\\"key": [1, {"x": null}],\n  "n": -12.5e+2\n}';
  const doc = parse(text);

  it("covers brackets for objects and arrays", () => {
    assert.equal(slice(text, doc.root), text);
    const arr = get(doc.root, 'esc"key')!;
    assert.equal(slice(text, arr), '[1, {"x": null}]');
  });

  it("covers quotes for strings and keys, after multi-byte characters and escapes", () => {
    const root = doc.root;
    assert.equal(root.kind, "object");
    if (root.kind !== "object") return;
    const [name, esc, n] = root.entries;
    assert.equal(text.slice(name!.keyRange.start, name!.keyRange.end), '"name"');
    assert.equal(slice(text, name!.value), '"héllo 🙂"');
    assert.equal(text.slice(esc!.keyRange.start, esc!.keyRange.end), '"esc\\"key"');
    assert.equal(esc!.key, 'esc"key');
    assert.equal(slice(text, n!.value), "-12.5e+2");
    assert.equal(n!.key, "n");
  });

  it("maps offsets to 1-based line and column", () => {
    const root = doc.root;
    if (root.kind !== "object") return assert.fail();
    const n = root.entries[2]!;
    assert.deepEqual(positionAt(doc, n.keyRange.start), { line: 4, column: 3 });
    assert.deepEqual(positionAt(doc, n.value.range.start), { line: 4, column: 8 });
    assert.deepEqual(positionAt(doc, 0), { line: 1, column: 1 });
  });

  it("handles CRLF line endings", () => {
    const t = '{\r\n"a": 1,\r\n"b": 2\r\n}';
    const d = parse(t);
    const b = d.root.kind === "object" ? d.root.entries[1]! : assert.fail();
    assert.deepEqual(positionAt(d, b.keyRange.start), { line: 3, column: 1 });
  });
});

describe("parseJson: errors", () => {
  const cases: [string, string, number][] = [
    ['{"a": 1,}', "Trailing comma is not allowed in JSON", 7],
    ["[1, 2,]", "Trailing comma is not allowed in JSON", 5],
    ['{"a": 1 "b": 2}', "Expected ',' or '}' after property value", 8],
    ["[1 2]", "Expected ',' or ']' after array item", 3],
    ['{"a" 1}', "Expected ':' after property name", 5],
    ["{'a': 1}", "Property names must use double quotes, not single quotes", 1],
    ["{a: 1}", "Expected a property name in double quotes", 1],
    ["['a']", "Single quotes are not allowed in JSON; use double quotes", 1],
    ['{"a": 1} // note', "Unexpected '/' after the end of the JSON value", 9],
    ["[NaN]", "NaN and Infinity are not allowed in JSON", 1],
    ["[01]", "Leading zeros are not allowed in JSON numbers", 1],
    ["[1.]", "Expected a digit after the decimal point", 3],
    ["[1e]", "Expected a digit in the exponent", 3],
    ['["a\\x"]', "Invalid escape sequence '\\x'", 3],
    ['["a\nb"]', "Unterminated string: line breaks must be escaped as \\n", 3],
    ['["\\u12g4"]', "Invalid \\u escape: expected 4 hex digits", 2],
    ["[tru]", "Invalid literal: expected 'true'", 1],
    ['{"a": [1, 2}', "Expected ',' or ']' after array item", 11],
  ];
  for (const [text, message, start] of cases) {
    it(`${JSON.stringify(text)} → ${message}`, () => {
      const d = fail(text);
      assert.equal(d.message, message);
      assert.equal(d.start, start);
    });
  }

  it("reports unexpected end of file with what is missing", () => {
    assert.equal(fail('{"a": [1, 2').message, "Unexpected end of file: missing ']'");
    assert.equal(fail('{"a": 1').message, "Unexpected end of file: missing '}'");
    assert.equal(fail('{"a').message, "Unexpected end of file: unterminated string");
    assert.equal(fail('{"a": ').message, "Unexpected end of file: expected a value");
  });

  it("reports empty input plainly", () => {
    assert.equal(fail("").message, "The file is empty; expected a JSON value");
    assert.equal(fail(" \n\uFEFF").message, "Unexpected U+FEFF: expected a value");
    assert.equal(fail("\uFEFF  ").message, "The file is empty; expected a JSON value");
  });

  it("limits nesting depth without overflowing the stack", () => {
    const ok = "[".repeat(1000) + "]".repeat(1000);
    assert.ok(parseJson(ok, URI).doc);
    const d = fail("[".repeat(1001) + "]".repeat(1001));
    assert.equal(d.message, "Nesting deeper than 1000 levels");
    assert.equal(d.start, 1000);
    fail("[".repeat(100_000)); // must not throw RangeError
    fail('{"a":'.repeat(100_000));
  });
});

describe("parseJson: duplicate keys", () => {
  it("keeps all entries and reports each repeat at its key", () => {
    const text = '{"a": 1, "b": 2, "a": 3}';
    const r = parseJson(text, URI);
    assert.ok(r.doc);
    const root = r.doc.root;
    assert.equal(root.kind === "object" && root.entries.length, 3);
    assert.deepEqual(
      r.diagnostics.map((d) => [d.ruleId, d.message, text.slice(d.start, d.end)]),
      [["json/duplicate-key", 'Duplicate key "a"; most tools keep only the last one', '"a"']],
    );
  });

  it("detects duplicates in large objects too", () => {
    const keys = Array.from({ length: 50 }, (_, i) => `"k${i}": ${i}`);
    keys.push('"k7": 0', '"k49": 0');
    const r = parseJson(`{${keys.join(",")}}`, URI);
    assert.deepEqual(
      r.diagnostics.map((d) => d.message),
      ['Duplicate key "k7"; most tools keep only the last one', 'Duplicate key "k49"; most tools keep only the last one'],
    );
  });
});
