import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryHost } from "@apiward/engine";
import { compareWithGateway, findPrefixes, openapiPack } from "../src/index.ts";

const api = (paths: string, rest = "") => `openapi: 3.0.3\ninfo: { title: A, version: "1" }\n${rest}paths:\n${paths}`;
const op = (path: string, more = "", method = "get") => `  ${path}:\n    ${method}:\n${more}      responses: { "200": { $ref: "#/components/responses/Ok" } }\n`;
const OK = "components:\n  responses: { Ok: { description: OK } }\n";

async function compare(backend: string, gateway: string, options: Parameters<typeof compareWithGateway>[2] = {}) {
  const host = new MemoryHost({ "mem:///b.yaml": backend, "mem:///g.yaml": gateway });
  const r = compareWithGateway(await openapiPack.assemble("mem:///b.yaml", host), await openapiPack.assemble("mem:///g.yaml", host), options);
  const names = (list: readonly { operation: string }[]) => list.map((o) => o.operation);
  return { ...r, lost: names(r.withoutBackend), hidden: names(r.notPublished), kinds: r.differences.map((c) => c.kind) };
}

describe("comparing a backend with its gateway", () => {
  it("takes extensions, servers, security and a prefix for what they are", async () => {
    const r = await compare(
      api(op("/orders") + op("/orders/{id}", "      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]\n") + op("/health"), OK),
      api(
        op("/shop/orders", "      operationId: shopOrders\n      security: [{ key: [] }]\n      x-kong-plugin-rate-limiting: { config: { minute: 5 } }\n") +
          op("/shop/orders/{orderId}", "      parameters: [{ name: orderId, in: path, required: true, schema: { type: string } }]\n"),
        `servers: [{ url: "https://api.example.com" }]\nx-kong-name: shop\n${OK.trimEnd()}\n  securitySchemes: { key: { type: apiKey, in: header, name: x-key } }\n`,
      ),
    );
    assert.deepEqual([r.gatewayPrefix, r.backendPrefix, r.shared], ["/shop", "", 2]);
    assert.deepEqual([r.lost, r.hidden, r.kinds, r.problems], [[], ["GET /health"], [], []]);
    assert.ok(r.security.length > 0);
  });

  it("finds what the gateway promises and the backend doesn't do, at the right places", async () => {
    const limit = (max: number) => `      parameters: [{ name: limit, in: query, schema: { type: integer, maximum: ${max} } }]\n`;
    const r = await compare(api(op("/orders", limit(50)) + op("/new/{name}"), OK), api(op("/shop/orders", limit(100)) + op("/shop/old/{id}") + op("/shop/older", "", "delete"), OK), {});
    assert.deepEqual([r.lost, r.hidden, r.kinds], [["DELETE /shop/older", "GET /shop/old/{id}"], ["GET /new/{name}"], ["constraint-tightened"]]);
    assert.equal(r.withoutBackend[1]?.place.pointer, "/paths/~1shop~1old~1{id}/get");
    assert.match(r.differences[0]?.before?.pointer ?? "", /^\/paths\/~1shop~1orders\/get\/parameters\/0/);
    assert.match(r.differences[0]?.after?.pointer ?? "", /^\/paths\/~1orders\/get\/parameters\/0/);
    assert.equal(r.shared, 1);
  });

  it("handles a prefix that only the backend has, and 2.0 against 3.0", async () => {
    const swagger = `swagger: "2.0"\ninfo: { title: A, version: "1" }\npaths:\n${op("/api/v1/orders").replace("#/components/responses/Ok", "#/responses/Ok")}responses: { Ok: { description: OK } }\n`;
    const r = await compare(swagger, api(op("/orders"), OK));
    assert.deepEqual([r.gatewayPrefix, r.backendPrefix, r.shared, r.lost, r.kinds], ["", "/api/v1", 1, [], []]);
    const back = await compare(api(op("/orders"), OK), swagger);
    assert.deepEqual([back.gatewayPrefix, back.shared, back.lost, back.kinds], ["/api/v1", 1, [], []]);
  });

  it("leaves out what the API sends itself", async () => {
    const callback = (schema: string) => `      callbacks: { done: { "{$request.body#/url}": { post: { ${schema} } } } }\n`;
    const body = (required: string) => `requestBody: { content: { application/json: { schema: { type: object, required: [${required}], properties: { a: { type: string } } } } } }`;
    const gateway = api(op("/a", callback(body("a"))), OK);
    for (const backend of [op("/a", callback("summary: S")), op("/a", callback(body(""))), op("/a")]) assert.deepEqual((await compare(api(backend, OK), gateway)).kinds, []);
  });

  it("compares only what is below a given prefix, and says what isn't", async () => {
    const gateway = api(op("/shop") + op("/shop/orders") + op("/shopping") + op("/billing/invoices"), OK);
    const r = await compare(api(op("/") + op("/orders"), OK), gateway, { gatewayPrefix: "/shop" });
    assert.deepEqual([r.shared, r.lost, r.hidden, r.outside], [2, [], [], ["/shopping", "/billing/invoices"]]);
    assert.equal((await compare(api(op("/orders"), OK), api(op("/shop/orders"), OK), { gatewayPrefix: "" })).shared, 0);
  });

  it("says when one of them can't be read", async () => {
    const r = await compare("openapi: 3.0.3\nx: [1\n", api(op("/a"), OK));
    assert.match(r.problems[0] ?? "", /the backend's description could not be read/);
    assert.match((await compare(api(op("/a"), OK), "openapi: 3.0.3\nx: [1\n")).problems[0] ?? "", /the gateway's description could not be read/);
  });

  it("picks the prefix that fits the most paths", () => {
    assert.deepEqual(findPrefixes(["/shop/orders", "/shop/admin/orders", "/shop/items/{x}"], ["/orders", "/admin/orders", "/items/{id}"]), { gatewayPrefix: "/shop" });
    assert.deepEqual(findPrefixes(["/a", "/b"], ["/a", "/b"]), { gatewayPrefix: "" });
    assert.deepEqual(findPrefixes(["/a"], ["/b"]), { gatewayPrefix: "" });
    assert.deepEqual(findPrefixes([], []), { gatewayPrefix: "" });
  });
});
