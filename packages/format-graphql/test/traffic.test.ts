import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, TrafficCheck, type Exchange } from "@apiward/engine";
import { graphqlPack } from "../src/index.ts";
import { parseQuery } from "../src/syntax/query.ts";

const SCHEMA = `
type Query {
  "Newest first"
  orders(first: Int = 10, status: Status, filter: Filter): [Order!]!
  order(id: ID!): Order
  search(text: String!): [Result]
  node(id: ID!): Node
  me: User!
  grid: [[Int!]]
  only: Single
}
type Mutation { pay(input: Pay!): Order, tag(names: [String!]!): Boolean }
type Subscription { paid: Order }
interface Node { id: ID! }
type Order implements Node { id: ID!, status: Status!, total: Float, count: Int, user: User!, note(long: Boolean!): String, placed: Date, next: Order }
type User implements Node { id: ID!, name: String!, friend: User }
interface Lonely { id: ID! }
type Alone implements Lonely { id: ID!, name: String }
type Single { one: Lonely }
union Result = Order | User
enum Status { OPEN DONE }
scalar Date
input Filter { status: Status, min: Float, and: [Filter!], page: Page = { size: 5 } }
input Page { size: Int! }
input Pay @oneOf { card: String, cash: Int }
`;
const graph = await graphqlPack.assemble("mem:///s.graphql", new MemoryHost({ "mem:///s.graphql": SCHEMA }));

/** For the only API that there is. False if nothing of the request is in the schema. */
function give(check: TrafficCheck, exchange: Exchange): "sure" | "unsure" | false {
  const result = check.traffic.sites[0]!.compare(exchange, "/graphql");
  if (!("deviations" in result)) return false;
  check.add(result, exchange);
  return result.unsure === true ? "unsure" : "sure";
}

interface Sent { query?: unknown; variables?: unknown; operationName?: unknown; body?: string | undefined; method?: string; url?: string; type?: string; status?: number; answerType?: string }
/** `answer`: text as it was sent, or JSON. */
function run(sent: string | Sent, answer: unknown, endpoint?: string) {
  const s: Sent = typeof sent === "string" ? { query: sent } : sent;
  const { query, variables, operationName } = s;
  const exchange: Exchange = {
    at: "line 1", method: s.method ?? "POST", path: "/graphql", query: s.url ?? "", status: s.status ?? 200,
    headers: { "content-type": s.type ?? "application/json" },
    ...("body" in s ? (s.body === undefined ? {} : { body: s.body }) : { body: s.method === "GET" ? "" : JSON.stringify({ query, variables, operationName }) }),
    answerHeaders: { "content-type": s.answerType ?? "application/json; charset=utf-8" },
    ...(answer === undefined ? {} : { answerBody: typeof answer === "string" ? answer : JSON.stringify(answer) }),
  };
  const traffic = graphqlPack.traffic!(graph, "2025", endpoint === undefined ? {} : { endpoint });
  const check = new TrafficCheck(graph, traffic);
  const fits = give(check, exchange);
  const issues = check.issues({ api: "a", format: "graphql", context: "dev" });
  const found = issues.filter((i) => i.ruleId !== "traffic/not-covered");
  return { fits, check, summary: check.summary(), found, open: issues.filter((i) => i.ruleId === "traffic/not-covered"), messages: found.map((i) => `${i.ruleId.slice(8)}: ${i.message.replace(/ \((?:line 1|\d+ times, first in line 1)\)$/, "")}`).sort() };
}
const messages = (sent: string | Sent, answer: unknown) => run(sent, answer).messages;
const data = (d: unknown) => ({ data: d });
const accepts = (what: string) => `wrong-request-refused: The API accepts a wrong request: ${what}; it answered 200`;

/** The messages about a query and its data, for another schema. */
async function comparer(text: string) {
  const other = await graphqlPack.assemble("mem:///o.graphql", new MemoryHost({ "mem:///o.graphql": text }));
  return (query: string, answer: object, variables?: object) => {
    const traffic = graphqlPack.traffic!(other, "2025", {});
    const check = new TrafficCheck(other, traffic);
    give(check, { at: "line 1", method: "POST", path: "/graphql", query: "", status: 200, headers: {}, body: JSON.stringify({ query, variables }), answerHeaders: {}, answerBody: JSON.stringify({ data: answer }) });
    return check.issues({ api: "a", format: "graphql", context: "dev" }).filter((i) => i.ruleId !== "traffic/not-covered").map((i) => i.message);
  };
}

describe("GraphQL traffic: data", () => {
  it("follows aliases, fragments and selections that are merged", () => {
    const query = `query($id: ID!) { a: order(id: $id) { ...Line user { id } } b: order(id: 2) { ... on Order { nr: id } ... on Node { id } ... { count } } a: order(id: $id) { user { name } } }
      fragment Line on Order { id status next { ...Short } } fragment Short on Node { id }`;
    const variables = { id: "1" };
    const good = { a: { id: "1", status: "OPEN", next: { id: "3" }, user: { id: "u", name: "n" } }, b: { nr: "2", id: "2", count: 3 } };
    const { messages: none, summary, open } = run({ query, variables }, data(good));
    assert.deepEqual(none, []);
    assert.deepEqual([summary.requests, summary.operations, summary.answers], [1, { covered: 1, all: 9 }, { covered: 0, all: 0 }]);
    assert.ok(open.some((i) => i.message === "No request for Mutation.pay" && i.location.pointer === "/types/Mutation/fields/pay"));
    assert.deepEqual(messages({ query, variables }, data({ a: { ...good.a, user: { id: "u" }, next: {} }, b: { ...good.b, id: 2 } })), [
      "body-valid: An answer has no Order.id, which the request asks for",
      "body-valid: An answer has no User.name, which the request asks for",
      "body-valid: Order.id must be ID, and an answer has a whole number",
    ]);
  });
  it("points at the name or the type in the schema", () => {
    const { found, open } = run("{ order(id: 1) { total id } }", data({ order: { total: "1" } }));
    const text = (line: number, column: number) => SCHEMA.split("\n")[line - 1]!.slice(column - 1).split(/\b/)[0];
    assert.deepEqual(found.map(({ location: { pointer, range } }) => [pointer, text(range.start.line, range.start.column)]), [["/types/Order/fields/id", "id"], ["/types/Order/fields/total/type", "Float"]]);
    const orders = open.find((i) => i.message.endsWith("Query.orders"))!;
    assert.equal(text(orders.location.range.start.line, orders.location.range.start.column), "orders", "and not at the description");
  });
  it("checks scalars, enums and lists, and nothing of custom scalars", () => {
    const one = (field: string, value: unknown) => messages(`{ order(id: 1) { ${field} } }`, data({ order: { [field]: value } })).map((m) => m.replace(/^body-valid: Order\.\w+ /, ""));
    assert.deepEqual([one("total", 1), one("total", 1.5), one("count", 2 ** 31 - 1), one("status", "DONE"), one("placed", { any: [1] }), one("placed", 5), one("total", null)].flat(), []);
    assert.deepEqual(one("count", 1.5), ["must be Int, and an answer has a number with a fraction"]);
    assert.deepEqual(one("count", 2 ** 31), ["must be Int, and an answer has a number that is out of its range"]);
    assert.deepEqual(one("status", "open"), ["must be Status, which is one of OPEN, DONE, and an answer has another value"]);
    assert.deepEqual(one("total", [1]), ["must be Float, and an answer has a list"]);
    assert.deepEqual(messages("{ order(id: 1) { id } }", data({ order: [] })), ["body-valid: Query.order must be Order, and an answer has a list"]);
    assert.deepEqual(messages("{ grid }", data({ grid: [[1], null, [null, "x"], 3] })), [
      "body-valid: An item of Query.grid must be Int!, and an answer has null without an error that explains it",
      "body-valid: An item of Query.grid must be Int, and an answer has a text",
      "body-valid: An item of Query.grid must be [Int!], and an answer has a whole number",
    ]);
  });
  it("finds what nobody asked for", () => {
    assert.deepEqual(messages("{ order(id: 1) { nr: id } }", data({ order: { nr: "1", id: "1", "sk-secret": 1 } })), [
      "body-valid: An answer has Order.id, which the request doesn't ask for",
      "body-valid: An answer has a field in Order that the request doesn't ask for, and that the contract doesn't have",
    ]);
  });
  it("takes the type of a union or an interface from __typename, and says nothing without it", () => {
    const search = (fields: string, item: unknown) => messages(`{ search(text: "x") { ${fields} } }`, data({ search: [item] }));
    const both = "... on Order { total id } ... on User { name id }";
    assert.deepEqual(search(`__typename ${both}`, { __typename: "User", name: "n", id: "1" }), []);
    assert.deepEqual(search(`kind: __typename ${both}`, { kind: "User", total: 1, id: "1" }), ["body-valid: An answer has User.name, which the request asks for", "body-valid: An answer has a field in User that the request doesn't ask for, and that the contract doesn't have"].map((m) => m.replace("An answer has User.name", "An answer has no User.name")).sort());
    assert.deepEqual(search(`__typename ${both}`, { __typename: "Secret" }), ["body-valid: An item of Query.search is Result, and the __typename in an answer isn't one of its types"]);
    // Either type, or a third one that has none of the fields
    for (const item of [{ total: 1, id: "1" }, { name: "n", id: "1" }, {}, null]) assert.deepEqual(search(both, item), []);
    assert.deepEqual(search(both, { extra: 1 }).length, 1);
    assert.deepEqual(search("... on Order { __typename total }", { __typename: "Order" }), ["body-valid: An answer has no Order.total, which the request asks for"]);
    // The same name can be for two fields if they are for different types
    assert.deepEqual(search("... on Order { x: total } ... on User { x: name }", { x: true }), []);
  });
  it("knows the fields of an interface without the type, and the type if there is only one", () => {
    const node = (fields: string, value: unknown) => messages(`{ node(id: 1) { ${fields} } }`, data({ node: value }));
    assert.deepEqual(node("id ... on User { name }", { id: "1" }), []);
    assert.deepEqual(node("id ... on User { name }", { name: "n" }), ["body-valid: An answer has no Node.id, which the request asks for"]);
    assert.deepEqual(node("... on User { name }", { name: 5 }), ["body-valid: User.name must be String, and an answer has a whole number"]);
    assert.deepEqual(messages("{ only { one { id ... on Alone { name } } } }", data({ only: { one: { id: "1" } } })), ["body-valid: An answer has no Alone.name, which the request asks for"]);
  });
  it("takes a fragment for certain if one of its places is", async () => {
    const text = "type Query { res: Res }\ninterface Node { id: ID }\ninterface Res implements Node { id: ID, name: String }\ntype A implements Res & Node { id: ID, name: String }\ntype B implements Res & Node { id: ID, name: String }\n";
    const of = await comparer(text);
    for (const [first, second] of [["Res", "Node"], ["Node", "Res"]]) {
      const query = `{ res { ... on ${first} { ...F } ... on ${second} { ...F } } } fragment F on Res { name }`;
      assert.deepEqual([of(query, { res: {} }), of(query, { res: { name: "n" } })], [["An answer has no Res.name, which the request asks for (line 1)"], []], first);
    }
    assert.deepEqual(of("{ res { ... on Node { ...F } } } fragment F on Res { name }", { res: {} }), [], "nothing says that it is a Res");
  });
  it("follows @skip and @include, with variables and their defaults", () => {
    const query = "query($a: Boolean!, $b: Boolean = true, $c: Boolean) { order(id: 1) { id @skip(if: $a) total @include(if: $b) ...F @include(if: false) status @skip(if: true) @include(if: true) } } fragment F on Order { count }";
    assert.deepEqual(messages({ query, variables: { a: true } }, data({ order: { total: 1 } })), []);
    assert.deepEqual(messages({ query, variables: { a: false, b: false } }, data({ order: { id: "1" } })), []);
    assert.deepEqual(messages({ query, variables: { a: false } }, data({ order: { count: 1 } })), ["An answer has Order.count, which the request doesn't ask for", "An answer has no Order.id, which the request asks for", "An answer has no Order.total, which the request asks for"].map((m) => `body-valid: ${m}`));
    // One that has no value: the field can be there or not
    for (const order of [{}, { id: "1" }]) assert.deepEqual(messages("query($a: Boolean) { order(id: 1) { id @skip(if: $a) } }", data({ order })).filter((m) => m.startsWith("body")), []);
  });
  it("checks introspection", () => {
    const query = "{ __typename __schema { queryType { name } types { name kind fields { name type { kind name ofType { name } } } } } __type(name: \"Order\") { name legacy } }";
    const type = { kind: "OBJECT", name: "A", ofType: null };
    const good = { __typename: "Query", __schema: { queryType: { name: "Query" }, types: [{ name: "A", kind: "OBJECT", fields: [{ name: "a", type }] }] }, __type: null };
    assert.deepEqual([run(query, data(good)).messages, run(query, data(good)).summary.operations.covered], [[], 0]);
    assert.deepEqual(messages(query, data({ ...good, __typename: "Mutation", __schema: { queryType: null, types: [] } })), ["body-valid: Query.__typename must be the name of the type, and an answer has something else", "body-valid: __Schema.queryType must be __Type!, and an answer has null without an error that explains it"]);
  });
});

describe("GraphQL traffic: errors", () => {
  const error = (path?: unknown) => ({ message: "secret", ...(path !== undefined ? { path } : {}) });
  const nothing = (what: string) => `body-valid: ${what}, and an answer has null without an error that explains it`;
  it("takes a null that an error explains, and no other one where the schema has none", () => {
    const query = "{ orders { id user { name } next { user { name } } } }";
    const order = { id: "1", user: { name: "n" }, next: null };
    // The error is in a field that can't be null, so the next parent that can is null
    const partial = run(query, { data: { orders: [order] }, errors: [error(["orders", 0, "next", "user", "name"])] });
    assert.deepEqual([partial.messages, partial.summary.failed, partial.summary.operations.covered], [[], 1, 1]);
    assert.deepEqual(messages(query, { data: { orders: [{ ...order, user: null }] }, errors: [error(["orders", 0, "user", "name"])] }), []);
    assert.deepEqual(messages(query, { data: { orders: [order, { ...order, user: null }] }, errors: [error(["orders", 0, "user"])] }), [nothing("Order.user must be User!")]);
    assert.deepEqual(messages(query, { data: { orders: [{ ...order, user: null }] }, errors: [error()] }), [nothing("Order.user must be User!")]);
    assert.deepEqual(messages(query, data({ orders: [null] })), [nothing("An item of Query.orders must be Order!")]);
    assert.deepEqual(messages(query, { data: null, errors: [error(["orders"])] }), []);
  });
  it("doesn't count a field as covered if an error took its place", () => {
    const covered = (query: string, answer: object) => run(query, answer).summary.operations.covered;
    const me = { me: { id: "1" } };
    assert.equal(covered("{ me { id } order(id: 1) { id } }", { data: { ...me, order: null }, errors: [error(["order"])] }), 1);
    assert.equal(covered("{ me { id } o: order(id: 1) { id } }", { data: { ...me, o: null }, errors: [error(["o"])] }), 1);
    assert.equal(covered("{ me { id } order(id: 1) { id } }", { data: { ...me, order: null }, errors: [error(["order", "id"])] }), 1);
    const open = (answer: object) => run("{ me { id } }", answer).open.map((i) => i.message).filter((m) => m.includes("Query.me"));
    assert.deepEqual(open({ data: { me: null }, errors: [error(["me"])] }), ["No request for Query.me got data"]);
    // One that doesn't say where it was can be the reason for each null
    assert.equal(covered("{ me { id } }", { data: { me: null }, errors: [error()] }), 0);
    assert.equal(covered("{ me { id } order(id: 1) { id } }", { data: { ...me, order: null }, errors: [error()] }), 1);
    // Null is an answer, too, and so is what has an error only in a part of it
    assert.equal(covered("{ me { id } order(id: 1) { id } }", { data: { ...me, order: null } }), 2);
    assert.equal(covered("{ me { id } order(id: 1) { total } }", { data: { ...me, order: { total: null } }, errors: [error(["order", "total"])] }), 2);
    assert.equal(covered("{ a: order(id: 1) { id } b: order(id: 2) { id } }", { data: { a: null, b: { id: "2" } }, errors: [error(["a"])] }), 1);
  });
  it("takes no HTTP 200 for a success, and finds answers that aren't GraphQL's", () => {
    const of = (answer: unknown, more: Sent = {}) => messages({ query: "{ me { id } }", ...more }, answer);
    const only = (what: string) => [`body-valid: An answer ${what}`];
    assert.deepEqual(of({ errors: [error()] }), []);
    assert.equal(run("{ me { id } }", { errors: [error()] }).summary.operations.covered, 0);
    assert.deepEqual(of({ data: null }), only('has null as "data", and no error that explains it'));
    assert.deepEqual(of({}), only('has neither "data" nor "errors"'));
    assert.deepEqual(of([]), only("is not a JSON object"));
    assert.deepEqual(of({ data: [] }), only('has "data" that isn\'t an object'));
    assert.deepEqual(of("{"), only("is not valid JSON"));
    assert.deepEqual(of(""), only("has no body"));
    assert.deepEqual(of({ errors: "no" }), only('has "errors" that aren\'t a list'));
    assert.deepEqual(of({ errors: [] }), only('has "errors" without an error in it'));
    assert.deepEqual(of({ errors: [{ code: 1 }] }), only('has an error without a "message"'));
    assert.deepEqual(of({ errors: [{ message: "", path: "me" }] }), only('has an error whose "path" isn\'t a list of names and numbers'));
    assert.deepEqual(of("<h1>", { answerType: "text/html" }), ["media-type-documented: An answer is text/html, and GraphQL answers in application/json or application/graphql-response+json"]);
  });
  it("takes an error of a gateway for what it is, unless the media type says that it is GraphQL's", () => {
    for (const answer of ["<h1>", "", '{"error":"no"}', '{"errors":"no"}']) for (const answerType of ["text/html", "application/json"]) assert.deepEqual(messages({ query: "{ me { id } }", status: 502, answerType }, answer), []);
    for (const status of [101, 302, 304, 401, 502]) {
      const { check, summary, fits } = run({ query: "{ me { id } }", status }, status === 401 ? { errors: "no" } : "");
      assert.deepEqual([check.matched, check.compared, summary.failed, Object.keys(summary.unchecked), fits], [0, 0, undefined, [status < 400 ? "answers without a result, such as redirects" : "errors that don't come from GraphQL"], "sure"]);
    }
    const graphql = { query: "{ me { id } }", status: 400, answerType: "application/graphql-response+json" };
    assert.deepEqual(messages(graphql, { errors: [error()] }), []);
    assert.deepEqual(messages(graphql, { message: "no" }), ['body-valid: An answer has neither "data" nor "errors"']);
    assert.deepEqual(messages({ ...graphql, status: 200 }, data({ me: { id: 1 } })), ["body-valid: User.id must be ID, and an answer has a whole number"]);
  });
});

describe("GraphQL traffic: Apollo Federation", () => {
  const LINK = 'extend schema @link(url: "https://specs.apollo.dev/federation/v2.3", import: ["@key"])\n';
  const TYPES = 'type Query { me: User }\ntype User @key(fields: "id") { id: ID!, name: String }\ntype Order @key(fields: "id") @key(fields: "nr") { id: ID!, nr: Int }\ntype Email @key(fields: "at", resolvable: false) { at: ID! }\ntype Plain { a: Int }\n';
  const ENTITIES = "query($r: [_Any!]!) { _entities(representations: $r) { __typename ... on User { name } ... on Order { nr } } }";
  const r = [{ __typename: "User", id: "1" }];
  it("has the fields that a subgraph gets without writing them", async () => {
    for (const text of [LINK + TYPES, TYPES]) {
      const of = await comparer(text);
      assert.deepEqual(of("{ _service { sdl } }", { _service: { sdl: "type Query" } }), []);
      assert.deepEqual(of(ENTITIES, { _entities: [{ __typename: "User", name: "n" }, { __typename: "Order", nr: 1 }, null] }, { r }), []);
      assert.deepEqual(of("{ _service { sdl } }", { _service: { sdl: 1 } }), ["_Service.sdl must be String, and an answer has a whole number (line 1)"]);
      assert.deepEqual(of(ENTITIES, { _entities: [{ __typename: "Order", nr: "x" }] }, { r }), ["Order.nr must be Int, and an answer has a text (line 1)"]);
      assert.deepEqual(of(ENTITIES, { _entities: [{ __typename: "Email" }] }, { r }), ["An item of Query._entities is _Entity, and the __typename in an answer isn't one of its types (line 1)"]);
      assert.deepEqual(of("{ _entities { __typename } }", { _entities: [] }), ['The API accepts a wrong request: Query._entities needs the argument "representations", and it is missing; it answered 200 (line 1)']);
    }
  });
  it("has the types that a subgraph only extends", async () => {
    const both = `query($r: [_Any!]!) { me { id } ${ENTITIES.slice(ENTITIES.indexOf("_entities"))}`;
    const answer = (id: unknown) => ({ me: { id }, _entities: [{ __typename: "User", name: "n" }] });
    const of = await comparer('extend type Query { me: User }\nextend type User @key(fields: "id") { id: ID! @external, name: String }\ntype Order @key(fields: "nr") { nr: Int }');
    assert.deepEqual([of(both, answer("1"), { r }), of(both, answer(1), { r })], [[], ["User.id must be ID, and an answer has a whole number (line 1)"]]);
    // It gets a Query even without that
    const none = await comparer('type User @key(fields: "id") { id: ID!, name: String }');
    assert.deepEqual(none("query($r: [_Any!]!) { _entities(representations: $r) { ... on User { name } } }", { _entities: [{ name: 1 }] }, { r }), ["User.name must be String, and an answer has a whole number (line 1)"]);
  });
  it("knows the Query that a subgraph doesn't write down, also by its name", async () => {
    for (const more of ["", "\ntype Mutation { rename(id: ID!): User }"]) {
      const of = await comparer(`type User @key(fields: "id") { id: ID!, name: String }${more}`);
      const query = "query($r: [_Any!]!) { ... on Query { __typename _entities(representations: $r) { ...U } } ...Q } fragment Q on Query { _service { sdl } } fragment U on User { name }";
      assert.deepEqual(of(query, { __typename: "Query", _entities: [{ name: "n" }], _service: { sdl: "" } }, { r }), []);
      assert.deepEqual(of("{ ...Q } fragment Q on Query { __typename _service { sdl } }", { __typename: "Root", _service: { sdl: 1 } }), ["Query.__typename must be the name of the type, and an answer has something else (line 1)", "_Service.sdl must be String, and an answer has a whole number (line 1)"]);
      if (more !== "") assert.deepEqual(of("mutation { __typename ... on Mutation { rename(id: 1) { name } } }", { __typename: "Mutation", rename: { name: 5 } }), ["User.name must be String, and an answer has a whole number (line 1)"]);
    }
    const explicit = await comparer('schema { mutation: M }\ntype M { a: User }\ntype User @key(fields: "id") { id: ID! }');
    assert.deepEqual(explicit("{ ... on Query { _service { sdl } } }", { _service: { sdl: "" } }), []);
  });
  it("knows its own names for @key", async () => {
    for (const [link, key] of [['import: [{ name: "@key", as: "@id" }]', "@id"], ['as: "fed"', "@fed__key"], ["", "@federation__key"]]) {
      const of = await comparer(`extend schema @link(url: "https://specs.apollo.dev/federation/v2.3" ${link})\ntype Query { a: Int }\ntype User ${key}(fields: "id") { id: ID!, name: String }`);
      assert.deepEqual(of("query($r: [_Any!]!) { _entities(representations: $r) { ... on User { name } } }", { _entities: [{ name: 1 }] }, { r }), ["User.name must be String, and an answer has a whole number (line 1)"], key);
    }
  });
  it("leaves them out of other schemas, and entities if there are none", async () => {
    const plain = await comparer("type Query { a: Int }");
    assert.deepEqual(plain("{ a _service { sdl } }", { a: 1, _service: { sdl: "" } }), ["The API has Query._service, and the contract doesn't; it answered 200 (line 1)"]);
    const none = await comparer(`${LINK}type Query { a: Int }`);
    assert.deepEqual(none("{ a _service { sdl } }", { a: 1, _service: { sdl: "" } }), []);
    assert.deepEqual(none("{ a _entities(representations: []) { __typename } }", { a: 1, _entities: [] }), ["The API has Query._entities, and the contract doesn't; it answered 200 (line 1)"]);
    // What the schema says itself counts
    const own = await comparer(`${LINK}type Query { a: Int, _service: Mine }\ntype Mine { sdl: Int }`);
    assert.deepEqual(own("{ _service { sdl } }", { _service: { sdl: 1 } }), []);
  });
  it("counts entities as compared, and takes only those of its own types for its own", async () => {
    const other = await graphqlPack.assemble("mem:///f.graphql", new MemoryHost({ "mem:///f.graphql": TYPES }));
    const add = (query: string, answer: object) => {
      const traffic = graphqlPack.traffic!(other, "2025", {});
      const check = new TrafficCheck(other, traffic);
      return [give(check, { at: "", method: "POST", path: "/graphql", query: "", status: 200, headers: {}, body: JSON.stringify({ query, variables: { r } }), answerHeaders: {}, answerBody: JSON.stringify({ data: answer }) }), check.matched, check.summary().operations.all];
    };
    assert.deepEqual(add(ENTITIES, { _entities: [{ __typename: "User", name: "n" }] }), ["sure", 1, 1]);
    assert.deepEqual(add("{ _service { sdl } }", { _service: { sdl: "" } }), ["unsure", 0, 1]);
    assert.deepEqual(add("query($r: [_Any!]!) { _entities(representations: $r) { ... on Other { a } } }", { _entities: [{ a: 1 }] })[0], false);
  });
});

describe("GraphQL traffic: requests", () => {
  const me = data({ me: { id: "1" } });
  it("chooses the operation as the specification says", () => {
    const two = "query A { me { id } } query B { order(id: 1) { id } }";
    assert.deepEqual(messages({ query: two, operationName: "A" }, me), []);
    assert.deepEqual(messages({ query: "query A { me { id } }", operationName: null }, me), []);
    const wrong = (sent: Sent) => messages(sent, me);
    assert.deepEqual(wrong({ query: two }), [accepts("its query has several operations, and it doesn't name one")]);
    assert.deepEqual(wrong({ query: two, operationName: "secret" }), [accepts("its operationName isn't one of the operations in its query")]);
    assert.deepEqual(wrong({ query: "query A { me { id } } query A { me { id } }", operationName: "A" }), [accepts("several operations of its query have the name that it asks for")]);
    assert.deepEqual(wrong({ query: "fragment F on User { id }" }), [accepts("its query has no operation")]);
    assert.deepEqual(wrong({ query: "{ me {\n id(a: 'secret') } }" }), [accepts("its query isn't valid GraphQL from line 2, column 8 on")]);
    assert.deepEqual(wrong({ query: "" }), [accepts("its query isn't valid GraphQL from line 1, column 1 on")]);
    assert.deepEqual(wrong({ query: 5 }), [accepts("its query isn't a text")]);
    assert.deepEqual(wrong({ body: "{" }), [accepts("its body isn't valid JSON")]);
    assert.deepEqual(wrong({ query: "{ me { id } }", variables: [1] }), [accepts("its variables aren't an object")]);
  });
  it("counts wrong requests that got an error, as they should", () => {
    for (const sent of [{ query: "{" }, { query: "{ nothing: me { nothing } }" }, { query: "query A { me { id } } query B { me { id } }" }]) {
      const refused = run({ ...sent, status: 400 }, '{"error":"no"}');
      assert.deepEqual([refused.messages, refused.summary.refused, refused.check.compared], [[], 1, 0], "not by GraphQL, and refused");
      const { messages: none, summary } = run(sent, { errors: [{ message: "no" }] });
      assert.deepEqual([none, summary.refused, summary.failed], [[], 1, 1]);
    }
  });
  it("finds fields and arguments that the schema doesn't have", () => {
    assert.deepEqual(messages('{ me { id nick(a: "secret") { b } } }', data({ me: { id: "1", nick: "x" } })), [accepts('User has no field "nick"')]);
    assert.deepEqual(messages("{ me { id } later { id } }", data({ me: { id: "1" }, later: {} })), ["operation-documented: The API has Query.later, and the contract doesn't; it answered 200"]);
    assert.deepEqual(messages('{ me(token: "secret") { id } order { note } }', data({ me: { id: "1" }, order: null })), [accepts('Order.note needs the argument "long", and it is missing'), accepts('Query.me has no argument "token"'), accepts('Query.order needs the argument "id", and it is missing')]);
    assert.deepEqual(messages("{ me orders { id { a } } }", data({ me: {}, orders: [] })), [accepts("Order.id is ID!, which has no fields to ask for"), accepts("Query.me is User!, and the request doesn't say which fields it wants")]);
    assert.deepEqual(messages("{ me { id ...A ...No ... on Ghost { x } } } fragment A on User { ...B } fragment B on User { ...A }", me), [accepts("a fragment contains itself"), accepts("a fragment is for Ghost, which the contract doesn't have"), accepts('the fragment "No" isn\'t in its query')]);
  });
  it("knows the arguments of fields whose long names start alike", async () => {
    const long = "a".repeat(90);
    const of = await comparer(`type Query { ${long}1: Int, ${long}2(id: ID!): Int }`);
    assert.deepEqual(of(`{ ${long}1 ${long}2 }`, { [`${long}1`]: 1, [`${long}2`]: 1 }).map((m) => m.replace(/a{70,}…/, "a…")), ['The API accepts a wrong request: Query.a… needs the argument "id", and it is missing; it answered 200 (line 1)']);
  });
  it("checks values in the query", () => {
    const of = (args: string) => messages(`{ orders(${args}) { id } }`, data({ orders: [] })).map((m) => m.replace(accepts("").slice(0, -"; it answered 200".length), "").replace("; it answered 200", ""));
    assert.deepEqual([of("first: 1, status: OPEN"), of("first: null"), of("filter: { min: 1, and: { status: DONE }, page: { size: 1 } }"), of("filter: { and: [{ and: [] }] }")].flat(), []);
    assert.deepEqual(of('first: "secret"'), ["Query.orders(first) takes Int, and it got a text"]);
    assert.deepEqual(of("first: 3000000000"), ["Query.orders(first) takes Int, and it got a number that is out of its range"]);
    assert.deepEqual(of('status: "OPEN"'), ["Query.orders(status) takes Status, which is one of OPEN, DONE, and it got a text"]);
    assert.deepEqual(of("status: SECRET"), ["Query.orders(status) takes Status, which is one of OPEN, DONE, and it got another value"]);
    assert.deepEqual(of("filter: { and: [null, 5], page: {}, size: 1 }"), ['Filter has no field "size"', "Page.size is required, and it is missing", "an item of Filter.and takes Filter!, and it got null", "an item of Filter.and takes Filter, and it got a whole number"].sort());
    assert.deepEqual(of("first: 1, first: 2"), ["an argument of Query.orders is there twice"]);
    const pay = (input: string) => messages(`mutation($c: String) { pay(input: ${input}) { id } }`, data({ pay: null })).length;
    assert.deepEqual(["{ card: \"1\" }", "{}", "{ card: null }", "{ card: \"1\", cash: 1 }", "{ card: $c }"].map(pay), [0, 1, 1, 1, 1]);
  });
  it("checks variables: their types, their values and where they are used", () => {
    const of = (declared: string, use: string, variables?: unknown) => messages({ query: `query(${declared}) { orders(${use}) { id } }`, variables }, data({ orders: [] })).map((m) => m.replace(accepts("").slice(0, -"; it answered 200".length), "").replace("; it answered 200", ""));
    assert.deepEqual([
      of("$n: Int", "first: $n", { n: 1, more: "ignored" }), of("$n: Int!", "first: $n", { n: 1 }), of("$n: Int! = 3", "first: $n"), of("$n: Int", "first: $n"),
      of("$f: Filter", "filter: $f", { f: { status: "OPEN", and: { min: 1.5 } } }), of("$s: Status, $m: Float", "filter: { status: $s, and: [{ min: $m }] }", { s: "DONE", m: 1 }), of("$p: Int = 1", "filter: { page: { size: $p } }"),
    ].flat(), []);
    assert.deepEqual(of("$n: Int!", "first: $n"), ['the variable "$n" is Int!, and it is missing']);
    assert.deepEqual(of("$n: Int!", "first: $n", { n: null }), ['the variable "$n" takes Int!, and it got null']);
    assert.deepEqual(of("$n: Int", "first: $n", { n: "secret" }), ['the variable "$n" takes Int, and it got a text']);
    assert.deepEqual(of("$n: String", "first: $n"), ['Query.orders(first) takes Int, and the variable "$n" is String']);
    assert.deepEqual(of("$p: Int", "filter: { page: { size: $p } }"), ['Page.size takes Int!, and the variable "$p" is Int']);
    assert.deepEqual(of("$n: Int", "first: $m"), ['the variable "$m" isn\'t declared']);
    assert.deepEqual(of("$n: Order", "first: 1"), ['the variable "$n" is Order, which can\'t be sent']);
    assert.deepEqual(of("$n: Ghost", "first: 1"), ['the variable "$n" is Ghost, which the contract doesn\'t have']);
    assert.deepEqual(of("$f: Filter", "filter: $f", { f: { and: [{ status: "secret" }], page: { size: 1.5 }, x: 1 } }), ["Filter got a field that the contract doesn't have", "Filter.status takes Status, which is one of OPEN, DONE, and it got another value", "Page.size takes Int, and it got a number with a fraction"]);
  });
  it("never shows the names of what somebody sent, and says it once", () => {
    const sent = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`anna${i}@example.com`, true]));
    for (const type of ["Filter", "Filter!"]) {
      for (const f of [sent, { and: [sent] }]) {
        const found = messages({ query: `query($f: ${type}) { orders(filter: $f) { id } }`, variables: { f } }, data({ orders: [] }));
        assert.ok(found.length > 0 && found.every((m) => !m.includes("anna")), found.join("\n"));
        assert.equal(found.filter((m) => m.includes("Filter got a field that the contract doesn't have")).length, 1, found.join("\n"));
      }
    }
  });
  it("names what it got, and a range only for numbers", () => {
    const of = (query: string, variables?: unknown) => messages({ query, variables }, data(query.includes("search") ? { search: null } : { order: null })).map((m) => m.replace("wrong-request-refused: The API accepts a wrong request: ", "").replace("; it answered 200", ""));
    assert.deepEqual(of("{ search(text: 5) { __typename } }"), ["Query.search(text) takes String, and it got a whole number"]);
    assert.deepEqual(of("query($t: String!) { search(text: $t) { __typename } }", { t: 5 }), ['the variable "$t" takes String, and it got a whole number']);
    assert.deepEqual(of("{ order(id: 1) { note(long: 1) } }"), ["Order.note(long) takes Boolean, and it got a whole number"]);
    assert.deepEqual(of("query($b: Boolean!) { order(id: 1) { note(long: $b) } }", { b: 3_000_000_000 }), ['the variable "$b" takes Boolean, and it got a whole number']);
    assert.deepEqual(of("query($n: Int) { order(id: 1) { id } }", { n: 3_000_000_000 }), ['the variable "$n" takes Int, and it got a number that is out of its range']);
  });
  it("reads what is in the address", () => {
    const get = (url: string, answer: unknown = me) => run({ method: "GET", url }, answer);
    assert.deepEqual(get(`query=${encodeURIComponent("query($i: ID!) { order(id: $i) { id } me { id } }")}&variables=${encodeURIComponent('{"i":"a b"}')}`, data({ order: null, me: { id: "1" } })).messages, []);
    assert.deepEqual(get("query=query+A+{me{id}}&operationName=B").messages, [accepts("its operationName isn't one of the operations in its query")]);
    assert.deepEqual(get("query={me{id}}&variables={").messages, [accepts("its variables aren't valid JSON")]);
    assert.deepEqual(get("query={me{id}}", data({ me: { id: 1 } })).messages.length, 1);
  });
  it("says what it can't compare", () => {
    const of = (sent: Sent, ...[answer]: [unknown?]) => {
      const { messages: none, summary, check, fits } = run(sent, answer);
      assert.deepEqual([none, summary.requests, fits], [[], 1, sent.query === "{ me { id } }" ? "sure" : "unsure"]);
      return [Object.keys(summary.unchecked)[0], check.compared];
    };
    assert.deepEqual(of({ body: "[{},{}]" }, []), ["batches of several queries", 0]);
    // As Relay, Hive and Hot Chocolate send the ID
    for (const id of ["id", "documentId", "doc_id"]) {
      assert.deepEqual(of({ body: `{"${id}":"x","variables":{}}` }), ["persisted queries, whose text isn't in the request", 0], id);
      assert.deepEqual(of({ method: "GET", url: `${id}=x` }), ["persisted queries, whose text isn't in the request", 0], id);
    }
    for (const body of ["{}", '{"report":1}', '{"id":5}', '{"query":null}']) assert.deepEqual(of({ body }, { done: true }), ["requests without a query", 0], body);
    assert.deepEqual(of({ body: '{"extensions":{"persistedQuery":{"sha256Hash":"x"}}}' }), ["persisted queries, whose text isn't in the request", 0]);
    // Some clients send an empty text instead of none
    const hash = '"extensions":{"persistedQuery":{"version":1,"sha256Hash":"x"}}';
    const persisted = ["persisted queries, whose text isn't in the request", 0];
    assert.deepEqual(of({ body: `{"query":"",${hash}}` }), persisted);
    assert.deepEqual(of({ method: "GET", url: `query=&extensions=${encodeURIComponent(hash.slice(13))}` }), persisted);
    for (const sent of [{ body: '{"query":"","extensions":{"persistedQuery":{}}}' }, { body: '{"query":"","extensions":5}' }, { method: "GET", url: "query=&extensions={" }]) assert.deepEqual(messages(sent, me), [accepts("its query isn't valid GraphQL from line 1, column 1 on")]);
    assert.deepEqual(of({ query: "subscription { paid { id } }" }), ["subscriptions", 0]);
    assert.deepEqual(of({ body: "--x", type: "multipart/form-data; boundary=x" }), ["request bodies in multipart/form-data", 0]);
    assert.deepEqual(of({ body: undefined }), ["request bodies that the recording leaves out", 0]);
    assert.deepEqual(of({ query: "{ me { id } }" }, undefined), ["bodies that the recording leaves out", 0]);
    assert.deepEqual(of({ query: "{ me { id } }", answerType: "multipart/mixed" }, "--x"), ["bodies in multipart/mixed", 0]);
    assert.deepEqual(of({ query: `{ me ${"{ friend ".repeat(1000)} { id } ${"}".repeat(1000)} }` }), ["queries that are nested too deeply", 0]);
  });
  it("doesn't take the requests to another API for its own", () => {
    const { fits, summary } = run("{ viewer { login } }", data({ viewer: { login: "x" } }));
    assert.deepEqual([fits, summary.requests], [false, 0]);
  });
  it("knows its address", () => {
    const takes = (path: string, endpoint?: string, more: Partial<Exchange> = {}, named = false) => {
      const [site] = graphqlPack.traffic!(graph, "2025", endpoint === undefined ? {} : { endpoint }).sites;
      const [base = ""] = site!.bases;
      return !path.startsWith(base) && !named ? 0 : site!.takes!({ at: "", method: "POST", path, query: "", headers: {}, status: 200, answerHeaders: {}, ...more }, (named ? path : path.slice(base.length)) || "/", named);
    };
    assert.deepEqual(["/graphql", "/api/graphql/", "/", "/graphqlx", "/graphql/schema", "/query"].map((p) => takes(p)), [1, 1, 0, 0, 0, 0]);
    assert.deepEqual(["/query", "/query/", "/graphql", "/query/x"].map((p) => takes(p, "/query")), [4, 4, 0, 0]);
    assert.deepEqual([takes("/", "/"), takes("/a", "/"), takes("/", undefined, {}, true), takes("/", "/shop", {}, true)], [4, 0, 2, 2]);
    assert.deepEqual([{ method: "GET" }, { method: "GET", query: "query={a}" }, { method: "GET", query: "query={a}", answerHeaders: { "content-type": "text/html" } }, { method: "DELETE" }].map((m) => takes("/graphql", undefined, m)), [0, 1, 0, 0]);
    assert.deepEqual(["documentId=x", "doc_id=x", "id=x", "extensions={}", "page=1"].map((query) => takes("/graphql", undefined, { method: "GET", query })), [1, 1, 1, 1, 0]);
    assert.deepEqual(graphqlPack.traffic!(graph, "2025", { endpoint: "HTTPS://API.example.com:443/graphql" }).sites.map((s) => [s.bases, s.origins]), [[["/graphql"], ["https://api.example.com"]]]);
  });
});

describe("GraphQL traffic: privacy", () => {
  it("has no value of a request or an answer in a message", () => {
    const S = "s3cret";
    const query = `query Q($a: Int, $f: Filter) { me(x: "${S}") { id name(y: """${S}""") } orders(first: "${S}", status: ${S}, filter: { min: "${S}", and: [$f] }) { id total status } search(text: "${S}") { __typename } }`;
    const variables = { a: S, f: { status: S, min: S } };
    const answer = { data: { me: { id: { [S]: S }, name: [S] }, orders: [{ id: null, total: S, status: S, [S]: S }], search: [{ __typename: S }] }, errors: [{ message: S, path: [S] }, { extensions: S }] };
    const all = [
      run({ query, variables, operationName: "Q" }, answer),
      run({ query, operationName: S }, answer),
      run(`{ me { id(a: "${S}) } }`, answer),
      run(`{ me { id(a: 1${S}) } }`, answer),
      run({ body: `{"${S}` }, answer),
      run("{ me { id } }", S),
      run("{ me { id } }", { [S]: S }),
    ];
    assert.ok(all[0]!.found.length > 12, String(all[0]!.found.length));
    for (const { found, summary } of all) assert.doesNotMatch(JSON.stringify([found, summary]), /s3cret/);
    assert.ok(all.every((a) => a.found.length > 0));
  });
});

describe("GraphQL queries", () => {
  it("reads all that a client can write", () => {
    const doc = parseQuery('\ufeff# c\n"d" query Q("v" $a: [Int!]! = [1, 2] @x, $b: B = { c: $d, e: [ENUM, null, true, -1.5e3, """b"""] }) @y(z: 1) { a: b(c: $a) @skip(if: true) { ...on ... on T @i { d } ... @include(if: $b) { e } ...F @k } } mutation { type query on }  fragment F on T @l { fragment }'.replace("...on ...", "..."));
    assert.ok(!("wrongAt" in doc));
    assert.deepEqual(doc.operations.map((o) => [o.type, o.name, o.variables.map((v) => v.type), o.selections.length]), [["query", "Q", ["[Int!]!", "B"], 1], ["mutation", undefined, [], 3]]);
    assert.deepEqual([...doc.fragments.keys()], ["F"]);
    for (const text of ["", "{}", "{ a( ) }", "{ a", "query {", "type T { a: Int }", '"d" { a }', "fragment on on T { a }", "{ a } }", "{ ... }", "query() { a }", "{ a(b: ) }", "{ a(b: $) }", "{ a @ }"]) assert.ok("wrongAt" in parseQuery(text), text);
  });
});
