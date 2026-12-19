import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost, parseYaml, toValue, type Change } from "@apiward/engine";
import { graphqlPack } from "../../format-graphql/src/index.ts";
import { openapiPack } from "../../format-openapi/src/index.ts";

/** An API split into several files must give the same changes, at the same places, as the same API in one file. */

const DIR = "file:///spec/";
type Files = Record<string, string>;
const value = (text: string) => JSON.parse(JSON.stringify(toValue(parseYaml(text, `${DIR}x.yaml`).doc!.root)));
const assemble = (files: Files) => openapiPack.assemble(`${DIR}api.json`, new MemoryHost(Object.fromEntries(Object.entries(files).map(([name, text]) => [DIR + name, text]))));
const compare = async (before: Files, after: Files) => {
  const result = diffApis(await assemble(before), await assemble(after), openapiPack);
  assert.deepEqual(result.toolErrors, []);
  return result.changes;
};

const SPEC = `openapi: 3.0.3
info: { title: t, version: "1" }
paths:
  /pets/{id}:
    get:
      operationId: getPet
      parameters:
        - $ref: "#/components/parameters/Page"
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          $ref: "#/components/responses/Pet"
    put:
      requestBody:
        $ref: "#/components/requestBodies/Pet"
      responses:
        "204": { description: done }
  /owners:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: "#/components/schemas/Owner" }
      responses:
        "204": { description: done }
components:
  parameters:
    Page: { name: page, in: query, schema: { type: integer, maximum: 100 } }
  requestBodies:
    Pet:
      content:
        application/json:
          schema: { $ref: "#/components/schemas/Pet" }
  responses:
    Pet:
      description: ok
      headers:
        X-Rate: { schema: { type: integer } }
      content:
        application/json:
          schema: { $ref: "#/components/schemas/Pet" }
  schemas:
    Base:
      type: object
      required: [id]
      properties:
        id: { type: string }
    Pet:
      allOf:
        - $ref: "#/components/schemas/Base"
        - type: object
          properties:
            size: { type: string, enum: [S, L] }
            owner: { $ref: "#/components/schemas/Owner" }
            parent: { $ref: "#/components/schemas/Pet" }
            payment:
              oneOf:
                - $ref: "#/components/schemas/Card"
                - $ref: "#/components/schemas/Bank"
              discriminator: { propertyName: kind, mapping: { card: "#/components/schemas/Card", bank: "#/components/schemas/Bank" } }
    Owner:
      type: object
      properties:
        name: { type: string }
        tags: { type: array, items: { type: string } }
    Card:
      type: object
      required: [kind]
      properties: { kind: { type: string }, number: { type: string } }
    Bank:
      type: object
      required: [kind]
      properties: { kind: { type: string }, iban: { type: string } }
`;

/**
 * - `files`: each path and component in a file of its own;
 * - `common`: all components in one other file;
 * - `keys`: all schemas as the top-level keys of another file;
 * - `back`: files that refer to the main file's components, which refer to their own files.
 */
const LAYOUTS = ["files", "common", "keys", "back"] as const;
type Layout = (typeof LAYOUTS)[number];

function split(spec: any, layout: Layout): Files {
  const out: Files = {};
  const put = (name: string, content: unknown) => {
    const up = name.includes("/") ? "../" : "./";
    const to = (target: string, fragment: string) => `${target === name ? "" : up + target}${fragment}`;
    const ref = (r: string): string => {
      const [, , kind, component] = r.split("/") as [string, string, string, string];
      if (layout === "files") return to(`${kind}/${component}.json`, "");
      if (layout === "common") return to("common.json", r);
      if (layout === "keys" && kind === "schemas") return to("schemas.json", `#/${component}`);
      return to("api.json", r);
    };
    const rewrite = (_: string, v: unknown) => (typeof v === "string" && v.startsWith("#/components/") ? ref(v) : v);
    out[name] = JSON.stringify(content, rewrite, 1);
  };
  const { components, ...api } = structuredClone(spec);
  if (layout === "files" || layout === "back") {
    Object.entries(api.paths).forEach(([path, item], i) => {
      put(`paths/${i}.json`, item);
      api.paths[path] = { $ref: `./paths/${i}.json` };
    });
  }
  if (layout === "files") for (const [kind, all] of Object.entries<any>(components)) for (const [name, c] of Object.entries(all)) put(`${kind}/${name}.json`, c);
  if (layout === "common") put("common.json", { components });
  if (layout === "keys") {
    put("schemas.json", components.schemas);
    api.components = { ...components, schemas: undefined };
  }
  if (layout === "back") {
    for (const [name, s] of Object.entries(components.schemas)) put(`schemas/${name}.json`, s);
    api.components = { ...components, schemas: Object.fromEntries(Object.keys(components.schemas).map((name) => [name, { $ref: `./schemas/${name}.json` }])) };
  }
  put("api.json", api);
  return out;
}

/** Where a place in a split file was in the one file. */
function inOneFile(spec: any, at: Change["after"]): string {
  if (at === undefined) return "";
  const name = at.uri.slice(DIR.length);
  if (name === "api.json" || name === "common.json") return at.pointer;
  if (name === "schemas.json") return `/components/schemas${at.pointer}`;
  const path = /^paths\/(\d+)/.exec(name)?.[1];
  if (path !== undefined) return `/paths/${(Object.keys(spec.paths)[Number(path)] as string).replaceAll("/", "~1")}${at.pointer}`;
  return `/components/${name.replace(".json", "")}${at.pointer}`;
}

const EDITS: [string, (s: any) => void][] = [
  ["an operation removed", (s) => delete s.paths["/pets/{id}"].put],
  ["an operationId changed", (s) => (s.paths["/pets/{id}"].get.operationId = "pet")],
  ["a parameter removed", (s) => s.paths["/pets/{id}"].get.parameters.shift()],
  ["a required parameter added", (s) => s.paths["/pets/{id}"].get.parameters.push({ name: "q", in: "query", required: true, schema: { type: "string" } })],
  ["a shared parameter required", (s) => (s.components.parameters.Page.required = true)],
  ["a shared parameter limited", (s) => (s.components.parameters.Page.schema.maximum = 50)],
  ["a shared body required", (s) => (s.components.requestBodies.Pet.required = true)],
  ["a response header removed", (s) => delete s.components.responses.Pet.headers],
  ["a media type renamed", (s) => (s.components.responses.Pet.content = { "application/xml": s.components.responses.Pet.content["application/json"] })],
  ["a property's type changed", (s) => (s.components.schemas.Owner.properties.name.type = "integer")],
  ["items changed", (s) => (s.components.schemas.Owner.properties.tags.items.maxLength = 5)],
  ["a required property removed", (s) => ((s.components.schemas.Base.properties = {}), delete s.components.schemas.Base.required)],
  ["a required property added", (s) => ((s.components.schemas.Pet.allOf[1].properties.age = { type: "integer" }), (s.components.schemas.Pet.allOf[1].required = ["age"]))],
  ["an enum value removed in allOf", (s) => s.components.schemas.Pet.allOf[1].properties.size.enum.pop()],
  ["a variant changed", (s) => (s.components.schemas.Card.properties.number.type = "integer")],
  ["both variants changed", (s) => ((s.components.schemas.Card.properties.number.type = "integer"), (s.components.schemas.Bank.properties.iban.maxLength = 34))],
  ["a schema can be null", (s) => (s.components.schemas.Owner.nullable = true)],
];

describe("an API split into files", () => {
  const spec = value(SPEC);
  const one = (s: unknown): Files => ({ "api.json": JSON.stringify(s, null, 1) });
  const kinds = (changes: readonly Change[]) => [...new Set(changes.map((c) => `${c.class} ${c.kind}`))].sort();
  const placed = (s: any, changes: readonly Change[]) => [...new Set(changes.map((c) => `${c.class} ${c.kind} ${inOneFile(spec, c.before)} ${inOneFile(s, c.after)}`))].sort();

  for (const layout of LAYOUTS) {
    it(`${layout}: splitting, joining and reformatting change nothing`, async () => {
      assert.deepEqual(await compare(one(spec), split(spec, layout)), []);
      assert.deepEqual(await compare(split(spec, layout), one(spec)), []);
      for (const other of LAYOUTS) assert.deepEqual(await compare(split(spec, layout), split(spec, other)), [], other);
    });
    for (const [name, edit] of EDITS) {
      it(`${layout}: ${name}`, async () => {
        const changed = structuredClone(spec);
        edit(changed);
        const expected = await compare(one(spec), one(changed));
        assert.ok(expected.length > 0);
        const after = split(changed, layout);
        const found = await compare(split(spec, layout), after);
        assert.deepEqual(placed(changed, found), placed(changed, expected));
        for (const c of found) {
          const key = c.after?.pointer.split("/").at(-1);
          const line = c.after && (after[c.after.uri.slice(DIR.length)] as string).split("\n")[c.after.start.line - 1];
          if (key && !/^\d+$/.test(key)) assert.ok(line?.includes(JSON.stringify(key.replaceAll("~1", "/"))), `${c.message}: ${line}`);
        }
        // Split and changed at once
        assert.deepEqual(kinds(await compare(one(spec), after)), kinds(expected));
      });
    }
  }
});

describe("a $ref that leads nowhere", () => {
  const files = split(value(SPEC), "files");
  const lose = (name: string, from: string) => {
    const text = files[name] as string;
    assert.ok(text.includes(`${from}.json`), `${name}: ${from}`);
    return { ...files, [name]: text.replace(`${from}.json`, `${from}X.json`) };
  };
  // file, the reference in it that is mistyped, and how often the part behind it is reached
  const cases: [string, string, string][] = [
    ["a path", "api.json", "paths/1"],
    ["a parameter", "paths/0.json", "parameters/Page"],
    ["a request body", "paths/0.json", "requestBodies/Pet"],
    ["a response", "paths/0.json", "responses/Pet"],
    ["a body's schema", "paths/1.json", "schemas/Owner"],
    ["a property's schema", "schemas/Pet.json", "schemas/Owner"],
    ["an allOf member", "schemas/Pet.json", "schemas/Base"],
  ];
  for (const [what, name, ref] of cases) {
    it(`${what}: breaking, once, at the $ref`, async () => {
      const broken = lose(name, ref);
      const changes = await compare(files, broken);
      assert.ok(changes.length > 0);
      for (const c of changes) {
        assert.equal(`${c.class} ${c.kind}`, "breaking reference-lost", c.message);
        assert.equal(c.after?.uri, DIR + name);
        const line = (broken[name] as string).split("\n")[(c.after?.start.line ?? 0) - 1];
        assert.ok(line?.includes(`${ref}X.json`), line);
      }
      // It was like that already, or is being repaired: not a change for clients
      assert.deepEqual(await compare(broken, broken), []);
      assert.deepEqual(await compare(broken, files), []);
    });
  }

  it("doesn't hide other changes", async () => {
    const broken = lose("paths/0.json", "parameters/Page");
    broken["schemas/Owner.json"] = (broken["schemas/Owner.json"] as string).replace(`"string"`, `"integer"`);
    const changes = await compare(files, broken);
    assert.deepEqual([...new Set(changes.map((c) => c.kind))].sort(), ["reference-lost", "type-changed"]);
  });

  it("a file that was renamed, with its references, is no change", async () => {
    const { "schemas/Owner.json": owner, ...rest } = files;
    const renamed = Object.fromEntries(Object.entries(rest).map(([name, text]) => [name, text.replaceAll("schemas/Owner.json", "schemas/Person.json")]));
    assert.deepEqual(await compare(files, { ...renamed, "schemas/Person.json": owner as string }), []);
  });
});

describe("a GraphQL schema split into files", () => {
  const parts = [
    `type Query {\n  pet(id: ID!): Pet\n  owners: [Owner!]!\n}\n`,
    `interface Node {\n  id: ID!\n}\n\ntype Pet implements Node {\n  id: ID!\n  size: Size\n}\n\nenum Size {\n  S\n  L\n}\n`,
    `type Owner implements Node {\n  id: ID!\n  name: String!\n}\n\nextend type Query {\n  owner(filter: Filter): Owner\n}\n\ninput Filter {\n  name: String\n}\n`,
  ];
  const graph = (texts: readonly string[]) => {
    const files = Object.fromEntries(texts.map((t, i) => [`${DIR}${i}.graphql`, t]));
    return graphqlPack.assembleFiles!(Object.keys(files), new MemoryHost(files));
  };
  const diff = async (before: readonly string[], after: readonly string[]) => {
    const r = diffApis(await graph(before), await graph(after), graphqlPack);
    assert.deepEqual(r.toolErrors, []);
    return r.changes;
  };

  it("splitting, joining and reordering change nothing", async () => {
    assert.deepEqual(await diff([parts.join("\n")], parts), []);
    assert.deepEqual(await diff(parts, [parts.join("\n")]), []);
    assert.deepEqual(await diff(parts, [...parts].reverse()), []);
  });

  const edits: [string, string, string][] = [
    ["breaking reference-widened", "  name: String!\n", "  name: String\n"],
    ["breaking reference-narrowed", "  name: String\n}", "  name: String!\n}"],
    ["breaking reference-changed", "owner(filter: Filter)", "owner(filter: String)"],
    ["risky enum-value-added", "  L\n", "  L\n  XL\n"],
    ["safe field-added", "  size: Size\n", "  size: Size\n  age: Int\n"],
    ["breaking argument-added-required", "pet(id: ID!)", "pet(id: ID!, at: Int!)"],
  ];
  for (const [expected, from, to] of edits) {
    it(`${expected}, in the right file`, async () => {
      const i = parts.findIndex((p) => p.includes(from));
      const part = parts[i] as string;
      const after = parts.map((p, n) => (n === i ? part.replace(from, to) : p));
      const changes = await diff(parts, after);
      assert.equal(changes[0] && `${changes[0].class} ${changes[0].kind}`, expected);
      assert.equal(changes[0]?.after?.uri, `${DIR}${i}.graphql`);
      const first = part.slice(0, part.indexOf(from)).split("\n").length + (to.split("\n").length > from.split("\n").length ? 1 : 0);
      assert.equal(changes[0]?.after?.start.line, first);
      const joined = await diff(parts, [after.join("\n")]);
      assert.deepEqual(joined.map((c) => c.kind), changes.map((c) => c.kind));
    });
  }
});
