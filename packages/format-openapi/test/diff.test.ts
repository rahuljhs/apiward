import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffApis, MemoryHost, renderChangelog, type DiffOptions } from "@apiward/engine";
import { openapiChangeCatalog } from "../src/diff/catalog.ts";
import { openapiPack } from "../src/index.ts";

const pack = { ...openapiPack, diff: openapiChangeCatalog };

type Spec = Record<string, unknown>;

/** A 3.0 spec with one GET /items/{id} operation; tweak it per test. */
function spec(patch: (s: Spec & { paths: Record<string, Record<string, Spec>>; components: { schemas: Record<string, Spec> } }) => void, version = "3.0.3"): string {
  const s = {
    openapi: version,
    info: { title: "T", version: "1" },
    paths: {
      "/items/{id}": {
        get: {
          operationId: "getItem",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } },
        },
        put: {
          operationId: "putItem",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } },
          responses: { "204": { description: "ok" } },
        },
      },
    },
    components: {
      schemas: {
        Item: {
          type: "object",
          required: ["name"],
          properties: {
            id: { type: "string", readOnly: true },
            name: { type: "string", maxLength: 50 },
            status: { type: "string", enum: ["open", "closed"] },
            tags: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  };
  patch(s as never);
  return JSON.stringify(s, null, 2);
}

async function diff(before: string, after: string, options?: DiffOptions) {
  const host = new MemoryHost({ "mem:///a/openapi.json": before, "mem:///b/openapi.json": after });
  const b = await pack.assemble("mem:///a/openapi.json", host);
  const a = await pack.assemble("mem:///b/openapi.json", host);
  const result = diffApis(b, a, pack, options);
  return { result, list: result.changes.map((c) => `${c.class} ${c.kind} ${c.subject}`) };
}

const item = (s: { components: { schemas: Record<string, Spec> } }) => s.components.schemas.Item as { properties: Record<string, Spec>; required: string[] } & Spec;

describe("openapi diff: operations and parameters", () => {
  it("no changes for identical specs", async () => {
    const s = spec(() => {});
    const { list } = await diff(s, s);
    assert.deepEqual(list, []);
  });

  it("operation removed and added; renamed path parameter is not a removal", async () => {
    const { list } = await diff(
      spec(() => {}),
      spec((s) => {
        const p = s.paths["/items/{id}"] as Record<string, Spec>;
        delete p.put;
        s.paths["/items/{itemId}"] = p;
        delete s.paths["/items/{id}"];
        (p.get as { parameters: Spec[] }).parameters[0] = { name: "itemId", in: "path", required: true, schema: { type: "string" } };
        s.paths["/health"] = { get: { responses: { "200": { description: "ok" } } } };
      }),
    );
    assert.deepEqual(list, [
      "breaking operation-removed PUT /items/{}",
      "safe operation-added GET /health",
      "safe path-parameter-renamed GET /items/{} path #0",
    ]);
  });

  it("required parameter added is breaking, optional is safe, became required is breaking", async () => {
    const { list } = await diff(
      spec((s) => {
        (s.paths["/items/{id}"]!.get as { parameters: Spec[] }).parameters.push({ name: "q", in: "query", schema: { type: "string" } });
      }),
      spec((s) => {
        const params = (s.paths["/items/{id}"]!.get as { parameters: Spec[] }).parameters;
        params.push({ name: "q", in: "query", required: true, schema: { type: "string" } });
        params.push({ name: "X-Trace", in: "header", schema: { type: "string" } });
        params.push({ name: "page", in: "query", required: true, schema: { type: "integer" } });
      }),
    );
    assert.deepEqual(list, [
      "breaking request-parameter-required-added GET /items/{} query page",
      "breaking request-parameter-became-required GET /items/{} query q",
      "safe request-parameter-added GET /items/{} header X-Trace",
    ]);
  });

  it("deprecation is safe; operationId change is risky", async () => {
    const { list } = await diff(
      spec(() => {}),
      spec((s) => {
        const get = s.paths["/items/{id}"]!.get as Spec;
        get.deprecated = true;
        get.operationId = "fetchItem";
      }),
    );
    assert.deepEqual(list, ["risky operation-id-changed GET /items/{}", "safe operation-deprecated GET /items/{}"]);
  });
});

describe("openapi diff: schemas by direction", () => {
  it("enum value removed breaks requests, not responses; added is risky for responses", async () => {
    const { list } = await diff(
      spec(() => {}),
      spec((s) => {
        item(s).properties.status = { type: "string", enum: ["open", "archived"] };
      }),
    );
    assert.deepEqual(list, [
      'breaking enum-value-removed PUT /items/{} request application/json status',
      'risky enum-value-added GET /items/{} response 200 application/json status',
      'safe enum-value-removed GET /items/{} response 200 application/json status',
      'safe enum-value-added PUT /items/{} request application/json status',
    ]);
  });

  it("maxLength tightened breaks requests; loosened breaks responses", async () => {
    const tight = await diff(spec(() => {}), spec((s) => void (item(s).properties.name!.maxLength = 20)));
    assert.deepEqual(tight.list, [
      "breaking constraint-tightened PUT /items/{} request application/json name",
      "safe constraint-tightened GET /items/{} response 200 application/json name",
    ]);
    const loose = await diff(spec(() => {}), spec((s) => void (item(s).properties.name!.maxLength = 80)));
    assert.deepEqual(loose.list, [
      "breaking constraint-loosened GET /items/{} response 200 application/json name",
      "safe constraint-loosened PUT /items/{} request application/json name",
    ]);
  });

  it("properties: removed, added required, became optional; readOnly ignored in requests", async () => {
    const { list, result } = await diff(
      spec(() => {}),
      spec((s) => {
        const it = item(s);
        delete it.properties.status;
        it.properties.color = { type: "string" };
        it.properties.code = { type: "string", readOnly: true };
        it.required = ["color", "code"];
      }),
    );
    assert.deepEqual(list, [
      "breaking property-became-optional GET /items/{} response 200 application/json name",
      "breaking required-property-added PUT /items/{} request application/json color",
      "risky optional-property-removed GET /items/{} response 200 application/json status",
      "risky optional-property-removed PUT /items/{} request application/json status",
      "safe required-property-added GET /items/{} response 200 application/json code",
      "safe required-property-added GET /items/{} response 200 application/json color",
      "safe property-became-optional PUT /items/{} request application/json name",
    ]);
    const added = result.changes.find((c) => c.kind === "required-property-added" && c.class === "breaking");
    assert.equal(added?.message, 'Request property "color" of PUT /items/{id} was added as required');
    assert.equal(added?.after?.pointer, "/components/schemas/Item/properties/color");
    assert.ok((added?.after?.start.line ?? 0) > 1);
  });

  it("type narrowed and widened, nullable added (3.0 nullable and 3.1 type arrays)", async () => {
    const r30 = await diff(
      spec(() => {}),
      spec((s) => {
        item(s).properties.name = { type: "string", maxLength: 50, nullable: true };
        item(s).properties.tags = { type: "array", items: { type: "integer" } };
      }),
    );
    assert.deepEqual(r30.list, [
      "breaking nullable-added GET /items/{} response 200 application/json name",
      "breaking type-changed GET /items/{} response 200 application/json tags/[]",
      "breaking type-changed PUT /items/{} request application/json tags/[]",
      "safe nullable-added PUT /items/{} request application/json name",
    ]);
    const r31 = await diff(
      spec(() => {}, "3.1.0"),
      spec((s) => void (item(s).properties.name = { type: ["string", "null"], maxLength: 50 }), "3.1.0"),
    );
    assert.deepEqual(r31.list, [
      "breaking nullable-added GET /items/{} response 200 application/json name",
      "safe nullable-added PUT /items/{} request application/json name",
    ]);
  });

  it("additionalProperties: false added breaks requests", async () => {
    const { list } = await diff(spec(() => {}), spec((s) => void (item(s).additionalProperties = false)));
    assert.deepEqual(list, [
      "breaking additional-properties-restricted PUT /items/{} request application/json",
      "safe additional-properties-restricted GET /items/{} response 200 application/json",
    ]);
  });

  it("oneOf: new variant breaks responses; moving an inline variant to a component is no change", async () => {
    const base = spec((s) => {
      item(s).properties.owner = { oneOf: [{ $ref: "#/components/schemas/User" }, { type: "object", properties: { team: { type: "string" } } }] };
      s.components.schemas.User = { type: "object", properties: { login: { type: "string" } } };
    });
    const moved = spec((s) => {
      item(s).properties.owner = { oneOf: [{ $ref: "#/components/schemas/User" }, { $ref: "#/components/schemas/Team" }] };
      s.components.schemas.User = { type: "object", properties: { login: { type: "string" } } };
      s.components.schemas.Team = { type: "object", properties: { team: { type: "string" } } };
    });
    assert.deepEqual((await diff(base, moved)).list, []);
    const added = spec((s) => {
      item(s).properties.owner = {
        oneOf: [{ $ref: "#/components/schemas/User" }, { type: "object", properties: { team: { type: "string" } } }, { $ref: "#/components/schemas/Bot" }],
      };
      s.components.schemas.User = { type: "object", properties: { login: { type: "string" } } };
      s.components.schemas.Bot = { type: "object" };
    });
    assert.deepEqual((await diff(base, added)).list, [
      "breaking variant-added GET /items/{} response 200 application/json owner",
      "safe variant-added PUT /items/{} request application/json owner",
    ]);
  });

  it("wrapping a schema in anyOf (an expandable field) is a variant change, not a rewrite", async () => {
    const { list, result } = await diff(
      spec((s) => void (item(s).properties.owner = { type: "string", maxLength: 50, nullable: true })),
      spec((s) => {
        item(s).properties.owner = { anyOf: [{ type: "string", maxLength: 50 }, { $ref: "#/components/schemas/User" }], nullable: true };
        s.components.schemas.User = { type: "object" };
      }),
    );
    assert.deepEqual(list, [
      "breaking variant-added GET /items/{} response 200 application/json owner",
      "safe variant-added PUT /items/{} request application/json owner",
    ]);
    assert.equal(result.changes[0]?.message, 'Response property "owner" of GET /items/{id} can now also be the anyOf "User"');
  });

  it("changes inside nested shared components are reported once for the API", async () => {
    const { list, result } = await diff(
      spec((s) => {
        item(s).properties.owner = { $ref: "#/components/schemas/User" };
        s.components.schemas.User = { type: "object", required: ["login"], properties: { login: { type: "string" } } };
        (s.paths["/items/{id}"]!.put as { responses: Record<string, Spec> }).responses["200"] = {
          description: "ok",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } },
        };
      }),
      spec((s) => {
        item(s).properties.owner = { $ref: "#/components/schemas/User" };
        s.components.schemas.User = { type: "object", properties: { login: { type: "string" } } };
        (s.paths["/items/{id}"]!.put as { responses: Record<string, Spec> }).responses["200"] = {
          description: "ok",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } },
        };
      }),
    );
    assert.deepEqual(list, [
      "breaking property-became-optional response schema User login",
      "safe property-became-optional request schema User login",
    ]);
    assert.equal(result.changes[0]?.message, 'Response property "login" of schema "User" became optional');
    assert.equal(result.changes[0]?.group, "schema User");
  });

  it("recursive schemas terminate and report once per operation", async () => {
    const tree = (extra: Spec) =>
      spec((s) => {
        s.components.schemas.Item = { type: "object", properties: { children: { type: "array", items: { $ref: "#/components/schemas/Item" } }, ...extra } };
      });
    const { list } = await diff(tree({}), tree({ name: { type: "string" } }));
    assert.deepEqual(list, [
      "safe optional-property-added GET /items/{} response 200 application/json name",
      "safe optional-property-added PUT /items/{} request application/json name",
    ]);
  });

  it("allOf members are merged: moving properties into allOf is no change", async () => {
    const { list } = await diff(
      spec(() => {}),
      spec((s) => {
        const it = item(s);
        s.components.schemas.Base = { type: "object", required: ["name"], properties: { id: it.properties.id, name: it.properties.name } };
        s.components.schemas.Item = {
          allOf: [{ $ref: "#/components/schemas/Base" }, { type: "object", properties: { status: it.properties.status, tags: it.properties.tags } }],
        };
      }),
    );
    assert.deepEqual(list, []);
  });
});

describe("openapi diff: responses, media types and security", () => {
  it("success response removed and media type removed are breaking; charset parameter is not a new media type", async () => {
    const { list } = await diff(
      spec((s) => {
        const put = s.paths["/items/{id}"]!.put as { responses: Record<string, Spec> };
        put.responses["200"] = { description: "ok", content: { "application/json": { schema: { type: "object" } }, "application/xml": { schema: { type: "object" } } } };
      }),
      spec((s) => {
        const put = s.paths["/items/{id}"]!.put as { responses: Record<string, Spec> };
        put.responses["200"] = { description: "ok", content: { "application/json; charset=utf-8": { schema: { type: "object" } } } };
        delete put.responses["204"];
      }),
    );
    assert.deepEqual(list, [
      "breaking media-type-removed PUT /items/{} response 200 application/xml",
      "breaking response-success-status-removed PUT /items/{} response 204",
      "risky media-type-parameters-changed PUT /items/{} response 200 application/json",
    ]);
  });

  it("security added is breaking; fewer scopes is safe; more scopes is breaking", async () => {
    const withScopes = (scopes: string[]) =>
      spec((s) => {
        (s.paths["/items/{id}"]!.get as Spec).security = [{ oauth: scopes }];
      });
    assert.deepEqual((await diff(spec(() => {}), withScopes(["read"]))).list.slice(0, 1), ["breaking security-added GET /items/{} security"]);
    assert.deepEqual((await diff(withScopes(["read", "admin"]), withScopes(["read"]))).list, ["safe security-scopes-reduced GET /items/{} security oauth"]);
    assert.deepEqual((await diff(withScopes(["read"]), withScopes(["read", "admin"]))).list, ["breaking security-scopes-added GET /items/{} security oauth"]);
  });

  it("follows refs across files", async () => {
    const host = new MemoryHost({
      "mem:///a/openapi.yaml": "openapi: 3.0.3\ninfo: {title: t, version: '1'}\npaths:\n  /x:\n    get:\n      responses:\n        '200':\n          description: ok\n          content:\n            application/json:\n              schema: {$ref: './schemas.yaml#/Thing'}\n",
      "mem:///a/schemas.yaml": "Thing:\n  type: object\n  required: [a]\n  properties:\n    a: {type: string}\n",
      "mem:///b/openapi.yaml": "openapi: 3.0.3\ninfo: {title: t, version: '1'}\npaths:\n  /x:\n    get:\n      responses:\n        '200':\n          description: ok\n          content:\n            application/json:\n              schema: {$ref: './schemas.yaml#/Thing'}\n",
      "mem:///b/schemas.yaml": "Thing:\n  type: object\n  properties:\n    b: {type: string}\n",
    });
    const result = diffApis(await pack.assemble("mem:///a/openapi.yaml", host), await pack.assemble("mem:///b/openapi.yaml", host), pack);
    assert.deepEqual(
      result.changes.map((c) => {
        const at = c.kind.endsWith("-added") ? c.after : c.before;
        return [c.class, c.kind, at?.uri, at?.start.line];
      }),
      [
        ["breaking", "required-property-removed", "mem:///a/schemas.yaml", 5],
        ["safe", "optional-property-added", "mem:///b/schemas.yaml", 4],
      ],
    );
  });
});

describe("openapi diff: policy and changelog", () => {
  it("successor lineage reports breaking changes without failing; acknowledgements apply until they expire", async () => {
    const before = spec(() => {});
    const after = spec((s) => void delete s.paths["/items/{id}"]!.put);
    const same = await diff(before, after);
    assert.equal(same.result.summary.failing, 1);
    const successor = await diff(before, after, { lineage: "successor" });
    assert.equal(successor.result.summary.breaking, 1);
    assert.equal(successor.result.summary.failing, 0);
    const ack = { kind: "operation-removed", subject: "PUT /items/{}", reason: "Moved to PATCH", expires: "2027-01-31" };
    const acked = await diff(before, after, { acknowledgements: [ack], today: "2027-01-01" });
    assert.equal(acked.result.summary.failing, 0);
    assert.equal(acked.result.changes[0]?.acknowledged?.reason, "Moved to PATCH");
    const expired = await diff(before, after, { acknowledgements: [ack], today: "2027-02-01" });
    assert.equal(expired.result.summary.failing, 1);
  });

  it("renders a changelog grouped by class and operation", async () => {
    const { result } = await diff(
      spec(() => {}),
      spec((s) => {
        delete s.paths["/items/{id}"]!.put;
        item(s).properties.color = { type: "string" };
      }),
    );
    assert.equal(
      renderChangelog(result, { title: "items" }),
      [
        "# items",
        "",
        "1 breaking · 0 risky · 1 safe",
        "",
        "## Breaking changes (1)",
        "",
        "### `PUT /items/{id}`",
        "",
        "- PUT /items/{id} was removed",
        "",
        "## Safe changes (1)",
        "",
        "### `GET /items/{id}`",
        "",
        '- Response property "color" of GET /items/{id} was added',
        "",
      ].join("\n"),
    );
  });
});

// Found by replaying the real histories of public APIs (scripts/history.ts).
describe("OpenAPI diff: cases from real API histories", () => {
  const ref = { $ref: "#/components/schemas/T" };
  /** The messages for POST /a with this request body, as "class kind". */
  const body = async (before: unknown, after: unknown, t: [unknown, unknown] = [{ type: "string" }, { type: "string" }]) => {
    const api = (schema: unknown, T: unknown) =>
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "T", version: "1" },
        paths: { "/a": { post: { requestBody: { content: { "application/json": { schema } } }, responses: { "200": { description: "ok" } } } } },
        components: { schemas: { T, Base: { type: "object", properties: { x: { type: ["string", "integer"] } } } } },
      });
    return (await diff(api(before, t[0]), api(after, t[1]))).result.changes.map((c) => `${c.class} ${c.kind}`);
  };

  it("variants that share a title are matched by content (OpenAI embeddings input)", async () => {
    const array = (items: unknown) => ({ title: "array", type: "array", items });
    const oneOf = [{ title: "string", type: "string" }, array({ type: "string" }), array({ type: "integer" }), array(array({ type: "integer" }))];
    assert.deepEqual(await body({ oneOf }, { oneOf }), []);
    assert.deepEqual(await body({ oneOf }, { oneOf: [...oneOf].reverse() }), []);
    assert.deepEqual(await body({ oneOf }, { oneOf: oneOf.filter((_, i) => i !== 2) }), ["breaking variant-removed"]);
  });

  it("an inline variant inserted first is one addition, not a change to all of them", async () => {
    const before = { oneOf: [{ type: "string" }, { type: "integer" }] };
    const after = { oneOf: [{ type: "boolean" }, ...before.oneOf] };
    assert.deepEqual((await body(before, after)).sort(), ["safe type-widened", "safe variant-added"]);
  });

  it("key order in a discriminator mapping doesn't matter; its content does (Adyen, Plaid)", async () => {
    const d = (mapping: object) => ({ oneOf: [ref], discriminator: { propertyName: "type", mapping } });
    assert.deepEqual(await body(d({ a: "A", b: "B" }), d({ b: "B", a: "A" })), []);
    assert.deepEqual(await body(d({ a: "A" }), d({ a: "B" })), ["risky discriminator-changed"]);
  });

  it("changes behind a $ref are found inside every schema keyword", async () => {
    const schemas: Record<string, unknown> = {
      prefixItems: [ref],
      patternProperties: { "^a": ref },
      contains: ref,
      propertyNames: ref,
      unevaluatedProperties: ref,
      unevaluatedItems: ref,
    };
    for (const [kw, value] of Object.entries(schemas)) {
      assert.deepEqual(await body({ [kw]: value }, { [kw]: value }, [{ type: "string" }, { type: "integer" }]), ["breaking type-changed"], kw);
    }
    for (const [kw, value] of Object.entries({ not: ref, if: ref, then: ref, else: ref, dependentSchemas: { a: ref } })) {
      assert.deepEqual(await body({ [kw]: value }, { [kw]: value }, [{ type: "string" }, { type: "integer" }]), ["breaking constraint-changed"], kw);
    }
  });

  it("a description inside a schema keyword isn't a contract change", async () => {
    for (const wrap of [(s: object) => ({ prefixItems: [s] }), (s: object) => ({ not: s }), (s: object) => ({ patternProperties: { "^a": s } })]) {
      assert.deepEqual(await body(wrap({ type: "string", description: "old" }), wrap({ type: "string", description: "new" })), []);
    }
  });

  it("a property defined by two allOf members is compared in both (Plaid InvestmentAccount)", async () => {
    const schema = { allOf: [{ $ref: "#/components/schemas/Base" }, { type: "object", properties: { x: ref } }] };
    assert.deepEqual(await body(schema, schema, [{ type: "string" }, { type: "integer" }]), ["breaking type-changed"]);
  });

  it("wrapping a $ref in allOf to annotate it is not a change (Plaid)", async () => {
    assert.deepEqual(await body({ type: "object", properties: { n: ref } }, { type: "object", properties: { n: { "x-hidden": true, allOf: [ref] } } }), []);
  });

  it("media types that differ only in parameters are separate (Kubernetes watch streams)", async () => {
    const api = (content: Record<string, unknown>) =>
      JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { "200": { description: "ok", content } } } } } });
    const json = { schema: { type: "object" } };
    const both = { "application/json": json, "application/json;stream=watch": json };
    const kinds = async (b: Record<string, unknown>, a: Record<string, unknown>) => (await diff(api(b), api(a))).result.changes.map((c) => c.kind);
    assert.deepEqual(await kinds(both, { "application/json;stream=watch": json, "application/json": json }), []);
    assert.deepEqual(await kinds(both, { "application/json": json }), ["media-type-removed"]);
    assert.deepEqual(await kinds(both, { ...both, "application/json;stream=watch": { schema: { type: "array" } } }), ["type-changed"]);
    assert.deepEqual(await kinds({ "application/json": json }, { "application/json; charset=utf-8": json }), ["media-type-parameters-changed"]);
  });
});

describe("OpenAPI diff: edits to a shared schema", () => {
  const op = (schema: unknown) => ({ get: { responses: { "200": { description: "ok", content: { "application/json": { schema } } } } } });
  const item = { $ref: "#/components/schemas/Item" };
  const api = (total: object, other: object = {}) =>
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "T", version: "1" },
      paths: { "/a": op(item), "/b": op(item), "/list": op({ type: "array", items: item }), "/other": op({ type: "object", properties: { total: { type: "number" }, ...other } }) },
      components: { schemas: { Item: { type: "object", properties: { total } } } },
    });
  const before = api({ type: "number" });
  const after = api({ type: "string" });
  const ack = (subject: string) => ({ kind: "type-changed", subject, reason: "planned" });

  it("is reported once, with the places that use the schema", async () => {
    const { result } = await diff(before, after);
    assert.equal(result.changes.length, 1);
    const [c] = result.changes;
    assert.equal(c?.message, 'Response property "total" of schema "Item" changed type from number to string');
    assert.equal(c?.subject, "response schema Item total");
    assert.deepEqual(c?.usedBy, ["GET /a", "GET /b", "other schemas"]);
    assert.equal(result.summary.failing, 1);
    assert.match(renderChangelog(result), /\(used by GET \/a, GET \/b, other schemas\)/);
  });

  it("acknowledging the schema covers every place", async () => {
    const { result } = await diff(before, after, { acknowledgements: [ack("response schema Item total")] });
    assert.equal(result.changes.length, 1);
    assert.equal(result.summary.failing, 0);
  });

  it("acknowledging one operation doesn't cover the others", async () => {
    for (const subject of ["GET /a response 200 application/json total", "GET /a *"]) {
      const { result } = await diff(before, after, { acknowledgements: [ack(subject)] });
      assert.equal(result.summary.failing, 1, subject);
      assert.equal(result.summary.acknowledged, 1, subject);
      assert.deepEqual(result.changes.find((c) => c.fails)?.usedBy, ["GET /b", "other schemas"], subject);
    }
  });

  it("a schema used in one place keeps the operation's name, and either subject acknowledges it", async () => {
    const one = (total: object) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/a": op(item) }, components: { schemas: { Item: { type: "object", properties: { total } } } } });
    const run = async (subject?: string) => (await diff(one({ type: "number" }), one({ type: "string" }), subject === undefined ? {} : { acknowledgements: [ack(subject)] })).result;
    assert.equal((await run()).changes[0]?.subject, "GET /a response 200 application/json total");
    assert.equal((await run("GET /a response 200 application/json total")).summary.failing, 0);
    assert.equal((await run("response schema Item total")).summary.failing, 0);
  });

  it("switching one operation to another schema is that operation's change", async () => {
    const two = (ref: string) =>
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "T", version: "1" },
        paths: { "/a": op({ $ref: `#/components/schemas/${ref}` }), "/b": op({ $ref: `#/components/schemas/${ref}` }) },
        components: { schemas: { X: { type: "object", properties: { total: { type: "number" } } }, Y: { type: "object", properties: { total: { type: "string" } } } } },
      });
    const { result } = await diff(two("X"), two("Y"));
    assert.deepEqual(result.changes.map((c) => c.group).sort(), ["GET /a", "GET /b"]);
  });
});

describe("openapi diff: how the fields of a form are written", () => {
  const form = (type: string, encoding?: Spec, version?: string) =>
    spec((s) => {
      (s.paths["/items/{id}"]!.put!.requestBody as Spec) = {
        content: {
          [type]: {
            schema: { allOf: [{ properties: { tags: { type: "array", items: { type: "string" } } } }, { properties: { owner: { type: "object" }, photo: { type: "string", format: "binary" }, name: { type: "string" } } }] },
            ...(encoding && { encoding }),
          },
        },
      };
    }, version);
  const URLENCODED = "application/x-www-form-urlencoded";
  const MULTIPART = "multipart/form-data";
  const messages = async (type: string, a?: Spec, b?: Spec) => (await diff(form(type, a), form(type, b))).result.changes.map((c) => `${c.class} ${c.kind}: ${c.message.replace(" of PUT /items/{id}", "")}`);

  it("compares what is sent, not the words for it", async () => {
    const list = ['breaking form-field-style-changed: Form field "tags" is now sent as `tags=a,b` instead of `tags=a&tags=b`'];
    for (const type of [URLENCODED, MULTIPART]) {
      assert.deepEqual(await messages(type, undefined, { tags: { explode: false } }), list);
      for (const same of [{ tags: { explode: true } }, { tags: { style: "form" } }, { tags: { style: "pipeDelimited", explode: true } }, { name: { style: "form", explode: false } }]) assert.deepEqual(await messages(type, undefined, same), []);
    }
    assert.deepEqual(await messages(URLENCODED, { tags: { explode: false } }, { tags: { style: "pipeDelimited" } }), ['breaking form-field-style-changed: Form field "tags" is now sent as `tags=a|b` instead of `tags=a,b`']);
  });

  it("knows that objects are JSON unless the encoding says otherwise", async () => {
    const deep = { owner: { style: "deepObject", explode: true } };
    assert.deepEqual(await messages(URLENCODED, deep, undefined), ['breaking form-field-style-changed: Form field "owner" is now sent as application/json instead of `owner[x]=1&owner[y]=2`']);
    assert.deepEqual(await messages(URLENCODED, deep, { owner: { style: "deepObject" } }), []);
    assert.deepEqual(await messages(MULTIPART, undefined, { owner: { contentType: "application/json; charset=utf-8" } }), []);
  });

  it("compares the media types of a field", async () => {
    const photo = (contentType: string) => ({ photo: { contentType } });
    assert.deepEqual(await messages(MULTIPART, photo("image/png, image/jpeg"), photo("image/png")), ['breaking media-type-removed: Media type image/jpeg was removed from form field "photo"']);
    assert.deepEqual(await messages(MULTIPART, photo("image/png"), photo("image/*")), ['safe media-type-added: Media type image/* was added to form field "photo"']);
    assert.deepEqual(await messages(MULTIPART, undefined, photo("image/png")), []);
  });

  it("points to the encoding, and leaves other media types alone", async () => {
    const after = form(URLENCODED, { tags: { explode: false } });
    const [change] = (await diff(form(URLENCODED), after)).result.changes;
    assert.match(after.split("\n")[(change?.after?.start.line ?? 1) - 1] ?? "", /"tags": \{/);
    assert.deepEqual(await messages("application/json", undefined, { tags: { explode: false } }), []);
  });
});

describe("schemas with many parts", () => {
  const compare = async (make: (last: string) => Record<string, unknown>) => {
    const of = async (last: string) => {
      const schemas = make(last);
      const text = JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } } } } } } }, components: { schemas } });
      return openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": text }));
    };
    const { changes, toolErrors } = diffApis(await of("string"), await of("integer"), pack);
    return toolErrors.length > 0 ? toolErrors : changes.map((c) => c.kind);
  };
  const ref = (i: number) => ({ $ref: `#/components/schemas/S${i}` });
  const chain = (n: number, link: (i: number) => object) => (last: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`S${i}`, i < n - 1 ? link(i + 1) : { type: "object", properties: { x: { type: last } } }]));

  it("finds a change behind any number of references", async () => {
    assert.deepEqual(await compare(chain(300, ref)), ["type-changed"]);
    assert.deepEqual(await compare(chain(300, (i) => ({ allOf: [ref(i)] }))), ["type-changed"]);
  });

  it("finds a change in any allOf member", async () => {
    assert.deepEqual(await compare((last) => ({ S0: { allOf: Array.from({ length: 100 }, (_, i) => ({ type: "object", properties: { [`p${i}`]: { type: i === 99 ? last : "string" } } })) } })), ["type-changed"]);
  });

  it("reads a schema that is shared by many paths once", async () => {
    assert.deepEqual(await compare(chain(60, (i) => ({ allOf: [ref(i), ref(i)] }))), ["type-changed"]);
  });

  it("says so when there is too much to compare", async () => {
    assert.match(String(await compare(chain(3000, (i) => ({ allOf: [ref(i)] })))), /^the schema at a\.json#\/.* has more than 2000 parts/);
  });

  it("ends on references in a circle", async () => {
    assert.deepEqual(await compare(() => ({ S0: ref(1), S1: ref(0) })), []);
    assert.deepEqual(await compare(() => ({ S0: { allOf: [ref(1)] }, S1: { allOf: [ref(0)] } })), []);
  });
});

it("Swagger 2.0: finds a change behind any number of references", async () => {
  const of = async (last: string) => {
    const definitions = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`S${i}`, i < 99 ? { $ref: `#/definitions/S${i + 1}` } : { type: last }]));
    const parameters = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`P${i}`, i < 99 ? { $ref: `#/parameters/P${i + 1}` } : { name: "q", in: "query", type: last }]));
    const text = JSON.stringify({ swagger: "2.0", info: { title: "T", version: "1" }, paths: { "/a": { get: { parameters: [{ $ref: "#/parameters/P0" }], responses: { 200: { description: "ok", schema: { $ref: "#/definitions/S0" } } } } } }, parameters, definitions });
    return openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": text }));
  };
  const { changes, toolErrors } = diffApis(await of("string"), await of("integer"), pack);
  assert.deepEqual([toolErrors, changes.length], [[], 2]);
});

it("compares many operations whose variants lead to the same schemas", async () => {
  const many = 150;
  const of = (last: string) => {
    const ref = (i: number) => ({ $ref: `#/components/schemas/S${i % many}` });
    const schemas = Object.fromEntries(Array.from({ length: many }, (_, i) => [`S${i}`, { type: "object", properties: Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`p${k}`, ref(i * 8 + k + 1)])) }]));
    const oneOf = (n: number) => [0, 1, 2].map((v) => ({ type: "object", properties: { [`v${v}`]: { type: "string" }, x: ref(n + v) } }));
    const response = (schema: object) => ({ get: { responses: { 200: { description: "ok", content: { "application/json": { schema } } } } } });
    const paths = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p${i}`, response({ oneOf: oneOf(i) })]));
    const text = JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { ...paths, "/z": response({ type: last }) }, components: { schemas } });
    return openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": text }));
  };
  const { changes, toolErrors } = diffApis(await of("string"), await of("integer"), pack);
  assert.deepEqual([toolErrors, changes.map((c) => c.kind)], [[], ["type-changed"]]);
});

it("compares hundreds of schemas that extend the same large union", async () => {
  const api = (description: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1", description }, components: { schemas: { Ev: { oneOf: Array.from({ length: 500 }, (_, i) => ({ type: "object", properties: { kind: { const: `k${i}` } } })) } } },
    paths: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`/p${i}`, { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: { title: String(i), type: "object", allOf: [{ $ref: "#/components/schemas/Ev" }] } } } } } } }])) });
  const of = (text: string) => openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": text }));
  const { changes, toolErrors } = diffApis(await of(api("A")), await of(api("B")), openapiPack);
  assert.deepEqual([changes, toolErrors], [[], []]);
});

it("reports one change in a large schema for each of thousands of operations, and the same as without sharing", async () => {
  const api = (type: string, shared: boolean) => {
    const E = { type: "object", properties: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p${i}`, i === 7 ? { type: "object", properties: { deep: { type } } } : { type: "string" }])) };
    const n = shared ? 2000 : 3;
    return JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, components: { schemas: { E } }, paths: Object.fromEntries(Array.from({ length: n }, (_, i) => [`/p${i}`, { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: shared ? { $ref: "#/components/schemas/E" } : E } } } } } }])) });
  };
  const run = async (shared: boolean) => {
    const of = (type: string) => openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": api(type, shared) }));
    const { changes, toolErrors } = diffApis(await of("string"), await of("integer"), openapiPack);
    assert.deepEqual(toolErrors, []);
    return changes;
  };
  const alone = await run(false);
  assert.deepEqual(alone.map((c) => c.subject), [0, 1, 2].map((i) => `GET /p${i} response 200 application/json p7/deep`));
  const changes = await run(true);
  assert.ok(changes.length > 0 && changes.every((c) => c.kind === "type-changed" && c.class === "breaking"));
});

it("compares an array with an array of itself, and large unions with an edit in every variant", async () => {
  const kinds = async (before: object, after: object) => {
    const of = (T: object) => openapiPack.assemble("file:///a.json", new MemoryHost({ "file:///a.json": JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" }, paths: { "/a": { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/T" } } } } } } } }, components: { schemas: { T } } }) }));
    const { changes, toolErrors } = diffApis(await of(before), await of(after), pack);
    assert.deepEqual(toolErrors, []);
    return changes.map((c) => c.kind);
  };
  const self = { type: "array", items: { $ref: "#/components/schemas/T" } };
  assert.ok((await kinds({ type: "array" }, self)).length > 0);
  assert.ok((await kinds(self, { type: "array" })).length > 0);
  assert.ok((await kinds({}, self)).length > 0);
  const union = (extra: object) => ({ oneOf: Array.from({ length: 600 }, (_, i) => ({ type: "object", properties: { kind: { type: "string", enum: [`k${i}`] }, ...extra } })) });
  assert.equal((await kinds(union({}), union({ x: { type: "string" } }))).length, 600);
});

/** One operation, with the parts that a test is about. */
const small = (post: Spec, root: Spec = {}) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, ...root, paths: { "/p": { post: { responses: { "200": { description: "ok" } }, ...post } } } });
const request = (schema: unknown) => ({ requestBody: { content: { "application/json": { schema } } } });
const response = (schema: unknown, status = "200") => ({ responses: { [status]: { description: "ok", content: { "application/json": { schema } } } } });
const string = { type: "string" };
const integer = { type: "integer" };
const object = (properties: Spec, more: Spec = {}) => ({ type: "object", properties, ...more });
type Case = readonly [what: string, before: string, after: string, expected: readonly string[]];
const table = (cases: readonly Case[]) => {
  for (const [what, before, after, expected] of cases) it(what, async () => assert.deepEqual((await diff(before, after)).list, expected));
};

describe("openapi diff: maps and closed objects", () => {
  const map = (additionalProperties?: unknown) => ({ type: "object", ...(additionalProperties !== undefined ? { additionalProperties } : {}) });
  table([
    ["any values, then integers, in a request", small(request(map())), small(request(map(integer))), ["breaking type-narrowed POST /p request application/json *"]],
    ["the same with true written down", small(request(map(true))), small(request(map(integer))), ["breaking type-narrowed POST /p request application/json *"]],
    ["the same in a response", small(response(map())), small(response(map(integer))), ["safe type-narrowed POST /p response 200 application/json *"]],
    ["strings, then any values, in a response", small(response(map(string))), small(response(map())), ["breaking type-widened POST /p response 200 application/json *"]],
    ["{} is the same as nothing", small(request(map())), small(request(map({}))), []],
    ["a map that becomes a string is one change", small(response(map(string))), small(response(string)), ["breaking type-changed POST /p response 200 application/json"]],
    ["a property that is refused from now on", small(request(object({ a: string, b: string }, { additionalProperties: false }))), small(request(object({ a: string }, { additionalProperties: false }))), ["breaking property-no-longer-accepted POST /p request application/json b"]],
    ["a property that can still be sent", small(request(object({ a: string, b: string }))), small(request(object({ a: string }))), ["risky optional-property-removed POST /p request application/json b"]],
    ["one that a pattern may describe", small(request(object({ b: string }, { additionalProperties: false, patternProperties: { "^b": string } }))), small(request(object({}, { additionalProperties: false, patternProperties: { "^b": string } }))), ["risky optional-property-removed POST /p request application/json b"]],
  ]);
});

describe("openapi diff: the same, written in another way", () => {
  const [int32, int64] = [{ type: "integer", format: "int32" }, { type: "integer", format: "int64" }];
  const three = { openapi: "3.0.3" };
  const names = (required: string[], more: Spec) => object({ label: string, subject: string }, { ...(required.length > 0 ? { required } : {}), ...more });
  const named = (required: string[], more: Spec = {}) => small(request(names(required, more)));
  const said = (required: string[], more: Spec = {}) => small(response(names(required, more)));
  const list = (more: Spec) => ({ type: "array", items: string, ...more });
  table([
    ["minLength 0", small(request(string)), small(request({ type: "string", minLength: 0 })), []],
    ["minItems 0", small(request(list({}))), small(request(list({ minItems: 0 }))), []],
    ["minLength 1 is a limit", small(request(string)), small(request({ type: "string", minLength: 1 })), ["breaking constraint-tightened POST /p request application/json"]],
    ["minContains 1 is what contains means", small(request(list({ contains: string }))), small(request(list({ contains: string, minContains: 1 }))), []],
    ["minContains 0 allows more", small(request(list({ contains: string }))), small(request(list({ contains: string, minContains: 0 }))), ["safe constraint-loosened POST /p request application/json"]],
    ["both booleans", small(request({ type: "boolean" })), small(request({ type: "boolean", enum: [true, false] })), []],
    ["one of the booleans", small(request({ type: "boolean" })), small(request({ type: "boolean", enum: [true] })), ["breaking enum-added POST /p request application/json"]],
    ["both booleans, without the null of before", small(request({ type: ["boolean", "null"] })), small(request({ type: ["boolean", "null"], enum: [true, false] })), ["breaking enum-added POST /p request application/json"]],
    ["types as anyOf", small(request({ type: ["string", "integer"] })), small(request({ anyOf: [string, integer] })), []],
    ["types as oneOf, and back", small(response({ oneOf: [string, integer] })), small(response({ type: ["string", "integer"] })), []],
    ["a oneOf that integers match twice", small(request({ type: ["string", "integer", "number"] })), small(request({ oneOf: [string, integer, { type: "number" }] })), ["breaking constraint-tightened POST /p request application/json"]],
    ["a oneOf that a kept schema overlaps", small(request(integer)), small(request({ oneOf: [integer, { type: "number" }] })), ["breaking constraint-tightened POST /p request application/json", "safe variant-added POST /p request application/json"]],
    ["a oneOf without an overlap", small(request(integer)), small(request({ oneOf: [integer, string] })), ["safe variant-added POST /p request application/json"]],
    ["a oneOf that refused integers before too", small(request({ oneOf: [integer, { type: "number" }], maximum: 5 })), small(request({ oneOf: [integer, { type: "number" }], maximum: 6 })), ["safe constraint-loosened POST /p request application/json"]],
    ["a wider number beside the old one", small(response(int32)), small(response({ anyOf: [int32, int64] })), ["breaking variant-added POST /p response 200 application/json"]],
    ["the same number without its size", small(response(int64)), small(response({ anyOf: [int64, integer] })), []],
    ["an integer beside a double", small(response({ type: "number", format: "double" })), small(response({ anyOf: [{ type: "number", format: "double" }, integer] })), []],
    ["an integer beside a float", small(response({ type: "number", format: "float" })), small(response({ anyOf: [{ type: "number", format: "float" }, integer] })), ["breaking variant-added POST /p response 200 application/json"]],
    ["only the smaller number is left", small(request({ anyOf: [int32, int64] })), small(request(int32)), ["breaking variant-removed POST /p request application/json"]],
    ["a smaller number beside the old one", small(response(int64)), small(response({ anyOf: [int64, int32] })), []],
    ["null in both variants, and it wasn't allowed before", small(request(string), three), small(request({ oneOf: [{ ...string, nullable: true }, { ...integer, nullable: true }] }), three), ["safe variant-added POST /p request application/json"]],
    ["null in both variants, and it was allowed before", small(request({ ...string, nullable: true }), three), small(request({ oneOf: [{ ...string, nullable: true }, { ...integer, nullable: true }] }), three), ["breaking constraint-tightened POST /p request application/json", "safe variant-added POST /p request application/json"]],
    ["one of two names, and one was required", named(["label"]), named([], { anyOf: [{ required: ["subject"] }, { required: ["label"] }] }), ["safe property-became-optional POST /p request application/json label"]],
    ["one of two names, with their type", named(["label"]), named([], { anyOf: [{ type: "object", required: ["subject"] }, { type: "object", required: ["label"] }] }), ["safe property-became-optional POST /p request application/json label"]],
    ["one of two names, and none was required", named([]), named([], { anyOf: [{ required: ["subject"] }, { required: ["label"] }] }), ["breaking constraint-tightened POST /p request application/json"]],
    ["one of two names, and not both", named(["label"]), named([], { oneOf: [{ required: ["subject"] }, { required: ["label"] }] }), ["breaking constraint-tightened POST /p request application/json", "safe property-became-optional POST /p request application/json label"]],
    ["one of two names, and null isn't allowed any more", named(["label"], { type: ["object", "null"] }), named([], { type: ["object", "null"], anyOf: [{ type: "object", required: ["label"] }] }), ["breaking constraint-tightened POST /p request application/json", "safe property-became-optional POST /p request application/json label"]],
    ["one of two names in a response, and now always the same", said([], { anyOf: [{ required: ["subject"] }, { required: ["label"] }] }), said(["label"]), ["safe property-became-required POST /p response 200 application/json label"]],
    ["an anyOf with a limit", small(request({ type: ["string", "integer"] })), small(request({ anyOf: [{ type: "string", maxLength: 5 }, integer] })), ["breaking constraint-tightened POST /p request application/json"]],
    ["an anyOf with a limit behind a $ref", small(request({ type: ["string", "integer"] })), small(request({ anyOf: [{ type: "string", $ref: "#/components/schemas/Short" }, integer] }), { components: { schemas: { Short: { maxLength: 5 } } } }), ["breaking constraint-tightened POST /p request application/json"]],
    ["200 as 2XX", small(response(string)), small(response(string, "2XX")), ["safe response-status-added POST /p response 2XX"]],
    ["200 as 2XX with another body", small(response(string)), small(response(integer, "2XX")), ["breaking type-changed POST /p response 2XX application/json", "safe response-status-added POST /p response 2XX"]],
    ["2XX as 200", small(response(string, "2XX")), small(response(string)), ["safe response-status-added POST /p response 200"]],
    ["200 as 201", small(response(string)), small(response(string, "201")), ["breaking response-success-status-removed POST /p response 200", "safe response-status-added POST /p response 201"]],
  ]);
});

describe("openapi diff: unevaluatedProperties: false", () => {
  const texts = { type: "object", additionalProperties: string };
  const none = { type: "object", unevaluatedProperties: false };
  it("closes an object as additionalProperties: false does", async () => {
    const kinds = async (b: string, a: string) => (await diff(b, a)).list.map((l) => l.split(" ").slice(0, 2).join(" "));
    assert.deepEqual(await kinds(small(request(none)), small(request(texts))), ["safe additional-properties-allowed", "safe constraint-loosened"]);
    const closing = await kinds(small(response(texts)), small(response(none)));
    assert.ok(closing.length > 0 && closing.every((k) => k.startsWith("safe ")), closing.join());
  });
});

describe("openapi diff: security with several scopes", () => {
  const needs = (...scopes: string[][]) => small({ security: scopes.map((o) => ({ o })) });
  table([
    ["one alternative is gone", needs(["r"], ["w"]), needs(["r"]), ["breaking security-requirement-removed POST /p security o"]],
    ["another order", needs(["r"], ["w"]), needs(["w"], ["r"]), []],
    ["another order of the scopes", needs(["r", "w"]), needs(["w", "r"]), []],
    ["one more alternative", needs(["r"]), needs(["r"], ["w"]), ["safe security-requirement-added POST /p security o"]],
    ["one that the other covers is gone", needs(["r"], ["r", "w"]), needs(["r"]), ["safe security-scopes-reduced POST /p security o"]],
    ["one needs more", needs(["r"], ["w"]), needs(["r"], ["w", "x"]), ["breaking security-scopes-added POST /p security o"]],
    ["another scope", needs(["r"]), needs(["w"]), ["breaking security-scopes-added POST /p security o", "safe security-scopes-reduced POST /p security o"]],
  ]);
});

describe("openapi diff: callbacks, webhooks and servers", () => {
  const url = "{$request.body#/url}";
  const callback = (post: Spec, at = url) => small({ callbacks: { done: { [at]: { post } } } });
  const full = request(object({ a: string }, { required: ["a"] }));
  const hook = (post: Spec) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, webhooks: { w: { post } } });
  const ok = { description: "ok" };
  const asks = { ...ok, headers: { R: { required: true, schema: string } } };
  const answers = (responses: Spec) => ({ ...full, responses });
  const said200 = (schema: Spec) => ({ ...ok, content: { "application/json": { schema } } });
  const at = (...urls: string[]) => small({}, { servers: urls.map((u) => ({ url: u })) });
  const own = (servers: string[] | undefined, root: string[]) => small(servers === undefined ? {} : { servers: servers.map((u) => ({ url: u })) }, { servers: root.map((u) => ({ url: u })) });
  const [a, b] = ["https://a.example/v1", "https://b.example/v1"];
  const region = (r: string[], e: string[]) => ({ url: "https://{r}.{e}.example", variables: { r: { default: r[0], enum: r }, e: { default: e[0], enum: e } } });
  const names = (letter: string, n: number) => ({ default: `${letter}0`, enum: Array.from({ length: n }, (_, i) => `${letter}${i}`) });
  const many = (path: string, more: Spec) => small({}, { servers: [{ url: `https://{r}.{e}.example${path}`, variables: { r: names("r", 25), e: names("e", 21), ...more } }] });
  const regions = (region: string) => small({}, { servers: [{ url: "https://{r}.{e}.example", variables: { r: { default: region, enum: ["eu", "us"] }, e: { default: "a", enum: ["a", "b"] } } }] });
  const variable = (url: string, v: Spec) => small({}, { servers: [{ url, variables: { v } }] });
  table([
    ["a callback is removed", callback(full), small({}), ["breaking callback-removed POST /p callback done"]],
    ["a callback is added", small({}), callback(full), ["safe callback-added POST /p callback done"]],
    ["its payload loses a property", callback(full), callback(request(object({}))), [`breaking required-property-removed POST /p callback done POST ${url} request application/json a`]],
    ["its payload may lose a limit of requests", callback(request({ type: "string", maxLength: 5 })), callback(request({ type: "string", maxLength: 3 })), [`safe constraint-tightened POST /p callback done POST ${url} request application/json`]],
    ["its payload is removed", callback(full), callback({}), [`breaking payload-removed POST /p callback done POST ${url} request`]],
    ["it goes to another address", callback(full), callback(full, "{$request.query.url}"), ["breaking callback-removed POST /p callback done", "safe callback-added POST /p callback done"]],
    ["the payload of a webhook is removed", hook(full), hook({}), ["breaking payload-removed POST webhook w request"]],
    ["the payload of a webhook is added", hook({}), hook(full), ["safe payload-added POST webhook w request"]],
    ["a server is removed", at(a, b), at(b), [`risky server-removed server ${a}`]],
    ["the path of a server changes", at(a), at("https://a.example/v2"), [`risky server-removed server ${a}`, "safe server-added server https://a.example/v2"]],
    ["the same server, written in another way", at(a), at("https://A.example/v1/"), []],
    ["the first servers", small({}), at(a), []],
    ["an operation gets a server of its own", own(undefined, [a]), own([b], [a]), [`risky server-removed POST /p server ${a}`, `safe server-added POST /p server ${b}`]],
    ["an operation repeats the servers of all", own(undefined, [a]), own([a], [a]), []],
    ["the servers move to the operation", own(undefined, [a]), small({ servers: [{ url: a }] }), []],
    ["the servers move to the operation, and one is gone", own(undefined, [a, b]), small({ servers: [{ url: a }] }), [`risky server-removed POST /p server ${b}`]],
    ["another default for a variable", variable("https://a.example/{v}", { default: "v1" }), variable("https://a.example/{v}", { default: "v2" }), [`risky server-removed server ${a}`, "safe server-added server https://a.example/v2"]],
    ["a variable has one value less", variable("https://{v}.example/v1", { default: "a", enum: ["a", "b"] }), variable("https://{v}.example/v1", { default: "a", enum: ["a"] }), [`risky server-removed server ${b}`]],
    ["another default, and every address is still there", regions("eu"), regions("us"), []],
    ["all combinations are written out", regions("eu"), at("https://eu.a.example", "https://eu.b.example", "https://us.a.example", "https://us.b.example"), []],
    ["they become variables", at("https://eu.a.example", "https://us.b.example"), regions("eu"), ["safe server-added server https://eu.b.example", "safe server-added server https://us.a.example"]],
    ["two servers that share the addresses, and one is gone", regions("eu"), small({}, { servers: [region(["eu"], ["a", "b"]), region(["us"], ["a"])] }), ["risky server-removed server https://us.b.example"]],
    ["two servers that share the addresses", regions("eu"), small({}, { servers: [region(["eu"], ["a", "b"]), region(["us"], ["b", "a"])] }), []],
    ["one more variable, with very many combinations", many("/v1", {}), many("/{v}", { v: { default: "v1", enum: ["v1", "v2"] } }), ["safe server-added server https://r0.e0.example/v2"]],
    ["an address becomes a variable", at("https://acme.example"), variable("https://{v}.example", { default: "demo" }), ["safe server-added server https://{v}.example"]],
    ["values of several lengths before one that can be anything", at("https://abx.example"), small({}, { servers: [{ url: "https://{e}{x}.example", variables: { e: { default: "ab", enum: ["ab", "a"] } } }] }), ["safe server-added server https://ab{x}.example"]],
    ["a variable without a default gets another name", at("https://api.example/{tenant}"), at("https://api.example/{org}"), []],
    ["the name of a variable stays as it is", at("https://{customerId}.example", a), at(a), ["risky server-removed server https://{customerId}.example"]],
    ["a request of a callback that can't be followed is removed", small({ callbacks: { done: { [url]: { post: full }, "{$request.body#/b}": { $ref: "https://x.example/i.json" } } } }), callback(full), ["breaking callback-removed POST /p callback done"]],
    ["a variable can have any value now", variable("https://{v}.example", { default: "a", enum: ["a", "b"] }), variable("https://{v}.example", { default: "a" }), ["safe server-added server https://{v}.example"]],
    ["a variable can't have any value now", variable("https://{v}.example", { default: "a" }), variable("https://{v}.example", { default: "a", enum: ["a"] }), ["risky server-removed server https://{v}.example"]],
    ["another name for a variable", variable("https://{v}.example", { default: "a", enum: ["a", "b"] }), small({}, { servers: [{ url: "https://{w}.example", variables: { w: { default: "a", enum: ["b", "a"] } } }] }), []],
    ["a callback is removed, and one of its requests can't be followed", small({ callbacks: { done: { [url]: { post: { ...full, deprecated: true } }, "{$request.body#/b}": { $ref: "https://x.example/i.json" } } } }), small({}), ["breaking callback-removed POST /p callback done"]],
    ["a variable is written out", variable("https://a.example/{v}", { default: "v1", enum: ["v1"] }), at(a), []],
    ["a variable with any value is written out", variable("https://a.example/{v}", { default: "v1" }), at(a), ["risky server-removed server https://a.example/{v}"]],
    ["another status of receivers", hook(answers({ 200: ok, 202: ok })), hook(answers({ 204: ok })), ["breaking receiver-status-removed POST webhook w response 200", "breaking receiver-status-removed POST webhook w response 202", "safe receiver-status-added POST webhook w response 204"]],
    ["one more status of receivers", hook(answers({ 200: ok })), hook(answers({ 200: ok, 202: ok })), ["safe receiver-status-added POST webhook w response 202"]],
    ["any success of receivers", hook(answers({ 200: ok, 202: ok })), hook(answers({ "2XX": ok })), ["safe receiver-status-added POST webhook w response 2XX"]],
    ["one success of receivers instead of any", hook(answers({ "2XX": ok })), hook(answers({ 200: ok })), ["breaking receiver-status-removed POST webhook w response 2XX"]],
    ["default instead of a status of receivers", hook(answers({ 200: ok })), hook(answers({ default: ok })), ["safe receiver-status-added POST webhook w response DEFAULT"]],
    ["a status instead of default", hook(answers({ default: ok })), hook(answers({ 200: ok })), ["breaking receiver-status-removed POST webhook w response DEFAULT"]],
    ["default instead of a failure", hook(answers({ 200: ok, 410: ok })), hook(answers({ 200: ok, default: ok })), ["safe receiver-status-added POST webhook w response DEFAULT"]],
    ["default instead of a failure, with a body", hook(answers({ 200: ok, 410: said200(object({ a: string })) })), hook(answers({ 200: ok, default: said200(object({ a: string }, { required: ["a"] })) })), ["breaking property-became-required POST webhook w response 410 application/json a", "safe receiver-status-added POST webhook w response DEFAULT"]],
    ["one failure instead of all, and default is new", hook(answers({ 200: ok, "4XX": ok })), hook(answers({ 200: ok, 410: asks, default: ok })), ["breaking receiver-header-required POST webhook w response 410 header r", "safe receiver-status-added POST webhook w response DEFAULT"]],
    ["one status asks for more than its range", hook(answers({ "2XX": said200(object({ a: string })) })), hook(answers({ "2XX": said200(object({ a: string })), 200: said200(object({ a: string }, { required: ["a"] })) })), ["breaking property-became-required POST webhook w response 200 application/json a"]],
    ["one failure asks for more than default", hook(answers({ 200: ok, default: ok })), hook(answers({ 200: ok, default: ok, 410: asks })), ["breaking receiver-header-required POST webhook w response 410 header r", "safe receiver-status-added POST webhook w response 410"]],
    ["default is left of the answers", hook(answers({ 200: ok, default: ok })), hook(answers({ default: ok })), []],
    ["a success beside default", hook(answers({ default: ok })), hook(answers({ 200: ok, default: ok })), ["risky receiver-status-undescribed POST webhook w response DEFAULT"]],
    ["any success beside default", hook(answers({ default: ok })), hook(answers({ "2XX": ok, default: ok })), []],
    ["receivers have to answer with a readOnly property", hook(answers({ 200: said200(object({ a: { ...string, readOnly: true } })) })), hook(answers({ 200: said200(object({ a: { ...string, readOnly: true } }, { required: ["a"] })) })), ["breaking property-became-required POST webhook w response 200 application/json a"]],
    ["a property of an answer isn't writeOnly any more, and is required", hook(answers({ 200: said200(object({ a: { ...string, writeOnly: true } })) })), hook(answers({ 200: said200(object({ a: string }, { required: ["a"] })) })), ["breaking required-property-added POST webhook w response 200 application/json a"]],
    ["a required property of an answer becomes writeOnly", hook(answers({ 200: said200(object({ a: string }, { required: ["a"] })) })), hook(answers({ 200: said200(object({ a: { ...string, writeOnly: true } }, { required: ["a"] })) })), ["risky required-property-removed POST webhook w response 200 application/json a"]],
    ["writeOnly properties aren't in an answer", hook(answers({ 200: said200(object({ a: { ...string, writeOnly: true } })) })), hook(answers({ 200: said200(object({ a: { ...string, writeOnly: true } }, { required: ["a"] })) })), []],
    ["a failure isn't described any more, beside default", hook(answers({ 200: ok, 410: ok, default: ok })), hook(answers({ 200: ok, default: ok })), ["risky receiver-status-undescribed POST webhook w response 410"]],
    ["any success instead of default", hook(answers({ default: ok })), hook(answers({ "2XX": ok })), ["risky receiver-status-undescribed POST webhook w response DEFAULT"]],
    ["receivers answer without a body", hook(answers({ 200: said200(string) })), hook(answers({ 200: ok })), ["risky receiver-body-removed POST webhook w response 200"]],
    ["a failure of receivers", hook(answers({ 200: ok, 410: ok })), hook(answers({ 200: ok })), ["risky receiver-status-undescribed POST webhook w response 410"]],
    ["nothing about the answers of receivers", hook(answers({ 200: ok })), hook({ ...full }), ["risky receiver-status-undescribed POST webhook w responses"]],
    ["answers of receivers are described", hook({ ...full }), hook(answers({ 200: ok })), []],
    ["receivers have to answer with a property", hook(answers({ 200: said200(object({ a: string })) })), hook(answers({ 200: said200(object({ a: string }, { required: ["a"] })) })), ["breaking property-became-required POST webhook w response 200 application/json a"]],
    ["receivers no longer have to", hook(answers({ 200: said200(object({ a: string }, { required: ["a"] })) })), hook(answers({ 200: said200(object({ a: string })) })), ["safe property-became-optional POST webhook w response 200 application/json a"]],
    ["receivers answer with a body", hook(answers({ 200: ok })), hook(answers({ 200: said200(string) })), ["risky receiver-body-added POST webhook w response 200"]],
    ["the headers of receivers", hook(answers({ 200: { ...ok, headers: { A: { schema: string }, B: { schema: string }, C: { required: true, schema: string }, D: { schema: string } } } })), hook(answers({ 200: { ...ok, headers: { A: { required: true, schema: string }, C: { schema: string }, D: { schema: integer }, E: { required: true, schema: string }, F: { schema: string } } } })), ["breaking receiver-header-required POST webhook w response 200 header a", "breaking type-changed POST webhook w response 200 header d", "breaking receiver-header-required POST webhook w response 200 header e", "risky receiver-header-removed POST webhook w response 200 header b", "safe receiver-header-became-optional POST webhook w response 200 header c", "safe receiver-header-added POST webhook w response 200 header f"]],
    ["the answer to a callback", callback(answers({ 200: ok })), callback(answers({ 204: ok })), ["breaking receiver-status-removed POST /p callback done POST {$request.body#/url} response 200", "safe receiver-status-added POST /p callback done POST {$request.body#/url} response 204"]],
    ["the answer of receivers is lost", hook(answers({ 200: ok })), hook(answers({ 200: { $ref: "#/no" } })), ["breaking reference-lost POST webhook w response 200"]],
    ["a deprecated callback is removed", callback({ ...full, deprecated: true }), small({}), ["risky deprecated-callback-removed POST /p callback done"]],
    ["a deprecated request of a callback is removed", small({ callbacks: { done: { [url]: { post: full, put: { ...full, deprecated: true } } } } }), callback(full), ["risky deprecated-callback-removed POST /p callback done"]],
    ["a callback whose name starts with x-", small({ callbacks: { "x-done": { [url]: { post: full } } } }), small({}), ["breaking callback-removed POST /p callback x-done"]],
    ["the path item of a callback is lost", callback(full), small({ callbacks: { done: { [url]: { $ref: "./missing.json" } } } }), ["breaking reference-lost POST /p callback done"]],
    ["the path item of a callback can't be followed in either version", small({ callbacks: { done: { [url]: { $ref: "./missing.json" } } } }), small({ summary: "S", callbacks: { done: { [url]: { $ref: "./missing.json" } } } }), ["risky reference-unresolved ./missing.json"]],
  ]);

  it("finds each address that is gone or new, as a full list of them does", async () => {
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const some = <T>(all: readonly T[]) => all.filter(() => pick(2) === 0);
    const server = () => {
      const value = () => { const list = some(["a", "b", "ab", "ba"]); return list.length === 0 ? ["a"] : list; };
      const [x, y] = [value(), value()];
      return { url: ["https://{x}.{y}.example", "https://{x}{y}.example", "https://a.{y}.example", "https://a.b.example"][pick(4)] as string, variables: { x: { default: x[pick(x.length)], enum: x }, y: { default: y[pick(y.length)], enum: y } } };
    };
    type Server = ReturnType<typeof server>;
    const all = (servers: Server[]) => new Set(servers.flatMap(({ url, variables: { x, y } }) => x.enum.flatMap((p) => y.enum.map((q) => url.replace("{x}", p).replace("{y}", q)))));
    for (let i = 0; i < 1500; i++) {
      const [b, a] = [0, 0].map(() => Array.from({ length: 1 + pick(3) }, server)) as [Server[], Server[]];
      const { list } = await diff(small({}, { servers: b }), small({}, { servers: a }));
      const [was, is] = [all(b), all(a)];
      for (const [kind, one, other] of [["server-removed", was, is], ["server-added", is, was]] as const) {
        const told = list.filter((l) => l.includes(kind)).map((l) => l.split(" ").at(-1) as string);
        const gone = [...one].filter((u) => !other.has(u));
        const what = JSON.stringify([b, a, told, gone]);
        assert.equal(told.length > 0, gone.length > 0, what);
        assert.ok(told.every((u) => gone.includes(u)), what);
      }
    }
  });

  it("a remote parameter is removed, and one of the path is repeated", async () => {
    const api = (parameters: Spec[]) => JSON.stringify({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/p/{id}": { parameters: [{ name: "id", in: "path", required: true, schema: string }], get: { parameters, responses: { 200: { description: "ok" } } } } } });
    const { list } = await diff(api([{ $ref: "https://x.example/a.json" }]), api([{ name: "id", in: "path", required: true, schema: string, description: "D" }]));
    assert.deepEqual(list, ["risky request-parameter-removed GET /p/{} parameters"]);
  });

  it("a Swagger 2.0 file has servers too", async () => {
    const old = (more: Spec) => JSON.stringify({ swagger: "2.0", info: { title: "T", version: "1" }, host: "a.example", basePath: "/v1", ...more, paths: { "/p": { post: { responses: { "200": { description: "ok" } } } } } });
    assert.deepEqual((await diff(old({ schemes: ["https"] }), at(a))).list, []);
    assert.deepEqual((await diff(old({}), at(a))).list, []);
    assert.deepEqual((await diff(old({ schemes: ["https"] }), old({ schemes: ["https"], basePath: "/v2" }))).list, [`risky server-removed server ${a}`, "safe server-added server https://a.example/v2"]);
    const own = (schemes: string[]) => JSON.stringify({ swagger: "2.0", info: { title: "T", version: "1" }, host: "a.example", basePath: "/v1", schemes: ["https"], paths: { "/p": { post: { schemes, responses: { "200": { description: "ok" } } } } } });
    assert.deepEqual((await diff(own(["https"]), own(["http"]))).list, [`risky server-removed POST /p server ${a}`, "safe server-added POST /p server http://a.example/v1"]);
    assert.deepEqual((await diff(own(["http"]), small({ servers: [{ url: "http://a.example/v1" }] }, { servers: [{ url: a }] }))).list, [], "as `apiward upgrade` writes it");
  });
});

describe("openapi diff: parameters with content", () => {
  const q = (p: Spec) => small({ parameters: [{ name: "q", in: "query", ...p }] });
  const content = (type: string, schema: unknown) => q({ content: { [type]: { schema } } });
  const filter = object({ a: string });
  const changed = ["breaking request-parameter-style-changed POST /p query q"];
  const list = (items: unknown) => ({ type: "array", items });
  const auth = { components: { parameters: { Auth: { name: "Authorization", in: "header", schema: string } } } };
  const remote = (...names: string[]) => small({ parameters: names.map((n) => ({ $ref: `https://x.example/${n}.json` })) });
  table([
    ["an object is sent as JSON", q({ schema: filter }), content("application/json", filter), changed],
    ["another media type", content("application/json", filter), content("application/xml", filter), changed],
    ["a text gets quotes", q({ schema: string }), content("application/json", string), changed],
    ["a number is the same in JSON", q({ schema: integer }), content("application/json", integer), []],
    ["a text is the same as text/plain", q({ schema: string }), content("text/plain", string), []],
    ["parameters of the media type", content("application/json", filter), content("application/json; charset=utf-8", filter), []],
    ["another name for JSON", content("application/json", filter), content("application/vnd.x+json", filter), []],
    ["reserved characters in a list have to be encoded", q({ schema: list(string), allowReserved: true }), q({ schema: list(string) }), ["risky request-parameter-encoding-changed POST /p query q"]],
    ["reserved characters in an object have to be encoded", q({ schema: filter, allowReserved: true }), q({ schema: filter }), ["risky request-parameter-encoding-changed POST /p query q"]],
    ["a list of numbers has none", q({ schema: list(integer), allowReserved: true }), q({ schema: list(integer) }), []],
    ["one of two remote parameters is removed", remote("a", "b"), remote("b"), ["risky request-parameter-removed POST /p parameters"]],
    ["a broken $ref to an Authorization header is repaired", small({ parameters: [{ $ref: "#/components/parameters/Auht" }] }, auth), small({ parameters: [{ $ref: "#/components/parameters/Auth" }] }, auth), []],
    ["a remote parameter may be the one that is new", remote("a"), small({ parameters: [{ name: "limit", in: "header", schema: string }] }), []],
    ["more new required parameters than lost ones", remote("a"), small({ parameters: ["t", "r"].map((name) => ({ name, in: "query", required: true, schema: string })) }), ["breaking request-parameter-required-added POST /p query r"]],
    ["remote parameters in another order", remote("a", "b"), remote("b", "a"), []],
    ["another remote parameter", remote("a", "b"), remote("a", "c"), ["risky reference-unresolved https://x.example/c.json"]],
    ["reserved characters have to be encoded", q({ schema: string, allowReserved: true }), q({ schema: string }), ["risky request-parameter-encoding-changed POST /p query q"]],
    ["a number has none", q({ schema: integer, allowReserved: true }), q({ schema: integer }), []],
    ["reserved characters are allowed", q({ schema: string }), q({ schema: string, allowReserved: true }), []],
  ]);
});

describe("openapi diff: anchors and references that can't be followed", () => {
  const with$ = (schema: unknown, schemas: Spec) => small(response(schema), { components: { schemas } });
  const node = (type: string) => with$({ $ref: "#n" }, { N: { $anchor: "n", type } });
  const items = (key: string, n: Spec) => with$({ type: "array", items: { [key]: "#n" } }, { N: { $dynamicAnchor: "n", ...n } });
  const several = (name: string, type: string) => with$({ type: "array", items: { $dynamicRef: "#n" } }, { [name]: { $dynamicAnchor: "n", type }, [`${name}2`]: { $dynamicAnchor: "n", type } });
  const places = (all: Spec) => with$({ type: "array", items: { $dynamicRef: "#n" } }, Object.fromEntries(Object.entries(all).map(([k, s]) => [k, { ...(s as Spec), $dynamicAnchor: "n" }])));
  const tree$ = ($dynamicRef: string | undefined, more: Spec | true = {}, others: Spec = {}) => with$({ $ref: "#/components/schemas/T" }, { ...others, T: { $id: "https://x.example/tree", $dynamicAnchor: "node", type: "object", properties: { c: more === true ? true : { ...($dynamicRef !== undefined ? { $dynamicRef } : {}), ...more } } } });
  const twoIds = (a: string, b: string) => {
    const part = (id: string) => ({ $id: `https://x.example/${id}/`, ...object({ x: { $ref: "leaf" } }) });
    const leaf = (id: string, type: string) => ({ $id: `https://x.example/${id}/leaf`, type });
    return with$(object({ a: part("1"), b: part("2") }), { A: leaf("1", a), B: leaf("2", b) });
  };
  const elsewhere = (id: string) => with$(object({ c: { $id: `https://x.example/${id}/`, $ref: "leaf" } }), {});
  const sameId = (type: string) => {
    const part = (size: string) => ({ $id: "https://x.example/pet", ...object({ size: { $ref: "#/$defs/size" } }), $defs: { size: { type: size } } });
    return with$(object({ b: { $ref: "#/components/schemas/B" }, a: { $ref: "#/components/schemas/A" } }), { B: part("string"), A: part(type) });
  };
  const sameDynamic = (type: string) => {
    const part = (n: string) => ({ $id: "https://x.example/pet", ...object({ x: { $dynamicRef: "#n" } }), $defs: { n: { $anchor: "n", type: n } } });
    const other = { $dynamicAnchor: "n", type: "null" };
    return with$(object({ b: { $ref: "#/components/schemas/B" }, a: { $ref: "#/components/schemas/A" } }), { B: part("string"), A: part(type), C: other, D: other });
  };
  const moved = (id: string) => with$({ $id: `https://x.example/${id}/`, $ref: "leaf" }, { A: { $id: "https://x.example/a/leaf", type: "string" }, B: { $id: "https://x.example/b/leaf", type: "integer" } });
  const far = (name: string) => object({ x: { $ref: `https://x.example/${name}.json` } });
  const tree = (type: string, more: Spec = {}) => with$({ $ref: "#/components/schemas/Tree" }, { ...more, Tree: { $dynamicAnchor: "node", type: "object", properties: { value: { type }, children: { type: "array", items: { $dynamicRef: "#node" } } } } });
  const generic = (type: string) => with$({ $ref: "#/components/schemas/Pets" }, { List: { type: "array", items: { $dynamicRef: "#item" }, $defs: { any: { $dynamicAnchor: "item" } } }, Pets: { $ref: "#/components/schemas/List", $defs: { pet: { $dynamicAnchor: "item", type } } } });
  table([
    ["behind an $anchor", node("string"), node("integer"), ["breaking type-changed POST /p response 200 application/json"]],
    ["a pointer instead of the $anchor", node("string"), with$({ $ref: "#/components/schemas/N" }, { N: { type: "string" } }), []],
    ["in a tree with $dynamicRef", tree("string"), tree("integer"), ["breaking type-changed POST /p response 200 application/json value"]],
    ["in one of the places a $dynamicRef can lead to", generic("string"), generic("integer"), ["breaking type-changed POST /p response 200 application/json []"]],
    ["only a $dynamicRef leads there", with$({ type: "array", items: { $dynamicRef: "#n" } }, { N: { $dynamicAnchor: "n", type: "string" } }), with$({ type: "array", items: { $dynamicRef: "#n" } }, { N: { $dynamicAnchor: "n", type: "integer" } }), ["breaking type-changed POST /p response 200 application/json []"]],
    ["one more schema with the same $dynamicAnchor", tree("string"), tree("string", { Strict: { $dynamicAnchor: "node", $ref: "#/components/schemas/Tree", unevaluatedProperties: false } }), []],
    ["one schema less with the same $dynamicAnchor", tree("string", { Strict: { $dynamicAnchor: "node", $ref: "#/components/schemas/Tree" } }), tree("string"), []],
    ["several places that all have new names", several("A", "string"), several("B", "integer"), ["breaking type-changed response schema B", "breaking type-changed response schema B2"]],
    ["one place is gone and another one is new", places({ Cats: string, Birds: string }), places({ Birds: string, Dogs: integer }), ["risky reference-unresolved #n"]],
    ["one place has another name", places({ Cats: string, Birds: string }), places({ Birds: string, Felines: string }), []],
    ["a $ref becomes a $dynamicRef to several", small(request({ $ref: "#/components/schemas/N" }), { components: { schemas: { N: string } } }), small(request({ $dynamicRef: "#n" }), { components: { schemas: { A: { $dynamicAnchor: "n", ...integer }, B: { $dynamicAnchor: "n", ...integer } } } }), ["breaking type-changed request schema A", "breaking type-changed request schema B"]],
    ["null behind a $dynamicRef", items("$dynamicRef", { type: "string" }), items("$dynamicRef", { type: ["string", "null"] }), ["breaking nullable-added POST /p response 200 application/json []"]],
    ["a $dynamicRef instead of the $ref", items("$ref", { type: ["string", "null"] }), items("$dynamicRef", { type: ["string", "null"] }), []],
    ["a $dynamicRef to an $anchor", with$({ $dynamicRef: "#n" }, { N: { $anchor: "n", type: "string" } }), with$({ $dynamicRef: "#n" }, { N: { $anchor: "n", type: "integer" } }), ["breaking type-changed POST /p response 200 application/json"]],
    ["a $dynamicRef to a pointer", with$({ $dynamicRef: "#/components/schemas/N" }, { N: string }), with$({ $dynamicRef: "#/components/schemas/N" }, { N: integer }), ["breaking type-changed POST /p response 200 application/json"]],
    ["a $dynamicRef that is relative to an $id", tree$("#node"), tree$("tree#node"), []],
    ["the other way round", tree$("tree#node"), tree$("#node"), []],
    ["a $ref that is relative to an $id", tree$("#node"), tree$(undefined, { $ref: "tree" }), []],
    ["# is the schema with the $id", tree$(undefined, { $ref: "#" }), tree$(undefined, { $ref: "#/components/schemas/T" }), []],
    ["a change behind one that is relative to an $id", tree$(undefined, { $ref: "leaf" }, { L: { $id: "https://x.example/leaf", type: "string" } }), tree$(undefined, { $ref: "leaf" }, { L: { $id: "https://x.example/leaf", type: "integer" } }), ["breaking type-changed response schema L"]],
    ["the same text below two $ids", twoIds("string", "string"), twoIds("string", "integer"), ["breaking type-changed response schema B"]],
    ["another $id, and with it another schema", moved("a"), moved("b"), ["breaking type-changed POST /p response 200 application/json"]],
    ["one that leads nowhere now", tree$("tree#node"), tree$("tree#typo"), ["breaking reference-lost POST /p response 200 application/json c"]],
    ["one that is remote in both", tree$("gone#a"), tree$("gone#b"), ["risky reference-unresolved gone#b"]],
    ["one that is still the same remote one", tree$("gone#a"), tree$("gone#a"), []],
    ["the same text, but the $id makes it another remote one", elsewhere("a"), elsewhere("b"), ["risky reference-unresolved leaf"]],
    ["the same text below the same $id", elsewhere("a"), elsewhere("a"), []],
    ["an $id around a remote address, which stays the same", with$(far("a"), {}), with$({ $id: "https://y.example/pet", ...far("a") }, {}), []],
    ["the same $dynamicRef in two schemas with the same $id", sameDynamic("integer"), sameDynamic("boolean"), ["breaking type-changed response schema A x"]],
    ["one of two schemas with the same $id", sameId("integer"), sameId("boolean"), ["breaking type-changed response schema A size"]],
    ["one that is relative to an $id, or null", tree$("#node", { anyOf: [{ type: "object" }, { type: "null" }] }), tree$("tree#node", { anyOf: [{ type: "object" }, { type: "null" }] }), []],
    ["a $dynamicRef that is lost", with$({ $dynamicRef: "#n" }, { N: { $anchor: "n", type: "string" } }), with$({ $dynamicRef: "#n" }, {}), ["breaking reference-lost POST /p response 200 application/json"]],
    ["a $dynamicRef that is broken in both", with$({ $dynamicRef: "#n" }, {}), with$({ $dynamicRef: "#n" }, { New: string }), ["risky reference-unresolved #n"]],
    ["remote files in variants that changed places", with$({ oneOf: [far("a"), far("b")] }, {}), with$({ oneOf: [far("b"), far("a")] }, {}), []],
    ["broken below not", with$({ not: { $ref: "#/no" } }, {}), with$({ not: { $ref: "#/no" } }, { New: string }), ["risky reference-unresolved #/no"]],
    ["broken in both versions, once", with$(object({ a: { $ref: "#/no" }, b: { $ref: "#/no" } }), {}), with$(object({ a: { $ref: "#/no" }, b: { $ref: "#/no" } }), { New: string }), ["risky reference-unresolved #/no"]],
    ["broken in two files that are the same", with$({ $ref: "#/no" }, {}), with$({ $ref: "#/no" }, {}), []],
    ["a remote file that is still the same", small(response({ $ref: "https://x.example/a.json" })), small(response({ $ref: "https://x.example/a.json" })), []],
    ["another remote file", small(response({ $ref: "https://x.example/a.json" })), small(response({ $ref: "https://x.example/b.json" })), ["risky reference-unresolved https://x.example/b.json"]],
  ]);
});

describe("openapi diff: $dynamicRef in several files", () => {
  const run = async (before: Record<string, unknown>, after: Record<string, unknown>) => {
    const load = (files: Record<string, unknown>) => openapiPack.assemble("mem:///o.json", new MemoryHost(Object.fromEntries(Object.entries(files).map(([k, v]) => [`mem:///${k}`, JSON.stringify(v)]))));
    return diffApis(await load(before), await load(after), openapiPack).changes.map((c) => c.kind);
  };
  const entry = (...schemas: unknown[]) => ({ openapi: "3.1.0", info: { title: "T", version: "1" }, paths: { "/p": { get: { responses: Object.fromEntries(schemas.map((schema, i) => [200 + i, { description: "ok", content: { "application/json": { schema } } }])) } } } });

  it("reads a file that only a $dynamicRef names", async () => {
    const tree = { $dynamicAnchor: "node", type: "string" };
    assert.deepEqual(await run({ "o.json": entry({ $ref: "./tree.json#node" }), "tree.json": tree }, { "o.json": entry({ $dynamicRef: "./tree.json#node" }), "tree.json": tree }), []);
    const only = (type: string) => ({ "o.json": entry({ $dynamicRef: "./tree.json#node" }), "tree.json": { ...tree, type } });
    assert.deepEqual(await run(only("string"), only("integer")), ["type-changed"]);
  });

  it("OpenAPI 3.0 has no $dynamicRef, and data has none either", async () => {
    const files = (version: string, schema: unknown) => new MemoryHost({ "mem:///o.json": JSON.stringify({ ...entry(schema), openapi: version }), "mem:///tree.json": "{}" });
    const read = async (version: string, schema: unknown) => (await openapiPack.assemble("mem:///o.json", files(version, schema))).documents.size;
    const to = { $dynamicRef: "tree.json" };
    assert.equal(await read("3.1.0", to), 2);
    assert.equal(await read("3.0.3", to), 1);
    assert.equal(await read("3.1.0", { example: to, default: to, "x-a": to }), 1);
    assert.equal(await read("3.1.0", { properties: { example: to } }), 2);
  });

  it("follows an $anchor of its own, and not one in another file", async () => {
    const files = (type: string) => ({ "o.json": entry({ $ref: "a.json#/L" }, { $ref: "b.json#/N" }), "a.json": { L: { type: "array", items: { $dynamicRef: "#n" } }, N: { $anchor: "n", type } }, "b.json": { N: { $dynamicAnchor: "n", type: "string" } } });
    assert.deepEqual(await run(files("string"), files("integer")), ["type-changed"]);
  });

  it("tells files with the same name apart", async () => {
    const files = (type: string) => ({ "o.json": entry({ $dynamicRef: "#n" }, { $ref: "cats/s.json#/N" }, { type: "array", items: { type: "array", items: { type: "object", properties: { d: { $ref: "dogs/s.json#/M" } } } } }), "cats/s.json": { N: { $dynamicAnchor: "n", type: "string" } }, "dogs/s.json": { M: { type: "string" }, N: { $dynamicAnchor: "n", type } } });
    assert.deepEqual(await run(files("string"), files("integer")), ["type-changed"]);
  });

  it("compares each file with its own anchors", async () => {
    const file = (anchor: string, type: string) => ({ L: { type: "array", items: { $dynamicRef: "#n" } }, N: { [anchor]: "n", type } });
    const o = entry({ $ref: "a.json#/L" }, { $ref: "b.json#/L" });
    const kinds = await run({ "o.json": o, "a.json": file("$anchor", "string"), "b.json": file("$anchor", "string") }, { "o.json": o, "a.json": file("$dynamicAnchor", "string"), "b.json": file("$dynamicAnchor", "integer") });
    assert.ok(kinds.includes("type-changed"), kinds.join());
  });
});
