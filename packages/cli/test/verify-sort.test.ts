import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost, type Exchange } from "@apiward/engine";
import { loadRival, loadTrafficApi, sortTraffic, UnclearTraffic, type TrafficApi } from "../src/verify/apis.ts";
import { serverFrom } from "../src/verify/index.ts";

const openapi = (path: string, server?: string) => JSON.stringify({ openapi: "3.1.0", info: { title: "R", version: "1" }, ...(server !== undefined ? { servers: [{ url: server }] } : {}), paths: { [path]: { ...(path.includes("{") ? { parameters: [{ name: "c", in: "path", required: true, schema: { type: "string" } }] } : {}), post: { responses: { 201: { description: "" } } } } } });
const HOST = "https://api.example.com";
const FILES: Record<string, string> = {
  shop: "type Query { orders: Int }",
  users: "type Query { viewer: Int }",
  any: openapi("/{c}"),
  anyThere: openapi("/{c}", HOST),
  anyBelow: openapi("/{c}", `${HOST}/api`),
  exact: openapi("/graphql", HOST),
  health: openapi("/health", HOST),
  reports: openapi("/reports/graphql", HOST),
};
const host = new MemoryHost(Object.fromEntries(Object.entries(FILES).map(([id, text]) => [`mem:///${id}`, text])));
const source = (written: string) => {
  const [id = "", endpoint] = written.split("@");
  return { id, entry: `mem:///${id}`, format: FILES[id]?.startsWith("{") === true ? "openapi" : "graphql", ...(endpoint !== undefined ? { endpoint } : {}) };
};
const ORDERS = { query: "{ orders }", data: { orders: 1 } };
const VIEWER = { query: "{ viewer }", data: { viewer: 1 } };
/** The body itself, and the answer. */
const REPORT = { body: { report: 1 }, answer: { done: true } };
const PERSISTED = { body: { documentId: "sha256:1" }, answer: { data: { orders: 1 } } };
/** Something is wrong with it, and any API could get it. */
const STRANGE = { query: "{ __typename }", data: { __typename: "Root" } };
type Sent = readonly [url: string, asked: { readonly query: string; readonly data: object } | { readonly body: object; readonly answer: object } | undefined];
const exchange = ([url, asked]: Sent, i: number): Exchange => {
  const [, origin, path = "/"] = /^(https?:\/\/[^/]+)?(.*)$/.exec(url) ?? [];
  return { at: `line ${i + 1}`, method: "POST", ...(origin !== undefined ? { origin } : {}), path, query: "", headers: {}, body: asked === undefined ? "" : JSON.stringify("body" in asked ? asked.body : { query: asked.query }), status: asked === undefined ? 201 : 200, answerHeaders: {}, answerBody: asked === undefined ? "" : JSON.stringify("body" in asked ? asked.answer : { data: asked.data }) };
};

interface Case {
  readonly what: string;
  /** Such as "shop@/shop/graphql", with its endpoint. */
  readonly apis: readonly string[];
  readonly rivals?: readonly string[];
  /** The user named the APIs with --api, and not the rivals. */
  readonly named?: boolean;
  readonly server?: string;
  readonly sent: readonly Sent[];
  /** Requests of each API, and those of none. Undefined if nobody knows. */
  readonly gets: readonly [apis: Record<string, number>, none: number] | undefined;
  readonly problems?: readonly string[];
}
const NOT_IN_SHOP = "shop: The API has Query.viewer, and the contract doesn't; it answered 200";
const ROOT = "shop: Query.__typename must be the name of the type, and an answer has something else";
const POSTED = (id: string, path: string) => `${id}: POST ${path} answered 200, which the contract doesn't have; it has 201`;
const LOCAL = "http://localhost:3000";

const CASES: readonly Case[] = [
  // Several GraphQL APIs
  { what: "each endpoint has its API", apis: ["shop@/shop/graphql", "users@/b"], sent: [[`${LOCAL}/shop/graphql`, ORDERS], [`${LOCAL}/b`, VIEWER], [`${LOCAL}/c`, VIEWER]], gets: [{ shop: 1, users: 1 }, 1] },
  { what: "an endpoint comes before a guess", apis: ["shop", "users@/b/graphql"], sent: [[`${LOCAL}/graphql`, ORDERS], [`${LOCAL}/b/graphql`, VIEWER]], gets: [{ shop: 1, users: 1 }, 0] },
  { what: "the host comes before the path", apis: [`shop@${HOST}/graphql`, "users@https://b.example.com/graphql"], sent: [[`${HOST}/graphql`, ORDERS], ["https://b.example.com/graphql", VIEWER]], gets: [{ shop: 1, users: 1 }, 0] },
  { what: "two with the same path at another host", apis: [`shop@${HOST}/graphql`, "users@https://b.example.com/graphql"], sent: [[`${LOCAL}/graphql`, ORDERS]], gets: undefined },
  { what: "what is for a rival is left out", apis: ["shop@/shop/graphql"], rivals: ["users@/b/graphql"], sent: [[`${LOCAL}/shop/graphql`, ORDERS], [`${LOCAL}/b/graphql`, VIEWER]], gets: [{ shop: 1 }, 1] },
  { what: "a rival with the same endpoint", apis: ["shop@/graphql"], rivals: ["users@/graphql"], named: true, sent: [[`${LOCAL}/graphql`, ORDERS]], gets: undefined },

  // --server, with --api or without it
  { what: "--server picks the one whose endpoint it is", apis: ["shop@/shop/graphql", "users@/b/graphql"], server: `${LOCAL}/b/graphql`, sent: [[`${LOCAL}/b/graphql`, VIEWER]], gets: [{ shop: 0, users: 1 }, 0] },
  { what: "--server is an address that no endpoint has", apis: ["shop@/shop/graphql", "users@/b/graphql"], server: `${LOCAL}/query`, sent: [[`${LOCAL}/query`, VIEWER]], gets: undefined },
  { what: "--api and --server name the endpoint of a rival", apis: ["shop@/shop/graphql"], rivals: ["users@/graphql"], named: true, server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql`, ORDERS]], gets: [{ shop: 1 }, 0] },
  { what: "--api and --server, and both have the same endpoint", apis: ["shop@/graphql"], rivals: ["users@/graphql"], named: true, server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql`, ORDERS]], gets: [{ shop: 1 }, 0] },
  { what: "the same, and --server is only the host", apis: ["shop@/graphql"], rivals: ["users@/graphql"], named: true, server: LOCAL, sent: [[`${LOCAL}/graphql`, ORDERS]], gets: [{ shop: 1 }, 0] },
  { what: "--server is a host, and a rival has an endpoint there", apis: ["shop@/shop/graphql"], rivals: ["users@/graphql"], named: true, server: LOCAL, sent: [[`${LOCAL}/shop/graphql`, ORDERS], [`${LOCAL}/graphql`, VIEWER]], gets: [{ shop: 1 }, 1] },
  { what: "--server is a host, and both are guesses", apis: ["shop"], rivals: ["users"], named: true, server: LOCAL, sent: [[`${LOCAL}/shop/graphql`, ORDERS]], gets: undefined },
  { what: "--api without an endpoint, and --server says it", apis: ["shop"], rivals: ["users"], named: true, server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql`, ORDERS]], gets: [{ shop: 1 }, 0] },
  { what: "--server without --api doesn't take from a rival", apis: ["shop@/shop/graphql"], rivals: ["users@/graphql"], server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql`, VIEWER]], gets: [{ shop: 0 }, 1] },
  { what: "other hosts than that of --server", apis: ["shop"], server: `${LOCAL}/graphql`, sent: [[`${HOST}/graphql`, ORDERS]], gets: [{ shop: 0 }, 1] },

  // GraphQL and OpenAPI at the same address
  { what: "GraphQL comes before the host of an OpenAPI API", apis: ["anyThere", "shop@/graphql"], sent: [[`${HOST}/graphql`, ORDERS], [`${HOST}/things`, undefined]], gets: [{ anyThere: 1, shop: 1 }, 0] },
  { what: "a guess comes before a longer OpenAPI base", apis: ["anyBelow", "shop"], sent: [[`${HOST}/api/graphql`, ORDERS]], gets: [{ anyBelow: 0, shop: 1 }, 0] },
  { what: "what the schema doesn't have stays with GraphQL", apis: ["anyThere", "shop@/graphql"], sent: [[`${HOST}/graphql`, VIEWER], [`${HOST}/graphql`, ORDERS]], gets: [{ anyThere: 0, shop: 2 }, 0], problems: [NOT_IN_SHOP] },
  { what: "the same at a host that nobody knows", apis: ["anyThere", "shop@/graphql"], sent: [[`${HOST}/graphql`, VIEWER]], gets: [{ anyThere: 0, shop: 0 }, 1] },
  { what: "an OpenAPI API that has the very path gets what the schema doesn't have", apis: ["exact", "shop"], sent: [[`${HOST}/graphql`, VIEWER], [`${HOST}/graphql`, ORDERS]], gets: [{ exact: 1, shop: 1 }, 0], problems: [POSTED("exact", "/graphql")] },
  { what: "a rival's address isn't for a path with a parameter", apis: ["any"], rivals: ["shop@/graphql"], named: true, sent: [[`${HOST}/graphql`, ORDERS], [`${HOST}/things`, undefined]], gets: [{ any: 1 }, 1] },
  { what: "nor is that of rivals without endpoints", apis: ["any", "health"], rivals: ["shop", "users"], sent: [[`${HOST}/graphql`, ORDERS], [`${HOST}/health`, undefined]], gets: [{ any: 0, health: 1 }, 1] },
  { what: "a rival's address, and an OpenAPI API that has the very path", apis: ["exact"], rivals: ["shop@/graphql"], named: true, sent: [[`${HOST}/graphql`, ORDERS]], gets: [{ exact: 1 }, 0], problems: [POSTED("exact", "/graphql")] },
  { what: "without a GraphQL API, a path with a parameter gets it", apis: ["any"], sent: [[`${HOST}/graphql`, ORDERS]], gets: [{ any: 1 }, 0], problems: [POSTED("any", "/{c}")] },

  { what: "--api and --server for an OpenAPI API, with a rival's endpoint there", apis: ["any"], rivals: ["shop@/graphql"], named: true, server: LOCAL, sent: [[`${LOCAL}/graphql`, ORDERS], [`${LOCAL}/things`, undefined]], gets: [{ any: 1 }, 1] },
  { what: "--api and --server for an OpenAPI API, at the endpoint of a rival", apis: ["any"], rivals: ["shop@/graphql"], named: true, server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql/things`, undefined]], gets: [{ any: 1 }, 0] },
  { what: "--server for a project with both", apis: ["any", "shop@/graphql"], server: LOCAL, sent: [[`${LOCAL}/graphql`, ORDERS], [`${LOCAL}/things`, undefined]], gets: [{ any: 1, shop: 1 }, 0] },
  { what: "--server with a path that only GraphQL has", apis: ["any", "shop@/shop/graphql"], server: `${LOCAL}/query`, sent: [[`${LOCAL}/query`, ORDERS]], gets: [{ any: 0, shop: 1 }, 0] },

  { what: "a JSON body without a query is for the OpenAPI API that has the very path", apis: ["reports", "shop"], sent: [[`${HOST}/reports/graphql`, REPORT]], gets: [{ reports: 1, shop: 0 }, 0], problems: [POSTED("reports", "/reports/graphql")] },
  { what: "the same if the schema has requests at that host", apis: ["reports", "shop"], sent: [[`${HOST}/graphql`, ORDERS], [`${HOST}/reports/graphql`, REPORT]], gets: [{ reports: 1, shop: 1 }, 0], problems: [POSTED("reports", "/reports/graphql")] },
  { what: "so is one that can't be looked into", apis: ["exact", "shop"], sent: [[`${HOST}/graphql`, PERSISTED]], gets: [{ exact: 1, shop: 0 }, 0], problems: [POSTED("exact", "/graphql")] },
  { what: "without such an API, it is counted for GraphQL", apis: ["any", "shop"], sent: [[`${HOST}/reports/graphql`, REPORT], [`${HOST}/graphql`, PERSISTED]], gets: [{ any: 0, shop: 2 }, 0] },

  // Requests that any API could get
  { what: "a strange answer at a host that nobody knows", apis: ["shop"], sent: [[`${HOST}/graphql`, ORDERS], ["https://other.example/graphql", STRANGE]], gets: [{ shop: 1 }, 1] },
  { what: "a strange answer before the request that shows the host", apis: ["shop"], sent: [[`${HOST}/graphql`, STRANGE], [`${HOST}/graphql`, ORDERS]], gets: [{ shop: 2 }, 0], problems: [ROOT] },
  { what: "a strange answer at the address of --server", apis: ["shop"], server: `${LOCAL}/graphql`, sent: [[`${LOCAL}/graphql`, STRANGE]], gets: [{ shop: 1 }, 0], problems: [ROOT] },
  { what: "a full address says whose host it is", apis: [`shop@${HOST}/graphql`], sent: [[`${HOST}/graphql`, STRANGE], [`${HOST}/graphql`, VIEWER]], gets: [{ shop: 2 }, 0], problems: [NOT_IN_SHOP, ROOT] },
  { what: "only the path is known", apis: ["shop"], sent: [["/graphql", ORDERS], ["/graphql", VIEWER]], gets: [{ shop: 2 }, 0], problems: [NOT_IN_SHOP] },
];

describe("whose request it is", () => {
  for (const { what, apis: ids, rivals: others = [], named = false, server, sent, gets, problems = [] } of CASES) {
    it(what, async () => {
      const apis = (await Promise.all(ids.map((id) => loadTrafficApi(source(id), host)))) as TrafficApi[];
      const rivals = (await Promise.all(others.map((id) => loadRival(source(id), host)))).map((r) => ({ ...r!, unnamed: named }));
      const sort = () => sortTraffic(sent.map(exchange), apis, server === undefined ? undefined : serverFrom(server), false, rivals);
      if (gets === undefined) return void assert.throws(sort, UnclearTraffic);
      const none = sort();
      assert.deepEqual([Object.fromEntries(apis.map(({ id, check }) => [id, check.summary().requests])), none], gets);
      const found = apis.flatMap(({ id, check }) => check.issues({ api: id, format: "", context: "dev" }).filter((i) => i.ruleId !== "traffic/not-covered").map((i) => `${id}: ${i.message.replace(/ \(line \d+\)$/, "")}`));
      assert.deepEqual(found.sort(), [...problems].sort());
    });
  }
  it("doesn't take a request for another one if the time is used up", async () => {
    // It takes more than a third of the time that all requests have together, so that it can be compared once
    const query = `query($no: Boolean) { viewer __schema { types { ...F @include(if: $no) } } } fragment F on __Type { ${Array.from({ length: 1000 }, (_, i) => `a${i}: name`).join(" ")} }`;
    const data = { viewer: 1, __schema: { types: Array.from({ length: 2150 }, () => ({})) } };
    const shop = (await loadTrafficApi(source("shop"), host)) as TrafficApi;
    assert.equal(sortTraffic([exchange([`${HOST}/graphql`, { query, data }], 0), exchange([`${HOST}/graphql`, ORDERS], 1)], [shop], undefined), 0);
    const found = shop.check.issues({ api: "shop", format: "", context: "dev" }).filter((i) => i.ruleId === "traffic/operation-documented").map((i) => i.message);
    assert.deepEqual([found, shop.check.summary().unchecked], [["The API has Query.viewer, and the contract doesn't; it answered 200 (line 1)"], {}]);
  });
  it("counts each request once: for an API, or for none", async () => {
    const apis = (await Promise.all(["shop", "health"].map((id) => loadTrafficApi(source(id), host)))) as TrafficApi[];
    const url = `${HOST}/graphql`;
    const strange = "https://other.example/graphql";
    const plain = exchange([url, ORDERS], 0);
    const kinds: Record<string, Exchange> = {
      "fine": plain,
      "not in the schema": exchange([url, VIEWER], 1),
      "not in the schema, at another host": exchange([strange, VIEWER], 2),
      "not in the schema, and an error": { ...exchange([url, VIEWER], 3), answerBody: '{"errors":[{"message":""}]}' },
      "not in the schema, and not answered by GraphQL": { ...exchange([url, VIEWER], 4), status: 502, answerBody: "" },
      "strange": exchange([url, STRANGE], 5),
      "strange, at another host": exchange([strange, STRANGE], 6),
      "without an operation": exchange([url, { query: "{ __typename }", data: { __typename: "Query" } }], 7),
      "only errors": { ...plain, answerBody: '{"errors":[{"message":""}]}' },
      "null for an error": { ...plain, answerBody: '{"data":{"orders":null},"errors":[{"message":"","path":["orders"]}]}' },
      "persisted": exchange([url, PERSISTED], 8),
      "without a query": exchange([url, REPORT], 9),
      "a query that can't be read": { ...plain, body: '{"query":"{"}' },
      "a wrong query that is refused": { ...plain, body: '{"query":"{ orders(a: 1) }"}', status: 400, answerBody: '{"errors":[{"message":""}]}' },
      "a redirect": { ...plain, status: 302, answerBody: "" },
      "a body that the recording leaves out": (({ body: _, ...rest }) => rest)(plain),
      "an answer that the recording leaves out": (({ answerBody: _, ...rest }) => rest)(plain),
      "a page to try queries": { ...plain, method: "GET", answerHeaders: { "content-type": "text/html" } },
      "a question of the browser": { ...plain, method: "OPTIONS", headers: { "access-control-request-method": "POST" } },
      "OpenAPI": exchange([`${HOST}/health`, undefined], 10),
      "another method": { ...exchange([`${HOST}/health`, undefined], 11), method: "PUT" },
      "another path": exchange([`${HOST}/things`, undefined], 12),
      "another path that isn't there": { ...exchange([`${HOST}/things`, undefined], 13), status: 404 },
    };
    const none = sortTraffic(Object.values(kinds), apis, undefined);
    const requests = apis.map((a) => a.check.summary().requests);
    assert.deepEqual([requests, none], [[13, 3], 7]);
    assert.equal(requests.reduce((a, b) => a + b, none), Object.keys(kinds).length);
    const [shop] = apis;
    assert.deepEqual([shop!.check.summary().unchecked, Object.fromEntries(shop!.check.empty)], [
      { "persisted queries, whose text isn't in the request": 1, "requests without a query": 1, "answers without a result, such as redirects": 1, "request bodies that the recording leaves out": 1, "bodies that the recording leaves out": 1 },
      { "answers without an operation of the contract": 1, "answers that have errors and no data": 3 },
    ]);
  });
});
