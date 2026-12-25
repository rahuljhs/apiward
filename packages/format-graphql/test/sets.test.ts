/** `apiward:recommended` and `apiward:agents` for GraphQL. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { graphqlPack } from "../src/index.ts";

/** The messages of one rule. */
async function found(rule: string, text: string, others: readonly string[] = []): Promise<string[]> {
  const result = await check([{ id: "a", files: ["mem:///a.graphql"] }], { host: new MemoryHost({ "mem:///a.graphql": text }), packs: [graphqlPack], recommended: true, optional: ["agents"] });
  assert.deepEqual(result.apis[0]?.toolErrors, []);
  assert.deepEqual(result.issues.filter((i) => i.ruleId.startsWith("graphql/")).map((i) => i.ruleId), others);
  return result.issues.filter((i) => i.ruleId === rule).map((i) => i.message);
}
const query = (fields: string, more = "") => `type Query { ${fields} }\n${more}`;

describe("apiward:recommended for GraphQL", () => {
  it("wants a description for each operation", async () => {
    const text = `type Query { "All" a: Int, b: Int, _service: Int }\nextend type Query { c: Int }\ntype Mutation { d: T }\ntype T { e: Int }`;
    assert.deepEqual(await found("apiward/operation-description", text), ["Query.b has no description", "Query.c has no description", "Mutation.d has no description"]);
    assert.deepEqual(await found("apiward/operation-description", "schema { query: Q }\ntype Q { a: Int }"), ["Q.a has no description"]);
  });
  it("wants a reason for each @deprecated", async () => {
    const text = query('a(x: Int @deprecated): Int @deprecated, b: Int @deprecated(reason: "Use a"), c: Int @deprecated(reason: " ")', "enum E { ONE @deprecated }\ninput I { x: Int @deprecated }");
    assert.deepEqual((await found("apiward/deprecated-operation-explained", text)).map((m) => m.replace(" is deprecated without saying why or what replaces it", "")), ["Query.a", 'Argument "x" of Query.a', "Query.c", "E.ONE", "I.x"]);
    assert.deepEqual((await found("apiward/deprecated-operation-explained", query("a: Int", "directive @cache(ttl: Int @deprecated, maxAge: Int) on FIELD_DEFINITION"))).map((m) => m.split(" is ")[0]), ['Argument "ttl" of @cache']);
  });
});

describe("apiward:agents for GraphQL", () => {
  it("names each type once, with what isn't described", async () => {
    const text = query("o(id: ID!, by: Int): OrderConnection", `type Order { id: ID!, a: Int, "Said" b(c: Int): Int }\n"Said" type Fine { "Said" a: Int }\n"Said" input Part { a: Int }\ntype OrderConnection { nodes: [Order] }\nenum E { A }`);
    assert.deepEqual(await found("agents/type-described", text), ["type Query isn't fully described: there is no description of o(by)", "type Order isn't fully described: it has no description, and neither have a, b(c)", "input Part isn't fully described: there is no description of a", "enum E isn't fully described: it has no description"]);
    // A scalar that every schema has, and types that only sound like pages
    const other = query("o: DatabaseConnection, e: GraphEdge, f: ItemEdge", `scalar Int\n"Said" type DatabaseConnection { host: String }\n"Said" type GraphEdge { "Said" to: Int, weight: Int }\ntype ItemEdge { node: Int, cursor: String }`);
    assert.deepEqual((await found("agents/type-described", other)).map((m) => m.split(" ")[1]), ["DatabaseConnection", "GraphEdge"]);
  });
  it("tells the same problem with the same words after a part of it is corrected", async () => {
    const plain = async (text: string) => {
      const result = await check([{ id: "a", files: ["mem:///a.graphql"] }], { host: new MemoryHost({ "mem:///a.graphql": query("o: O", text) }), packs: [graphqlPack], optional: ["agents"] });
      return result.issues.map((i) => i.fingerprint);
    };
    assert.deepEqual(await plain('"Said" type O { a: Int, b: Int }'), await plain("type O { a: Int, b: Int }"));
  });
  it("finds money as a floating point number", async () => {
    const text = query("o(minPrice: Float): O", `type O { total: Float!, unitPriceNet: [Float], price: Int, "In hours" workTotal: Float, "In points" balance: Float, "The total number of hours" total2: Float, fee: Decimal }\nscalar Decimal`);
    assert.deepEqual((await found("agents/money-is-exact", text)).map((m) => m.split(" ")[0]), ["O.total", "O.unitPriceNet"]);
    const others = "type Shipment { weightTotal: Float }\ntype Review { scoreTotal: Float, total: Float }\ntype Ingredient { amount: Float }\ntype Cart { total: Float }";
    assert.deepEqual((await found("agents/money-is-exact", query("s: Shipment, r: Review, i: Ingredient, c: Cart", others))).map((m) => m.split(" ")[0]), ["Cart.total"]);
    const said = 'type A { "Including 19% VAT" total: Float }\ntype B { "In pounds" total: Float }\ntype C { "Of the last 30 days" total: Float }\ntype D { "In hours" total: Float }\ntype E { "The number of units" total: Float }\ntype F { "Floating-point amount" price: Float }';
    assert.deepEqual((await found("agents/money-is-exact", query("a: A, b: B, c: C, d: D, e: E, f: F", said))).map((m) => m.split(" ")[0]), ["A.total", "B.total", "C.total", "F.price"]);
    const pages = 'type OrderPage { items: [Int!]!, total: Float }\ntype Orders { items: [Int], hasMore: Boolean, total: Float }\ntype Cart { items: [Int], total: Float }\ntype TimeSlot { price: Float }\ntype UnitPrice { amount: Float }\ntype Booking { "The total for the number of nights booked" total: Float }';
    assert.deepEqual((await found("agents/money-is-exact", query("a: OrderPage, b: Orders, c: Cart, d: TimeSlot, e: UnitPrice, f: Booking", pages))).map((m) => m.split(" ")[0]), ["Cart.total", "TimeSlot.price", "UnitPrice.amount", "Booking.total"]);
  });
  it("finds money without a currency, wherever an operation leads", async () => {
    const text = query(
      "a: A, b: B, u: U, c(maxPrice: Int): Int, d(maxPrice: Int, currency: String): Int, e(i: In): Int",
      `type A { amount: Int, currency: String, inner: OnlyThere }\ntype OnlyThere { amount: Int }\ntype B { amount: Int, amountCents: Int, "In euros" fee: Int, price: String, "The price" oldPrice: String, both: Both, cost: Usd, rate: RateLimit, period: TimePeriod }
      type Both { balance: Decimal }\nscalar Decimal\n"US dollars" scalar Usd\nunion U = V\ntype V implements W { fee: Int }\ninterface W { fee: Int }\ninput In { amount: Int }\ntype Unused { amount: Int }
      type RateLimit { "The point cost of the query" cost: Int }\ntype TimePeriod { amount: Int }`,
    );
    assert.deepEqual((await found("agents/money-has-currency", text)).map((m) => m.replace(/^Nothing says which currency | is in$/g, "")).sort(), ["B.amount", "B.oldPrice", "Both.balance", "In.amount", "Query.c(maxPrice)", "V.fee"]);
    // The fields of Query don't explain each other
    assert.deepEqual(await found("agents/money-has-currency", query("currency(code: String): String, a: A", "type A { amount: Int }")), ["Nothing says which currency A.amount is in"]);
    // An argument can say it, for the field and all that it leads to
    assert.deepEqual(await found("agents/money-has-currency", query("p: P, shop: Shop", "type P { price(currency: String!): Int, cost(currency: String!): Money }\ntype Money { amount: Int }\ntype Shop { currency: String!, products(maxPrice: Int): Int }")), []);
    assert.deepEqual(await found("agents/money-has-currency", query("p: P", "type P { price: Int, maxConcurrency: Int }")), ["Nothing says which currency P.price is in"]);
    // One service of many has no Query
    assert.deepEqual(await found("agents/money-has-currency", "type A { amount: Int }", ["graphql/root-operation-types"]), ["Nothing says which currency A.amount is in"]);
  });
  it("finds quantities without a unit", async () => {
    const text = query("a(timeout: Int): A", 'type A { duration: Int, durationMs: Int, "In days" ttl: Int, interval: Int, frequency: String, "A relative weight" weight: Float, box: Box, timeout: Duration }\ntype Box { width: Int, weight: Int, weightUnit: String }\nscalar Duration');
    assert.deepEqual((await found("agents/quantity-has-unit", text)).map((m) => m.replace(/^Nothing says which unit | has$/g, "")).sort(), ["A.duration", "Query.a(timeout)"]);
    assert.deepEqual((await found("agents/quantity-has-unit", query("a: A, units: [String!]", "type A { duration: Interval, ttl: Int64, timeout: Point, interval: BigInt }\nscalar Interval\nscalar Int64\nscalar Point\nscalar BigInt"))).map((m) => m.replace(/^Nothing says which unit | has$/g, "")).sort(), ["A.interval", "A.ttl"]);
    assert.deepEqual(await found("agents/quantity-has-unit", query("p: P", "type P { weight(unit: U = KG): Float }\nenum U { KG }")), []);
    assert.equal((await found("agents/quantity-has-unit", query("b: B", "type B { units: [Flat!]!, timeout: Int }\ntype Flat { duration: Int }"))).length, 2);
    assert.deepEqual((await found("agents/quantity-has-unit", query("p: P, s: S", "type P { width: Int, weight: Int }\ntype S { width: Int, height: Int }"))).length, 2);
  });
  it("finds lists without a limit", async () => {
    const text = query(
      'a: [T!]!, b(first: Int): [T], c(page: Page): [T], d(ids: [ID!]!): [T], "At most 20" e: [T], f: [E!], g: C, h(filter: String): [Int], _entities: [T]',
      "type T { inner: [T] }\ninput Page { limit: Int }\nenum E { A }\ntype C { nodes: [T] }",
    );
    assert.deepEqual((await found("agents/list-has-limit", text)).map((m) => m.split(" ")[0]), ["Query.a", "Query.h"]);
    const names = async (fields: string) => (await found("agents/list-has-limit", query(fields, "enum S { A }\ninput F { size: [String!] }\nscalar PositiveInt"))).map((m) => m.split(" ")[0]?.slice(6));
    assert.deepEqual(await names("a(statuses: [S!]!): [Int], b(tags: [String!]!): [Int], c(size: String): [Int], d(filter: F): [Int], e(slugs: [String!]!): [Int], f(first: PositiveInt): [Int]"), ["a", "b", "c", "d"]);
    assert.deepEqual(await names('"Of the last 30 days" a: [Int], "Up to 100 characters each" b: [Int], "The last 24h" c: [Int], "At most 5 levels" d: [Int], "The last 12 full months" e: [Int]'), ["a", "b", "c", "d", "e"]);
    assert.deepEqual(await names('"Up to 1,000 results" a: [Int], "The last 10" b: [Int], "The latest 20 open orders" orders: [Int], "At most 5 entries" entry: [Int], "At most 20, the newest first" c: [Int]'), []);
    assert.deepEqual(await names('"Placed up to 2024-01-01" a: [Int], "Worth up to 100 euros" b: [Int], "With a maximum of 3 retries" c: [Int], "The last 30 days of orders" orders: [Int]'), ["a", "b", "c", "orders"]);
    assert.deepEqual(await names('"Of the last 30 days, up to 50 orders" orders: [Int]'), []);
    const sizes = "input Shoe { size: Int, color: String }\ninput Paging { size: Int }\ninput Part { from: Int, size: Int }";
    assert.deepEqual((await found("agents/list-has-limit", query("a(f: Shoe): [Int], b(p: Paging): [Int], c(p: Part): [Int]", sizes))).map((m) => m.split(" ")[0]), ["Query.a"]);
    const nested = "input O { paginate: P, again: O }\ninput P { page: Int, limit: Int }\ninput N { again: N }";
    assert.deepEqual((await found("agents/list-has-limit", query("a(o: O): [Int], b(n: N): [Int]", nested))).map((m) => m.split(" ")[0]), ["Query.b"]);
  });
});
