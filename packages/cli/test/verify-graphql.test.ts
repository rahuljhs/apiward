import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "apiward-verify-graphql-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [MAIN, ...args], { cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, NO_COLOR: "1" } });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const run = (...args: string[]) => cli("verify", ...args);
const put = (name: string, content: unknown) => (writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content)), name);

mkdirSync(join(dir, "schema"));
put("schema/query.graphql", 'type Query {\n  "Newest first"\n  orders(first: Int): [Order!]!\n  me: User\n}\n');
put("schema/types.graphql", "type Order {\n  id: ID!\n  total: Float\n  by: User!\n}\ntype User { name: String! }\n");
put("one.graphql", `${readFileSync(join(dir, "schema/query.graphql"), "utf8")}${readFileSync(join(dir, "schema/types.graphql"), "utf8")}`);
put("rest.json", { openapi: "3.1.0", info: { title: "R", version: "1" }, paths: { "/health": { get: { responses: { 200: { description: "", content: { "application/json": { schema: { type: "object" } } } } } } } } });

interface Sent { url?: string; query: string; variables?: object; data?: unknown; errors?: unknown; status?: number }
const entry = ({ url = "https://api.example.com/graphql", query, variables, data, errors, status = 200 }: Sent) => ({
  request: { method: "POST", url, headers: [{ name: "Content-Type", value: "application/json" }], bodySize: 9, postData: { mimeType: "application/json", text: JSON.stringify({ query, variables }) } },
  response: { status, headers: [{ name: "content-type", value: "application/json" }], content: { size: 9, mimeType: "application/json", text: JSON.stringify({ data, errors }) } },
});
const other = (url: string, text: string, method = "GET", type = "application/json") => ({ request: { method, url, headers: [], bodySize: 0 }, response: { status: 200, headers: [{ name: "content-type", value: type }], content: { size: 9, mimeType: type, text } } });
const har = (...entries: object[]) => put("t.har", { log: { version: "1.2", entries } });
const GOOD: Sent = { query: "{ orders { id } }", data: { orders: [{ id: "1" }] } };
const BAD: Sent = { query: 'query($n: Int) { orders(first: $n) { ...L } } fragment L on Order { id sum: total by { name } }', variables: { n: "s3cret" }, data: { orders: [{ id: "s3cret", sum: "s3cret", by: null }] } };
interface Found { ruleId: string; message: string; api: string; suppressed?: { kind: string }; location: { uri: string; pointer: string; range: { start: { line: number; column: number } } } }
const issuesOf = (out: string) => (JSON.parse(out).issues as Found[]).filter((i) => i.ruleId !== "traffic/not-covered");

describe("apiward verify: recorded GraphQL traffic", () => {
  it("compares a HAR file with a schema, as text", () => {
    har(entry(GOOD), entry(BAD), entry({ query: "{ me { name } }", data: { me: null }, errors: [{ message: "no", path: ["me"] }] }), other("https://api.example.com/graphql", "<html>", "GET", "text/html"));
    const { status, out, err } = run("t.har", "--spec", "one.graphql");
    assert.equal(status, 1);
    assert.match(out, /one\.graphql:9:7 {2}error {2}Order\.by must be User!, and an answer has null without an error that explains it \(entry 2 of t\.har\) {2}traffic\/body-valid/);
    assert.match(out, /one\.graphql:8:10 {2}error {2}Order\.total must be Float, and an answer has a text \(entry 2 of t\.har\)/);
    assert.match(out, /The API accepts a wrong request: the variable "\$n" takes Int, and it got a text; it answered 200 \(entry 2 of t\.har\)/);
    assert.match(out, /\none\.graphql: 3 requests for 1 of 2 operations\n {2}1 answer has errors\n$/);
    assert.equal(err, "apiward: 1 request isn't for this API, so nothing is said about it\n");
  });
  it("has no values in any report", () => {
    har(entry(BAD), entry({ ...BAD, query: '{ orders(first: "s3cret") { id' }));
    for (const format of ["text", "json", "sarif", "junit"]) {
      const { status, out, err } = run("t.har", "--spec", "one.graphql", "--format", format, "--all");
      assert.equal(status, 1, format);
      assert.match(out, /Order\.total/, format);
      assert.doesNotMatch(out + err, /s3cret/, format);
    }
  });
  it("compares a project with OpenAPI and GraphQL, as JSON", () => {
    put(".apiward.yaml", "extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql] }\n");
    har(other("https://api.example.com/health", "{}"), entry(GOOD), entry(BAD), entry({ query: "{ viewer { login } }", data: { viewer: { login: "x" } }, url: "https://api.other.example/graphql" }));
    const { status, out, err } = run("t.har", "--format", "json");
    assert.equal(status, 1);
    assert.deepEqual(issuesOf(out).map((i) => [i.api, i.location.uri.split("/").at(-1), i.location.pointer]).sort(), [["shop", "query.graphql", "/types/Query"], ["shop", "types.graphql", "/types/Order/fields/by/type"], ["shop", "types.graphql", "/types/Order/fields/total/type"]]);
    assert.deepEqual(JSON.parse(out).traffic.map((t: { api: string; summary: { requests: number; operations: object } }) => [t.api, t.summary.requests, t.summary.operations]), [["rest", 1, { covered: 1, all: 1 }], ["shop", 2, { covered: 1, all: 2 }]]);
    assert.match(err, /1 request isn't for this API or the others/);
  });
  it("accepts what is wrong now with a baseline, a waiver or a severity", () => {
    har(entry(BAD));
    assert.match(run("t.har", "--api", "shop", "--write-baseline").out, /✔ shop: 3 issues recorded in \.apiward\/baselines\/shop\.traffic\.json/);
    const again = run("t.har", "--api", "shop", "--format", "json");
    assert.deepEqual([again.status, issuesOf(again.out).map((i) => i.suppressed?.kind)], [0, ["baseline", "baseline", "baseline"]]);
    rmSync(join(dir, ".apiward"), { recursive: true });
    mkdirSync(join(dir, ".apiward"));
    put(".apiward/waivers.yaml", '- { rule: traffic/wrong-request-refused, api: shop, pointer: /types/Query, reason: Old clients }\n');
    put(".apiward.yaml", "extends: []\napis:\n  shop: { files: [schema/*.graphql], rules: { traffic/body-valid: warn } }\n");
    assert.equal(run("t.har").status, 0);
    rmSync(join(dir, ".apiward"), { recursive: true });
  });
  it("needs an endpoint to tell two GraphQL APIs apart", () => {
    put("b.graphql", "type Query { other: Int }\n");
    har(other("https://api.example.com/health", "{}"), entry({ ...BAD, url: "http://localhost:4000/shop/graphql" }), entry({ query: "{ other }", data: { other: 1 }, url: "http://localhost:4000/b" }));
    const config = (shop: string, b: string) => put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql]${shop} }\n  b: { files: [b.graphql]${b} }\n`);
    config("", "");
    const unclear = run("t.har");
    assert.equal(unclear.status, 0);
    assert.match(unclear.err, /nothing says which GraphQL requests are for which of shop, b, so they are left out; give each an "endpoint" in \.apiward\.yaml/);
    assert.deepEqual([run("t.har", "--api", "shop", "--api", "b").status, run("t.har", "--spec", "one.graphql", "--spec", "b.graphql").status], [3, 3]);
    config(", endpoint: /shop/graphql", ", endpoint: 'http://localhost:4000/b'");
    const { status, out } = run("t.har", "--format", "json");
    assert.equal(status, 1);
    assert.deepEqual(JSON.parse(out).traffic.map((t: { api: string; summary: { requests: number } }) => [t.api, t.summary.requests]), [["rest", 1], ["shop", 1], ["b", 1]]);
    // One of them alone still has to share the address with the other
    config("", "");
    const alone = run("t.har", "--api", "shop");
    assert.deepEqual([alone.status, /which GraphQL requests are for which of shop, b; give each an "endpoint"/.test(alone.err)], [3, true], alone.err);
    config("", ", status: retired");
    assert.equal(run("t.har", "--api", "shop").status, 1);
    // Its gate can't pass if nobody looked
    config(", gate: { mandatory: [traffic/*] }", "");
    const gated = run("t.har");
    assert.deepEqual([gated.status, /which of shop, b, so its rules for traffic weren't checked/.test(gated.out + gated.err), /so b is left out/.test(gated.err)], [3, true, true], gated.out + gated.err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("leaves out what is for another GraphQL API of the project", () => {
    const config = (shop: string, b: string) => put(".apiward.yaml", `extends: []\napis:\n  shop: { files: [schema/*.graphql]${shop} }\n  b: { files: [b.graphql]${b} }\n`);
    const both = [entry({ ...GOOD, url: "http://localhost:4000/shop/graphql" }), entry({ query: "{ me { nick } other }", data: { me: { nick: "x" }, other: 1 }, url: "http://localhost:4000/b/graphql" })];
    har(...both);
    // Neither with an endpoint of its own nor by the usual one
    for (const shop of ["", ", endpoint: /shop/graphql"]) {
      config(shop, ", endpoint: /b/graphql");
      for (const more of [[], ["--server", "http://localhost:4000"]]) {
        const { status, out, err } = run("t.har", "--api", "shop", "--format", "json", ...more);
        assert.deepEqual([status, issuesOf(out), JSON.parse(out).traffic[0].summary.requests], [0, [], 1], err);
        assert.match(err, /1 request isn't for this API/);
      }
    }
    // One that can't be read has requests, too
    put("b.graphql", "type Query {");
    assert.doesNotMatch(run("t.har").out, /nick/);
    put("b.graphql", "type Query { other: Int }\n");
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("gives requests to the endpoint that they went to, also with --server", () => {
    const config = (shop: string, b: string) => put(".apiward.yaml", `extends: []\napis:\n  shop: { files: [schema/*.graphql], endpoint: ${shop} }\n  b: { files: [b.graphql], endpoint: ${b} }\n`);
    const other = { query: "{ other }", data: { other: 1 } };
    const counts = (...args: string[]) => {
      const { status, out, err } = run("t.har", "--format", "json", ...args);
      return status === 3 ? err : [status, ...JSON.parse(out).traffic.map((t: { summary: { requests: number } }) => t.summary.requests)];
    };
    config("/shop/graphql", "/b/graphql");
    har(entry({ ...other, url: "http://localhost:4000/b/graphql" }));
    assert.deepEqual(counts("--server", "http://localhost:4000/b/graphql"), [0, 0, 1]);
    assert.deepEqual(counts("--server", "http://localhost:4000"), [0, 0, 1]);
    har(entry({ ...other, url: "http://localhost:4000/query" }));
    assert.match(String(counts("--server", "http://localhost:4000/query")), /which GraphQL requests are for which of shop, b: some fit both/);
    assert.deepEqual(counts("--api", "b", "--server", "http://localhost:4000/query"), [0, 1]);
    // Two hosts with the same path
    config("https://shop.example.com/graphql", "https://b.example.com/graphql");
    har(entry({ ...GOOD, url: "https://shop.example.com/graphql" }), entry({ ...other, url: "https://b.example.com/graphql" }));
    assert.deepEqual(counts(), [0, 1, 1]);
    har(entry({ ...other, url: "http://localhost:4000/graphql" }));
    assert.match(String(counts()), /some fit both/);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("takes a host for the API's only if a request there asks for something of the schema", () => {
    const strange = "https://api.other.example/graphql";
    const batch = { request: { method: "POST", url: strange, headers: [{ name: "Content-Type", value: "application/json" }], bodySize: 9, postData: { mimeType: "application/json", text: "[{}]" } }, response: { status: 200, headers: [], content: { size: 2, mimeType: "application/json", text: "[]" } } };
    const persisted = entry({ url: strange, query: undefined as unknown as string, data: {} });
    const viewer = entry({ url: strange, query: "{ viewer { login } }", data: { viewer: { login: "x" } } });
    har(entry(GOOD), batch, persisted, entry({ url: strange, query: "{ __typename }", data: { __typename: "Query" } }), viewer);
    assert.deepEqual(issuesOf(run("t.har", "--spec", "one.graphql", "--format", "json").out), []);
    har(entry({ ...GOOD, url: strange }), viewer);
    assert.deepEqual(issuesOf(run("t.har", "--spec", "one.graphql", "--format", "json").out).map((i) => i.ruleId), ["traffic/operation-documented"]);
  });
  it("says nothing about a request that any API could get, unless its host is known", () => {
    const at = (url: string) => [entry({ url, query: "{ __typename }", data: { __typename: "QueryRoot" } }), entry({ url, query: "{ me {", data: { me: null } })];
    har(entry(GOOD), ...at("https://other.example/graphql"));
    const { status, out, err } = run("t.har", "--spec", "one.graphql", "--format", "json");
    assert.deepEqual([status, issuesOf(out), /2 requests aren't for this API/.test(err)], [0, [], true], err);
    // Also if the request that shows it comes later
    har(...at("https://api.example.com/graphql"), entry(GOOD));
    assert.deepEqual(issuesOf(run("t.har", "--spec", "one.graphql", "--format", "json").out).map((i) => i.ruleId).sort(), ["traffic/body-valid", "traffic/wrong-request-refused"]);
    har(...at("https://other.example/graphql"));
    assert.equal(run("t.har", "--spec", "one.graphql", "--server", "https://other.example/graphql").status, 1);
  });
  it("doesn't blame an OpenAPI API for requests to GraphQL APIs that are left out", () => {
    const config = (gate: string) => put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql]${gate} }\n  b: { files: [b.graphql] }\n`);
    har(other("https://api.example.com/health", "{}"), entry(GOOD));
    // Left out, or failed because of the gate
    for (const [gate, exit] of [["", 0], [", gate: { mandatory: [traffic/*] }", 3]] as const) {
      config(gate);
      const { status, out, err } = run("t.har", "--format", "json");
      assert.deepEqual([status, issuesOf(out), /1 request isn't for this API/.test(err)], [exit, [], true], err);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("gives a request to the GraphQL API before an OpenAPI one whose paths fit, too", () => {
    const config = (server: string, endpoint: string) => {
      put("any.json", { openapi: "3.1.0", info: { title: "A", version: "1" }, servers: [{ url: server }], paths: { "/{collection}": { parameters: [{ name: "collection", in: "path", required: true, schema: { type: "string" } }], post: { responses: { 201: { description: "" } } } } } });
      put(".apiward.yaml", `extends: []\napis:\n  any: { entry: any.json }\n  shop: { files: [schema/*.graphql]${endpoint} }\n`);
    };
    for (const [server, endpoint, url] of [["https://api.example.com", ", endpoint: /graphql", "https://api.example.com/graphql"], ["https://api.example.com/api", "", "https://api.example.com/api/graphql"]] as const) {
      config(server, endpoint);
      har(entry({ ...GOOD, url }));
      const { out, err } = run("t.har", "--format", "json");
      assert.deepEqual([issuesOf(out), JSON.parse(out).traffic.map((t: { api: string; summary: { requests: number } }) => [t.api, t.summary.requests])], [[], [["any", 0], ["shop", 1]]], err);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("doesn't pass if no answer has data of an operation, and says why", () => {
    const expired = [{ message: "token expired" }];
    const typename = entry({ query: "{ __typename }", data: { __typename: "Query" } });
    har(entry({ ...GOOD, data: undefined, errors: expired }), entry({ query: "{ me { name } }", data: { me: null }, errors: expired }), typename);
    const { status, err } = run("t.har", "--spec", "one.graphql");
    assert.deepEqual([status, /nothing was compared: the requests that fit are 2 answers that have errors and no data, 1 answer without an operation of the contract/.test(err)], [3, true], err);
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { entry: one.graphql, gate: { mandatory: [traffic/*] } } }\n");
    har(other("https://api.example.com/health", "{}"), entry({ ...GOOD, data: undefined, errors: expired }));
    const gated = run("t.har");
    assert.deepEqual([gated.status, /nothing of the requests for it could be compared, so its mandatory rules for traffic weren't checked: 1 answer that has errors and no data/.test(gated.out + gated.err)], [3, true], gated.out + gated.err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("doesn't pass if all answers are redirects or errors of a gateway", () => {
    for (const [status, text] of [[302, /3 answers without a result, such as redirects/], [502, /3 errors that don't come from GraphQL/]] as const) {
      const failed = { request: entry(GOOD).request, response: { status, headers: [{ name: "content-type", value: "text/html" }], content: { size: 4, mimeType: "text/html", text: "<h1>" } } };
      har(failed, failed, failed);
      const { status: exit, err } = run("t.har", "--spec", "one.graphql");
      assert.deepEqual([exit, text.test(err)], [3, true], err);
    }
  });
  it("knows by the file whether an endpoint is for GraphQL", () => {
    har(entry({ ...GOOD, url: "http://localhost:4000/shop/api" }));
    put("schema.sdl", readFileSync(join(dir, "one.graphql"), "utf8"));
    put(".apiward.yaml", "extends: []\napis: { shop: { entry: schema.sdl, endpoint: /shop/api } }\n");
    const { status, out, err } = run("t.har");
    assert.deepEqual([status, /shop: 1 request for 1 of 2 operations/.test(out)], [0, true], err);
    for (const format of ["", ", format: openapi"]) {
      put(".apiward.yaml", `extends: []\napis: { rest: { entry: rest.json, endpoint: /graphql${format} } }\n`);
      for (const r of [run("t.har"), cli("check")]) assert.deepEqual([r.status, /apis\.rest\.endpoint: only for GraphQL; an OpenAPI description has servers/.test(r.err)], [3, true], r.err);
    }
    put(".apiward.yaml", "extends: []\napis: { shop: { entry: schema.sdl, endpoint: graphql } }\n");
    assert.match(run("t.har").err, /apis\.shop\.endpoint: must match/);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("finds the API at another address, and doesn't pass if nothing was compared", () => {
    har(entry({ ...GOOD, url: "http://localhost:4000/query" }));
    const none = run("t.har", "--spec", "one.graphql");
    assert.equal(none.status, 3);
    assert.match(none.err, /none of the 1 requests fits an operation; GraphQL requests are expected at \/graphql\. If the API was called at another path, name it: --server http:\/\/localhost:4000\/query\n/);
    assert.equal(run("t.har", "--spec", "one.graphql", "--server", "http://localhost:4000/query").status, 0);
    put("t.jsonl", '{"request": {"method": "POST", "url": "/graphql", "body": [{"query": "{ me { name } }"}]}, "response": {"status": 200, "body": []}}\n');
    const batch = run("t.jsonl", "--spec", "one.graphql");
    assert.deepEqual([batch.status, /nothing was compared: the requests that fit are 1 batch of several queries/.test(batch.err)], [3, true], batch.err);
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { entry: one.graphql, gate: { mandatory: [traffic/*] } } }\n");
    put("t.jsonl", `${readFileSync(join(dir, "t.jsonl"), "utf8")}{"request": {"method": "GET", "url": "/health"}, "response": {"status": 200, "body": {}}}\n`);
    const gated = run("t.jsonl");
    assert.deepEqual([gated.status, /nothing of the requests for it could be compared, so its mandatory rules for traffic weren't checked/.test(gated.out + gated.err)], [3, true], gated.out + gated.err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("takes the word of --api and --server for the address of another API", () => {
    har(entry({ ...GOOD, url: "http://localhost:3000/graphql" }));
    for (const endpoint of ["/shop/graphql", "/graphql"]) {
      put(".apiward.yaml", `extends: []\napis:\n  shop: { files: [schema/*.graphql], endpoint: ${endpoint} }\n  b: { files: [b.graphql], endpoint: /graphql }\n`);
      const { status, out, err } = run("t.har", "--api", "shop", "--server", "http://localhost:3000/graphql");
      assert.deepEqual([status, /shop: 1 request for 1 of 2 operations/.test(out)], [0, true], err);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("doesn't pass if a gate asks for rules for something that can't be compared", () => {
    put("notes.txt", "Some text");
    har(other("https://api.example.com/health", "{}"));
    for (const [gate, exit, text] of [["", 0, /notes is neither an OpenAPI description nor a GraphQL schema[^\n]*, so it is left out/], [", gate: { mandatory: [traffic/*] }", 3, /it is neither an OpenAPI description nor a GraphQL schema[^\n]*, so its rules for traffic weren't checked/]] as const) {
      put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  notes: { entry: notes.txt${gate} }\n`);
      const { status, out, err } = run("t.har");
      assert.deepEqual([status, text.test(out + err)], [exit, true], out + err);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("doesn't pass with --proxy if a gate asks for rules that it can't check", () => {
    const config = (shop: string) => put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { ${shop} }\n`);
    for (const shop of ["files: [schema/*.graphql]", "entry: later.graphql"]) for (const rule of ["traffic/*", "traffic/not-covered"]) {
      config(`${shop}, gate: { mandatory: [${rule}] }`);
      const { status, err } = run("--proxy", "http://localhost:4000", "--port", "0");
      assert.deepEqual([status, /shop: it is a GraphQL schema, and --proxy can't compare those yet[^\n]*, so its rules for traffic weren't checked; name the other APIs with --api/.test(err)], [3, true], err);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("starts with --proxy if the gate of all APIs only has rules that GraphQL can't have", () => {
    for (const shop of ["files: [schema/*.graphql]", "entry: later.graphql"]) {
      put(".apiward.yaml", `extends: []\napis:\n  shop: { ${shop} }\ngate: { mandatory: [traffic/status-documented] }\n`);
      // Without another API there is nothing to start for, and it says why
      const { err } = run("--proxy", "http://localhost:4000", "--port", "0");
      assert.match(err, /traffic\/status-documented can't be checked for shop: GraphQL has nothing for it/);
      assert.match(err, /shop is a GraphQL schema, and --proxy can't compare those yet[^\n]*, so it is left out/);
    }
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("reports what it found also if no request was for an operation of the contract", () => {
    const viewer = { query: "{ viewer { login } }", data: { viewer: { login: "x" } } };
    har(entry({ ...viewer, url: "http://localhost:4000/graphql" }), other("http://localhost:4000/app.css", "a", "GET", "text/css"));
    const { status, out, err } = run("t.har", "--spec", "one.graphql", "--server", "http://localhost:4000/graphql");
    assert.deepEqual([status, /The API has Query\.viewer, and the contract doesn't/.test(out), /none of the 2 requests fits an operation at http:\/\/localhost:4000\/graphql/.test(out + err), /1 request isn't for this API/.test(err)], [3, true, true, true], out + err);
    // Of several APIs, too
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { entry: one.graphql, endpoint: 'http://localhost:4000/graphql', gate: { mandatory: [traffic/body-valid] } } }\n");
    har(entry({ ...viewer, url: "http://localhost:4000/graphql" }), other("http://localhost:4000/health", "{}"));
    const both = run("t.har");
    assert.deepEqual([both.status, /The API has Query\.viewer/.test(both.out), /no request was for an operation that it has, so its mandatory rules for traffic weren't checked/.test(both.out + both.err)], [3, true, true], both.out + both.err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("says all that it knows if nothing was compared", () => {
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { files: [schema/*.graphql] }, gone: { entry: gone.json } }\n");
    const batch = entry(GOOD);
    batch.request.postData.text = "[]";
    har(batch, other("http://localhost:4000/app.css", "a", "GET", "text/css"), { request: batch.request, response: { status: 0, headers: [], content: {} } });
    const { status, err } = run("t.har");
    assert.deepEqual([status, /nothing was compared: the requests that fit are 1 batch of several queries/.test(err), /gone: file not found/.test(err), /1 request isn't for this API or the others/.test(err), /1 request has no answer in the recording/.test(err)], [3, true, true, true, true], err);
    const written = run("t.har", "--api", "shop", "--write-baseline");
    assert.equal(written.status, 3);
    har(batch, other("https://api.example.com/health", "{}"));
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { files: [schema/*.graphql] } }\n");
    assert.match(run("t.har", "--write-baseline").out, /shop: nothing was compared, so its baseline isn't written/);
    rmSync(join(dir, ".apiward"), { recursive: true });
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("doesn't pass if its own gate names a rule that GraphQL has nothing for, and says so if that of all does", () => {
    har(entry(GOOD), other("https://api.example.com/health", "{}"));
    const config = (rule: string, own = true) => put(".apiward.yaml", `extends: []\napis:\n  rest: { entry: rest.json }\n  shop: { files: [schema/*.graphql]${own ? `, gate: { mandatory: [${rule}] }` : ""} }\n${own ? "" : `gate: { mandatory: [${rule}] }\n`}`);
    for (const own of [true, false]) {
      for (const rule of ["traffic/status-documented", "traffic/header-valid", "traffic/header-documented"]) {
        config(`traffic/body-valid, ${rule}`, own);
        const { status, out, err } = run("t.har");
        const said = own ? `its gate asks for ${rule}, which apiward verify can't check for GraphQL; use traffic/* for those that it can` : `${rule} can't be checked for shop: GraphQL has nothing for it`;
        assert.deepEqual([status, (out + err).includes(said)], [own ? 3 : 0, true], out + err);
        const mandatory = JSON.parse(cli("explain", "--api", "shop", "--format", "json").out).apis?.[0]?.gate.mandatory ?? JSON.parse(cli("explain", "--api", "shop", "--format", "json").out).gate.mandatory;
        assert.deepEqual(mandatory.map((m: { rules: string[]; applies: boolean }) => [m.rules, m.applies]), [[["traffic/body-valid"], true], [[], false]]);
      }
      config("traffic/*", own);
      assert.equal(run("t.har").status, 0);
    }
    const all = JSON.parse(cli("explain", "--api", "shop", "--format", "json").out);
    assert.deepEqual((all.apis?.[0] ?? all).gate.mandatory[0].rules, ["traffic/operation-documented", "traffic/media-type-documented", "traffic/body-valid", "traffic/wrong-request-refused"]);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("stops for files that aren't there, unless it is a proxy", () => {
    put(".apiward.yaml", "extends: []\napis: { rest: { entry: rest.json }, shop: { files: [later/*.graphql] } }\n");
    har(other("https://api.example.com/health", "{}"));
    const { status, out, err } = run("t.har");
    assert.deepEqual([status, /its files weren't found/.test(out + err), /rest: 1 request for 1 of 1 operation/.test(out)], [3, true, true], out + err);
    rmSync(join(dir, ".apiward.yaml"));
  });
  it("says that a proxy can't compare GraphQL yet, and that a schema can't be read", () => {
    const proxy = run("--proxy", "http://localhost:4000", "--spec", "one.graphql");
    assert.deepEqual([proxy.status, /one\.graphql is a GraphQL schema, and --proxy can't compare those yet; record the requests instead/.test(proxy.err)], [3, true]);
    // Also before its files are there, as when they are generated
    for (const shop of ["files: [later/*.graphql]", "entry: later.graphql", "entry: later.txt, format: graphql"]) {
      put(".apiward.yaml", `extends: []\napis: { shop: { ${shop} } }\n`);
      const later = run("--proxy", "http://localhost:4000");
      assert.deepEqual([later.status, /shop is a GraphQL schema, and --proxy can't compare those yet[^\n]*, so it is left out/.test(later.err)], [3, true], later.err);
    }
    rmSync(join(dir, ".apiward.yaml"));
    har(entry(GOOD));
    put("wrong.graphql", "type Query { a Int }");
    const wrong = run("t.har", "--spec", "wrong.graphql");
    assert.deepEqual([wrong.status, /Expected ":", found "Int"; apiward check shows where/.test(wrong.out + wrong.err)], [3, true]);
    put("part.graphql", "type Order { id: ID! }");
    assert.match(run("t.har", "--spec", "part.graphql").err, /none of the 1 requests fits[^]*the schema has no type for queries/);
  });
});
