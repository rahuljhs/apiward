import assert from "node:assert/strict";
import { it } from "node:test";
import { check, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";

/** Rules follow references and `allOf` as far as they go. */

const ref = (i: number) => ({ $ref: `#/components/schemas/S${i}` });
const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

async function found(api: object, rule: string, kong = false): Promise<string[]> {
  const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.0.3", info: { title: "A", version: "1" }, ...api }) });
  const { issues, apis } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs: [openapiPack], ...(kong ? { optional: ["kong"] } : {}) });
  assert.deepEqual(apis[0]?.toolErrors, []);
  return issues.filter((i) => i.ruleId.endsWith(rule)).map((i) => i.message);
}

it("discriminator-property-required: a property that is inherited through many schemas", async () => {
  const api = (required: string[]) => ({
    paths: {},
    components: { schemas: { ...Object.fromEntries(times(50, (i) => [`S${i}`, i < 49 ? { allOf: [ref(i + 1)] } : { type: "object", required, properties: { kind: { type: "string" } } }])), A: { oneOf: [ref(0)], discriminator: { propertyName: "kind" } } } },
  });
  assert.deepEqual(await found(api(["kind"]), "discriminator-property-required"), []);
  assert.equal((await found(api([]), "discriminator-property-required")).length, 1);
});

it("encoding-keys-defined: a schema with many parts, or deep ones", async () => {
  const api = (schemas: object) => ({
    paths: { "/a": { post: { requestBody: { content: { "multipart/form-data": { schema: ref(0), encoding: { p298: { contentType: "text/plain" }, typo: { contentType: "text/plain" } } } } }, responses: { 200: { description: "OK" } } } } },
    components: { schemas },
  });
  const part = (i: number) => ({ type: "object", properties: { [`p${i}`]: { type: "string" } } });
  const typo = ['Encoding "typo" is not a property of the media type\'s schema'];
  assert.deepEqual(await found(api({ S0: { allOf: times(300, (i) => ref(i + 1)) }, ...Object.fromEntries(times(300, (i) => [`S${i + 1}`, part(i)])) }), "encoding-keys-defined"), typo);
  assert.deepEqual(await found(api(Object.fromEntries(times(299, (i) => [`S${i}`, i < 298 ? { allOf: [ref(i + 1)] } : part(i)]))), "encoding-keys-defined"), typo);
  // Nothing is known about references that only lead back to each other
  assert.deepEqual(await found(api({ S0: ref(1), S1: ref(0) }), "encoding-keys-defined"), []);
  assert.deepEqual(await found(api({ S0: { allOf: [ref(1)] }, S1: ref(1) }), "encoding-keys-defined"), []);
  // One part that can have any property is enough not to tell
  assert.deepEqual(await found(api({ S0: { allOf: [ref(1), { additionalProperties: true }] }, S1: part(1) }), "encoding-keys-defined"), []);
});

it("kong/security-enforced: a login that many references lead to", async () => {
  const api = (login: object) => ({
    servers: [{ url: "https://a.internal" }],
    security: [{ L0: [] }],
    paths: { "/a": { get: { operationId: "a", responses: { 200: { description: "OK" } } } } },
    components: { securitySchemes: Object.fromEntries(times(30, (i) => [`L${i}`, i < 29 ? { $ref: `#/components/securitySchemes/L${i + 1}` } : { type: "openIdConnect", openIdConnectUrl: "https://login.internal/.well-known/openid-configuration", ...login }])) },
  });
  assert.equal((await found(api({}), "kong/security-enforced", true)).length, 1);
  assert.deepEqual(await found(api({ "x-kong-security-openid-connect": { config: {} } }), "kong/security-enforced", true), []);
});
