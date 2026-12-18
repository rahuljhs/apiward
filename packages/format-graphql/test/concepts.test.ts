import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, compileRules, encodePointer, MemoryHost, type Concept, type Rule } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { graphqlPack } from "../src/index.ts";

const SDL = `
type Query {
  order(id: ID!): Order
  legacyOrders: [Order] @deprecated(reason: "use order")
}
type Mutation { cancelOrder(orderId: ID!): Order }
"An order"
type Order { id: ID! total_cents: Int status: Status }
enum Status { OPEN CLOSED @deprecated }
input OrderFilter { status: Status }
`;

const OPENAPI = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Orders", version: "1", description: "Orders API" },
  paths: {
    "/orders": {
      get: {
        deprecated: true,
        parameters: [{ name: "status", in: "query", deprecated: false, schema: { $ref: "#/components/schemas/Status" } }],
        responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } } } },
      },
    },
  },
  components: {
    schemas: {
      Order: { type: "object", properties: { id: { type: "string" }, total_cents: { type: "integer" } } },
      Status: { type: "string", enum: ["OPEN", "CLOSED"] },
    },
  },
});

const host = new MemoryHost({ "mem:///schema.graphql": SDL, "mem:///openapi.json": OPENAPI });
const apis = [
  { id: "graph", files: ["mem:///schema.graphql"] },
  { id: "rest", entry: "mem:///openapi.json" },
];

function recorder(concepts: Concept[], seen: string[]): Rule {
  return {
    meta: { id: "test/concepts", category: "design", severity: "warn", why: "", docs: "" },
    create: (ctx) => {
      const visit: Record<string, (n: unknown, v: { pointer: readonly (string | number)[]; concept?: Concept }) => void> = {};
      for (const c of concepts) visit[`concept:${c}`] = (_n, v) => seen.push(`${ctx.api.id} ${c} ${encodePointer(v.pointer)}`);
      return { visit };
    },
  };
}

async function seen(concepts: Concept[]) {
  const out: string[] = [];
  await check(apis, { host, packs: [graphqlPack, openapiPack], rules: [recorder(concepts, out)] });
  return out.sort();
}

describe("shared concepts across formats (FR-FMT-4, ADR 0009)", () => {
  it("Operation: GraphQL root fields and OpenAPI operations", async () => {
    assert.deepEqual(await seen(["Operation"]), [
      "graph Operation /types/Mutation/fields/cancelOrder",
      "graph Operation /types/Query/fields/legacyOrders",
      "graph Operation /types/Query/fields/order",
      "rest Operation /paths/~1orders/get",
    ]);
  });

  it("Type, Field, Argument, EnumValue", async () => {
    const all = await seen(["Type", "Field", "Argument", "EnumValue"]);
    for (const expected of [
      "graph Type /types/Order",
      "graph Type /types/Status",
      "graph Field /types/Order/fields/total_cents",
      "graph Field /types/OrderFilter/inputFields/status",
      "graph Argument /types/Query/fields/order/args/id",
      "graph EnumValue /types/Status/values/OPEN",
      "rest Type /components/schemas/Order",
      "rest Type /components/schemas/Status",
      "rest Field /components/schemas/Order/properties/total_cents",
      "rest Argument /paths/~1orders/get/parameters/0",
      "rest EnumValue /components/schemas/Status/enum/1",
    ]) {
      assert.ok(all.includes(expected), `missing ${expected}\n${all.join("\n")}`);
    }
  });

  it("Deprecation: @deprecated and deprecated: true only; Description", async () => {
    assert.deepEqual(await seen(["Deprecation"]), [
      "graph Deprecation /types/Query/fields/legacyOrders/directives/0",
      "graph Deprecation /types/Status/values/CLOSED/directives/0",
      "rest Deprecation /paths/~1orders/get/deprecated",
    ]);
    const descriptions = await seen(["Description"]);
    assert.ok(descriptions.includes("graph Description /types/Order/description"), descriptions.join("\n"));
    assert.ok(descriptions.includes("rest Description /info/description"), descriptions.join("\n"));
  });

  it("one Tier 1 rule ({ concept: Field }) runs on both formats", async () => {
    const { rules, errors } = compileRules(
      {
        "acme/field-camel-case": {
          severity: "warn",
          message: "Field {{property}} should be camelCase",
          given: { concept: "Field" },
          then: { field: "@key", function: "casing", type: "camel" },
        },
      },
      { baseUri: "mem:///.apiward.yaml" },
    );
    assert.deepEqual(errors, []);
    const result = await check(apis, { host, packs: [graphqlPack, openapiPack], rules });
    assert.deepEqual(
      result.issues.filter((i) => i.ruleId === "acme/field-camel-case").map((i) => `${i.api} ${i.location.pointer}`).sort(),
      ["graph /types/Order/fields/total_cents", "rest /components/schemas/Order/properties/total_cents"],
    );
  });

  it("unknown concepts are a plain-language definition error", () => {
    const { errors } = compileRules({ "acme/x": { message: "m", given: { concept: "Widget" }, then: { function: "truthy" } } }, { baseUri: "mem:///c.yaml" });
    assert.match(errors[0]?.message ?? "", /"concept" must be one of: Operation, Type, Field/);
  });

  it("resolveName: GraphQL type names and OpenAPI components", async () => {
    const got: string[] = [];
    const probe: Rule = {
      meta: { id: "test/resolve", category: "design", severity: "warn", why: "", docs: "" },
      create: (ctx) => {
        for (const name of ["Order", "responses/Nope", "Missing"]) {
          const t = ctx.resolveName(name);
          got.push(`${ctx.api.id} ${name} ${t ? encodePointer(t.pointer) : "-"}`);
        }
        return { visit: {} };
      },
    };
    await check(apis, { host, packs: [graphqlPack, openapiPack], rules: [probe] });
    assert.deepEqual(got.sort(), [
      "graph Missing -",
      "graph Order /types/Order",
      "graph responses/Nope -",
      "rest Missing -",
      "rest Order /components/schemas/Order",
      "rest responses/Nope -",
    ]);
  });
});
