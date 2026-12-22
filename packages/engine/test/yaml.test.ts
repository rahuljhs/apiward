import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Node, ObjectNode, ScalarNode } from "../src/model.ts";
import { get, toValue } from "../src/model.ts";
import { parseYaml } from "../src/syntax/yaml/index.ts";

const URI = "file:///spec.yaml";

function parse(text: string): Node {
  const r = parseYaml(text, URI);
  assert.deepEqual(r.diagnostics, []);
  assert.ok(r.doc);
  return r.doc.root;
}

function scalar(node: Node | undefined): ScalarNode {
  assert.ok(node && node.kind === "scalar");
  return node;
}

function syntaxError(text: string): { message: string; start: number; end: number } {
  const r = parseYaml(text, URI);
  assert.equal(r.doc, undefined);
  assert.equal(r.diagnostics.length, 1);
  const d = r.diagnostics[0]!;
  assert.equal(d.ruleId, "yaml/syntax");
  assert.equal(d.uri, URI);
  return { message: d.message, start: d.start!, end: d.end! };
}

describe("parseYaml: ranges", () => {
  it("covers keys, values and collections", () => {
    const text = "info:\n  title: Pets\n  version: '1.0'\n";
    const root = parse(text) as ObjectNode;
    assert.deepEqual(root.range, { file: URI, start: 0, end: 36 });
    const info = root.entries[0]!;
    assert.deepEqual(info.keyRange, { file: URI, start: 0, end: 4 });
    assert.equal(text.slice(info.value.range.start, info.value.range.end), "title: Pets\n  version: '1.0'");
    const version = scalar(get(info.value, "version"));
    assert.equal(text.slice(version.range.start, version.range.end), "'1.0'");
    assert.equal(version.value, "1.0");
  });

  it("covers block scalars from the indicator to the last content line", () => {
    const text = "a: |\n  x\n  y\n\nb: >-\n  folded\n  text\n";
    const root = parse(text);
    const a = scalar(get(root, "a"));
    assert.equal(text.slice(a.range.start, a.range.end), "|\n  x\n  y");
    assert.equal(a.value, "x\ny\n");
    assert.equal(a.style, "literal");
    const b = scalar(get(root, "b"));
    assert.equal(text.slice(b.range.start, b.range.end), ">-\n  folded\n  text");
    assert.equal(b.value, "folded text");
    assert.equal(b.style, "folded");
  });

  it("covers flow collections and sequences", () => {
    const text = "- [a, b]\n- {c: d}\n";
    const root = parse(text);
    assert.equal(root.kind, "array");
    const [x, y] = root.items;
    assert.equal(text.slice(x!.range.start, x!.range.end), "[a, b]");
    assert.equal(text.slice(y!.range.start, y!.range.end), "{c: d}");
    assert.equal(text.slice(root.range.start, root.range.end), "- [a, b]\n- {c: d}");
  });

  it("uses UTF-16 offsets", () => {
    const text = "emoji: 😀\nnext: x\n";
    const root = parse(text) as ObjectNode;
    assert.equal(root.entries[1]!.keyRange.start, text.indexOf("next"));
  });
});

describe("parseYaml: scalars and keys", () => {
  it("keeps numeric and boolean keys as source text", () => {
    const root = parse("200:\n  description: OK\n0x10: a\ntrue: b\n1.0: c\n'q': d\n") as ObjectNode;
    assert.deepEqual(
      root.entries.map((e) => e.key),
      ["200", "0x10", "true", "1.0", "q"],
    );
  });

  it("sets style", () => {
    const root = parse("a: x\nb: 'x'\nc: \"x\"\nd: |\n  x\ne: >\n  x\n");
    assert.deepEqual(
      ["a", "b", "c", "d", "e"].map((k) => scalar(get(root, k)).style),
      ["plain", "single", "double", "literal", "folded"],
    );
  });

  it("resolves plain scalars with the YAML 1.2 core schema", () => {
    const root = parse(
      [
        "yes: yes",
        "no: no",
        "on: on",
        "ver: 3.10",
        "oct11: 0123",
        "oct: 0o17",
        "hex: 0x1F",
        "exp: 1e3",
        "inf: -.inf",
        "nul: ~",
        "Nul: Null",
        "empty:",
        "t: True",
        "f: FALSE",
        "time: 12:30",
        "q: '123'",
      ].join("\n"),
    );
    assert.deepEqual(toValue(root), {
      yes: "yes",
      no: "no",
      on: "on",
      ver: 3.1,
      oct11: 123,
      oct: 15,
      hex: 31,
      exp: 1000,
      inf: -Infinity,
      nul: null,
      Nul: null,
      empty: null,
      t: true,
      f: false,
      time: "12:30",
      q: "123",
    });
    assert.ok(Number.isNaN(scalar(parse(".nan")).value));
  });

  it("folds multi-line scalars and decodes escapes", () => {
    const root = parse('a: one\n  two\n\n  three\nb: "x\\ty\\u00e9\\\n  z"\nc: \'it\'\'s\'\n');
    assert.deepEqual(toValue(root), { a: "one two\nthree", b: "x\tyéz", c: "it's" });
  });

  it("honours block scalar chomping and indentation indicators", () => {
    const root = parse("a: |-\n  x\n\nb: |+\n  x\n\nc: |2\n   x\nd: >\n  a\n  b\n\n  c\n");
    assert.deepEqual(toValue(root), { a: "x", b: "x\n\n", c: " x\n", d: "a b\nc\n" });
  });

  it("honours core tags and reports unknown ones", () => {
    const r = parseYaml("a: !!str 1\nb: !!int '7'\nc: !custom x\n", URI);
    assert.ok(r.doc);
    assert.deepEqual(toValue(r.doc.root), { a: "1", b: 7, c: "x" });
    assert.deepEqual(
      r.diagnostics.map((d) => d.ruleId),
      ["yaml/unknown-tag"],
    );
  });
});

describe("parseYaml: structure", () => {
  it("reports duplicate keys and keeps both", () => {
    const text = "a: 1\nb: 2\na: 3\n";
    const r = parseYaml(text, URI);
    assert.ok(r.doc);
    assert.equal((r.doc.root as ObjectNode).entries.length, 3);
    assert.equal(r.diagnostics.length, 1);
    assert.equal(r.diagnostics[0]!.ruleId, "yaml/duplicate-key");
    assert.equal(r.diagnostics[0]!.start, 10);
    assert.equal(r.diagnostics[0]!.end, 11);
  });

  it("skips collection keys with yaml/complex-key", () => {
    const r = parseYaml("? [a]\n: 1\nb: 2\n", URI);
    assert.ok(r.doc);
    assert.deepEqual(toValue(r.doc.root), { b: 2 });
    assert.deepEqual(
      r.diagnostics.map((d) => d.ruleId),
      ["yaml/complex-key"],
    );
  });

  it("keeps the first of several documents", () => {
    const r = parseYaml("---\na: 1\n---\nb: 2\n", URI);
    assert.ok(r.doc);
    assert.deepEqual(toValue(r.doc.root), { a: 1 });
    assert.deepEqual(
      r.diagnostics.map((d) => d.ruleId),
      ["yaml/multiple-documents"],
    );
  });

  it("still checks later documents for syntax errors", () => {
    syntaxError("a: 1\n---\nb: [\n");
  });

  it("reads an empty document as null", () => {
    for (const text of ["", "# comment only\n", "---\n", "\ufeff"]) {
      assert.equal(scalar(parse(text)).value, null);
    }
  });

  it("accepts directives, explicit keys, indentless sequences and anchors on keys", () => {
    const root = parse("%YAML 1.2\n%TAG !e! tag:yaml.org,2002:\n---\n? a\n: !e!int 5\nlist:\n- x\n- y\n&k key: v\n...\n");
    assert.deepEqual(toValue(root), { a: 5, list: ["x", "y"], key: "v" });
  });

  it("handles CRLF line endings", () => {
    const text = "a: 1\r\nb: |\r\n  x\r\n  y\r\nc: 'p\r\n  q'\r\n";
    const root = parse(text);
    assert.deepEqual(toValue(root), { a: 1, b: "x\ny\n", c: "p q" });
    const c = scalar(get(root, "c"));
    assert.equal(text.slice(c.range.start, c.range.end), "'p\r\n  q'");
  });

  it("skips a BOM", () => {
    const root = parse("\ufeffa: 1\n") as ObjectNode;
    assert.deepEqual(toValue(root), { a: 1 });
    assert.equal(root.entries[0]!.keyRange.start, 1);
  });

  it("parses nesting up to 1000 levels and rejects deeper input without overflowing the stack", () => {
    assert.ok(parseYaml("[".repeat(999) + "]".repeat(999), URI).doc);
    assert.match(syntaxError("[".repeat(1001) + "]".repeat(1001)).message, /Nesting deeper than 1000/);
    assert.match(syntaxError("- ".repeat(5000) + "x\n").message, /Nesting deeper than 1000/);
    let deep = "";
    for (let i = 0; i < 2000; i++) deep += " ".repeat(i) + "k:\n";
    assert.match(syntaxError(deep).message, /Nesting deeper than 1000/);
  });
});

describe("parseYaml: aliases", () => {
  it("resolves an alias to the same node object as its anchor", () => {
    const root = parse("a: &x {k: v}\nb: *x\nc: [*x]\n");
    const a = get(root, "a");
    assert.ok(a);
    assert.equal(get(root, "b"), a);
    const c = get(root, "c");
    assert.ok(c && c.kind === "array");
    assert.equal(c.items[0], a);
  });

  it("uses an aliased scalar as a key", () => {
    assert.deepEqual(toValue(parse("- &k 200\n- {*k : ok}\n")), [200, { "200": "ok" }]);
  });

  it("rejects undefined aliases", () => {
    const e = syntaxError("a: *nope\n");
    assert.match(e.message, /alias \*nope/);
    assert.deepEqual([e.start, e.end], [3, 8]);
  });

  it("stops alias bombs", () => {
    // Too many aliases.
    const many = "a: &a x\nb: [" + Array.from({ length: 10_001 }, () => "*a").join(", ") + "]\n";
    let r = parseYaml(many, URI);
    assert.equal(r.doc, undefined);
    assert.equal(r.diagnostics[0]!.ruleId, "yaml/alias-limit");

    // Aliases nested too deeply (billion laughs shape).
    let deep = "a0: &a0 [lol]\n";
    for (let i = 1; i <= 65; i++) deep += `a${i}: &a${i} [*a${i - 1}, *a${i - 1}]\n`;
    r = parseYaml(deep, URI);
    assert.equal(r.doc, undefined);
    assert.equal(r.diagnostics[0]!.ruleId, "yaml/alias-limit");

    // Classic billion laughs: few aliases, shallow, but 10^9 nodes when expanded.
    let lol = "a0: &a0 lol\n";
    for (let i = 1; i <= 9; i++) lol += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(", ")}]\n`;
    r = parseYaml(lol, URI);
    assert.equal(r.doc, undefined);
    assert.equal(r.diagnostics[0]!.ruleId, "yaml/alias-limit");

    // 64 levels are fine.
    deep = "a0: &a0 [lol]\n";
    for (let i = 1; i <= 64; i++) deep += `a${i}: &a${i} [*a${i - 1}]\n`;
    assert.ok(parseYaml(deep, URI).doc);
  });
});

describe("parseYaml: syntax errors", () => {
  it("rejects tabs used for indentation", () => {
    const e = syntaxError("a:\n\tb: 1\n");
    assert.equal(e.message, "Tabs can't be used for indentation");
    assert.deepEqual([e.start, e.end], [4, 5]);
  });

  it("reports a missing ':' after a key", () => {
    const e = syntaxError("a: b\nc\nd: e\n");
    assert.equal(e.message, "Expected ':' after mapping key");
    assert.equal(e.start, 5);
  });

  it("reports unclosed quoted strings at the opening quote", () => {
    const e = syntaxError('a: "abc\n');
    assert.equal(e.message, "Unclosed double-quoted string");
    assert.deepEqual([e.start, e.end], [3, 4]);
    assert.equal(syntaxError("a: 'abc").message, "Unclosed single-quoted string");
  });

  it("reports unclosed flow collections and bad indentation", () => {
    assert.match(syntaxError("a: [1, 2\n").message, /missing '\]'/);
    assert.match(syntaxError("a:\n  b: 1\n c: 2\n").message, /indentation/);
    assert.match(syntaxError("a: b: c\n").message, /mapping value/);
    assert.match(syntaxError("a: 1\n- b\n").message, /sequence entry|indentation/);
  });
});

/** YAML as people write it: block style, plain keys and texts where they are safe, and texts of several lines as they are. */
function toYaml(value: unknown, indent = ""): string {
  const inner = `${indent}  `;
  const nested = (v: unknown) => typeof v === "object" && v !== null && Object.keys(v).length > 0;
  const plain = (s: string) => /^[A-Za-z][A-Za-z0-9 _/.-]*$/.test(s) && !s.endsWith(" ") && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(s);
  const scalar = (v: unknown): string => {
    if (typeof v !== "string") return JSON.stringify(v);
    if (plain(v)) return v;
    if (/^[^\s][^]*\n[^]*[^\s]\n?$/.test(v) && !/[^\n\x20-\x7e\xa0-\ud7ff]/.test(v)) return `|${v.endsWith("\n") ? "" : "-"}\n${v.replace(/\n$/, "").split("\n").map((l) => (l === "" ? "" : inner + l)).join("\n")}`;
    return /^[\x20-\x7e]*$/.test(v) && v.includes('"') ? `'${v.replaceAll("'", "''")}'` : JSON.stringify(v);
  };
  const after = (v: unknown) => (nested(v) ? `\n${toYaml(v, inner)}` : ` ${scalar(v)}`);
  if (Array.isArray(value)) return value.map((v) => `${indent}-${after(v)}`).join("\n");
  return Object.entries(value as object).map(([k, v]) => `${indent}${plain(k) ? k : JSON.stringify(k)}:${after(v)}`).join("\n");
}

describe("parseYaml: real-world round trip", () => {
  const files = { "the schema of OpenAPI 3.1": "../../format-openapi/src/schemas/oas-3.1.json", "the schema of the config": "../src/project/config-v1.json", "GitHub's API": "../../../bench/specs/github.json" };
  for (const [name, path] of Object.entries(files)) {
    const url = new URL(path, import.meta.url);
    // Only the large one is not in the repository
    it(`${name}, converted to YAML, reads back to the same value`, { skip: path.includes("/bench/") && !existsSync(url) && "run npm run bench:fetch" }, () => {
      const value = JSON.parse(readFileSync(url, "utf8")) as object;
      const r = parseYaml(`${toYaml(value)}\n`, "file:///converted.yaml");
      assert.deepEqual(r.diagnostics, []);
      assert.ok(r.doc);
      assert.deepEqual(toValue(r.doc.root), value);
    });
  }
});
