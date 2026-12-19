import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, editFor, fixAll, likelyFix, MemoryHost, parseJson, parseYaml, safeFix, toValue, type Document, type Node } from "@apiward/engine";
import { graphqlPack } from "../../format-graphql/src/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";

/**
 * Put a mistake in a correct file and fix it. The file must then be exactly what it was, or still
 * have the mistake (when Apiward isn't sure), and nothing else may have changed.
 */

const SPEC = `openapi: 3.0.3
info:
  title: Pets   # a comment that stays
  version: "1.0"
  description: All about pets
  license: { name: MIT, url: "https://example.com/mit" }
servers:
  - url: https://example.com
tags:
  - name: pets
    description: Pets
security:
  - token: []
paths:
  /pets/{petId}:
    get:
      operationId: getPet
      summary: 'Get a pet'
      description: Returns one pet
      tags: [pets]
      parameters:
        # which one
        - name: petId
          in: path
          required: true
          description: The pet
          schema: { type: string }
        - $ref: "#/components/parameters/Page"
      responses:
        "200":
          description: The pet
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Pet"
        default:
          description: Something failed
  /owners/{ownerId}:
    get:
      operationId: getOwner
      summary: Get an owner
      description: Returns one owner
      tags: [pets]
      parameters:
        - $ref: '#/components/parameters/OwnerId'
      responses:
        "204":
          description: There is one
        default:
          description: Something failed
components:
  parameters:
    OwnerId:
      name: ownerId
      in: path
      required: true
      description: The owner
      schema:
        type: string
    Page:
      name: page
      in: query
      description: Which page
      schema:
        type: integer
        format: int32
        minimum: 1
  schemas:
    Pet:
      type: object
      description: A pet
      required: [name, status]
      properties:
        name:
          type: string
          maxLength: 20
        status:
          type: string
          enum: [available, sold]
        tags:
          type: array
          items: { type: string }
  securitySchemes:
    token:
      type: http
      scheme: bearer
`;

const WAYS: Record<string, (w: string) => string> = {
  "letters swapped": (w) => (w.length < 3 ? "" : `${w[0]}${w[2]}${w[1]}${w.slice(3)}`),
  "a letter left out": (w) => w.slice(0, -2) + w.slice(-1),
  "a letter typed twice": (w) => `${w[0]}${w}`,
  "another capital": (w) => (w[0] === w[0]?.toUpperCase() ? w[0]?.toLowerCase() : w[0]?.toUpperCase()) + w.slice(1),
  "a letter too many": (w) => `${w}s`,
};

interface Word {
  readonly start: number;
  readonly end: number;
  readonly word: string;
}

/** Every key and word of the file. */
function words(doc: Document): Word[] {
  const out: Word[] = [];
  const put = (range: { start: number; end: number }, value: string) => {
    const word = /[A-Za-z]\w*$/.exec(value)?.[0];
    const i = word === undefined ? -1 : doc.text.slice(range.start, range.end).lastIndexOf(word);
    if (word !== undefined && i !== -1) out.push({ start: range.start + i, end: range.start + i + word.length, word });
  };
  const walk = (n: Node): void => {
    if (n.kind === "array") n.items.forEach(walk);
    else if (n.kind === "scalar") void (typeof n.value === "string" && put(n.range, n.value));
    else for (const e of n.entries) (put(e.keyRange, e.key), walk(e.value));
  };
  walk(doc.root);
  return out;
}

const run = async (uri: string, text: string, pick: typeof safeFix) => {
  const gql = uri.endsWith(".graphql");
  const r = await fixAll(
    new MemoryHost({ [uri]: text }),
    (host) => check([gql ? { id: "a", files: [uri] } : { id: "a", entry: uri }], { host, packs: [gql ? graphqlPack : openapiPack], recommended: true, today: "2026-12-18" }),
    () => true,
    pick,
  );
  return { text: r.files[0]?.after ?? text, fixed: r.fixed.map((f) => f.title) };
};

const COMPONENTS = new Set(["OwnerId", "Page", "Pet", "token"]);

const json = (indent?: number) => JSON.stringify(toValue(parseYaml(SPEC, "file:///a.yaml").doc!.root), null, indent);
const STYLES: [string, string, string][] = [
  ["YAML", "file:///a.yaml", SPEC],
  ["YAML with Windows line endings", "file:///a.yaml", SPEC.replaceAll("\n", "\r\n")],
  ["JSON", "file:///a.json", json(2)],
  ["JSON on one line", "file:///a.json", json()],
];

describe("repairing one mistake restores the file", () => {
  for (const [style, uri, good] of STYLES) {
    for (const [way, change] of Object.entries(WAYS)) {
      it(`${style}: ${way}`, async () => {
        const all = words((uri.endsWith("json") ? parseJson : parseYaml)(good, uri).doc!);
        let restored = 0;
        for (const w of all) {
          const wrong = change(w.word);
          if (wrong === "" || wrong === w.word) continue;
          const bad = good.slice(0, w.start) + wrong + good.slice(w.end);
          const line = good.slice(0, w.start).split("\n").length;
          for (const [name, pick] of [["safe", safeFix], ["likely", likelyFix]] as const) {
            const r = await run(uri, bad, pick);
            // Not mistakes but other names: adding what now has no definition is fine, with "Fix all"
            if (name === "likely" && r.fixed.every((t) => /^Declare|^Add operationId/.test(t)) && r.fixed.length > 0 && !/^(?:name|in|parameters|operationId|tags|required)$/.test(w.word)) continue;
            // Clients never see a component's name: a reference may follow a misspelled one
            if (COMPONENTS.has(w.word) && r.text === good.replace(new RegExp(`\\b${w.word}\\b`, "g"), wrong)) continue;
            assert.ok(r.text === good || r.text === bad, `${name}, line ${line}: ${w.word} → ${wrong}, then: ${r.fixed.join("; ")}`);
            if (r.text === good) restored++;
          }
        }
        assert.ok(restored > all.length / 2, `only ${restored}`);
      });
    }
  }

  it("leaves correct files alone", async () => {
    for (const [, uri, good] of STYLES) assert.equal((await run(uri, good, likelyFix)).text, good);
  });

  it("several mistakes at once: every line is right, or as it was", async () => {
    const all = words(parseYaml(SPEC, "file:///a.yaml").doc!);
    const ways = Object.values(WAYS);
    for (let from = 0; from < 10; from++) {
      let bad = SPEC;
      all.filter((_, i) => i % 10 === from).reverse().forEach((w, i) => {
        const wrong = ways[(i + from) % ways.length]?.(w.word);
        if (wrong) bad = bad.slice(0, w.start) + wrong + bad.slice(w.end);
      });
      const r = await run("file:///a.yaml", bad, safeFix);
      const [good, was, now] = [SPEC, bad, r.text].map((t) => t.split("\n")) as [string[], string[], string[]];
      assert.equal(now.length, good.length, r.fixed.join("; "));
      now.forEach((l, i) => assert.ok(l === good[i] || l === was[i], `line ${i + 1}: ${l}`));
      assert.deepEqual((await run("file:///a.yaml", r.text, safeFix)).fixed, []);
    }
  });
});

describe("corrects a mistake, not what follows from it", () => {
  const cases: [string, string, string, RegExp][] = [
    ["a misspelled `required` isn't missing", "required: true", "requred: true", /^Rename to "required"$/],
    ["a misspelled `operationId` isn't missing", "operationId: getPet", "operatonId: getPet", /^Rename to "operationId"$/],
    ["a parameter with a misspelled place is declared", "in: path", "in: pathh", /^Change to "path"$/],
    ["misspelled `parameters` are declared", "parameters:\n        # which", "paramters:\n        # which", /^Rename to "parameters"$/],
    ["a tag with a misspelled `name` is declared", "- name: pets", "- nmae: pets", /^Rename to "name"$/],
    ["a misspelled $ref to a parameter is declared", "parameters/OwnerId'", "parameters/OwnrId'", /^Change to "#\/components\/parameters\/OwnerId"$/],
  ];
  for (const [name, from, to, title] of cases) {
    it(name, async () => {
      const r = await run("file:///a.yaml", SPEC.replace(from, to), likelyFix);
      assert.equal(r.fixed.length, 1, r.fixed.join("; "));
      assert.match(r.fixed[0] as string, title);
      assert.equal(r.text, SPEC);
    });
  }

  it("a parameter that can't be read may be the missing one: nothing is declared twice", async () => {
    for (const [from, to] of [["in: path", "i: path"], ["$ref: '#/components/parameters/OwnerId'", "$r: '#/components/parameters/OwnerId'"]] as const) {
      const bad = SPEC.replace(from, to);
      assert.equal((await run("file:///a.yaml", bad, likelyFix)).text, bad);
    }
  });

  it("what is really missing is added", async () => {
    const bad = SPEC.replace("          required: true\n", "");
    assert.equal((await run("file:///a.yaml", bad, safeFix)).text, SPEC);
  });

  it("a name in `required` isn't changed to match the property: that may be what is misspelled", async () => {
    const bad = SPEC.replace("        status:\n", "        sattus:\n");
    assert.equal((await run("file:///a.yaml", bad, likelyFix)).text, bad);
  });

  it("keeps a value without quotes that way", () => {
    const plain = (text: string) => editFor(parseYaml(text, "file:///a.yaml").doc!, { set: "urn:pet:name", at: ["a"] })?.text;
    assert.equal(plain("a: urn:pet:nmae\n"), "urn:pet:name");
    assert.equal(plain("a: 'urn:pet:nmae'\n"), "'urn:pet:name'");
  });
});

describe("GraphQL: the definition may be what is misspelled", () => {
  const schema = (defined: string, a: string, b: string) => `type Query {\n  a: ${a}\n  b: [${b}!]\n}\n\ntype ${defined} {\n  id: ID\n}\n`;
  const uri = "file:///a.graphql";
  it("several uses aren't changed to a name that nothing uses", async () => {
    const text = schema("Spceies", "Species", "Species");
    assert.deepEqual((await run(uri, text, likelyFix)).fixed, []);
  });
  it("nor is a capital taken away to match it", async () => {
    const text = schema("species", "Species", "ID");
    assert.equal((await run(uri, text, safeFix)).text, text);
    assert.equal((await run(uri, text, likelyFix)).text, text);
  });
  it("one use is corrected when others show the right name", async () => {
    assert.equal((await run(uri, schema("Species", "Species", "species"), safeFix)).text, schema("Species", "Species", "Species"));
  });
});
