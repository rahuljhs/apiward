import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { check, editFor, fixesFor, MemoryHost } from "@apiward/engine";
import { openapiPack } from "../src/index.ts";
import { slug } from "../src/kong/names.ts";

/** apiward:kong against what decK and Kong really did (scripts/kong-cases.ts records it, CI repeats it). */

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/kong/${name}.json`, import.meta.url), "utf8"));
const specs: Record<string, unknown> = read("specs");
const recorded: Record<string, string> = read("recorded");

async function run(spec: unknown) {
  const text = typeof spec === "string" ? spec : JSON.stringify(spec);
  const result = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": text }), packs: [openapiPack], optional: ["kong"] });
  return result.issues.filter((i) => i.ruleId.startsWith("kong/"));
}

/** Refused, but not found by these rules, with who does say it. */
const LEFT_TO_OTHERS: Record<string, string> = {
  pluginBadConfig: "deck gateway validate: each plugin has its own settings",
  pluginNoLimit: "deck gateway validate",
  svcBadType: "deck file validate",
  serverVarNoDefault: "the specification's own rules",
  secondServerNoUrl: "the specification's own rules",
};
/** Accepted by Kong, but it can't work: no address for the requests, or no tags. */
const ACCEPTED_BUT_BROKEN = new Set(["noServers", "emptyServers", "relServer", "slashServer", "tagsString", "tagStr", "tagMap"]);

describe("apiward:kong", () => {
  it("has an error for exactly what decK or Kong refuses", async () => {
    assert.deepEqual(Object.keys(recorded), Object.keys(specs));
    const wrong: string[] = [];
    for (const [name, spec] of Object.entries(specs)) {
      const found = (await run(spec)).some((i) => i.severity === "error");
      const expected = (recorded[name] !== "ok" && LEFT_TO_OTHERS[name] === undefined) || ACCEPTED_BUT_BROKEN.has(name);
      if (found !== expected) wrong.push(`${name}: ${recorded[name]}, but ${found ? "an" : "no"} error`);
    }
    assert.deepEqual(wrong, []);
  });

  it("warns about what Kong accepts and ignores", async () => {
    const warned: Record<string, string[]> = {};
    for (const [name, spec] of Object.entries(specs)) {
      const rules = (await run(spec)).filter((i) => i.severity === "warn").map((i) => i.ruleId.slice(5));
      if (rules.length > 0) warned[name] = rules;
    }
    const ignored = ["extension-ignored"];
    assert.deepEqual(warned, {
      multiProtocol: ["servers-balanced"],
      ...Object.fromEntries(Object.keys(specs).filter((n) => n.startsWith("secondServer")).map((n) => [n, ["servers-balanced"]])),
      apiKey: ["security-enforced"],
      oidc: ["security-enforced"],
      tagsOnOp: ignored,
      extTypo: ignored,
      pluginUpper: ignored,
      stripPath: ["strip-path"],
      pluginOnResponse: ignored,
      pluginInInfo: ignored,
      pluginInTag: ignored,
      pluginOnWebhook: ignored,
      kongKey: ignored,
    });
  });

  const api = (root: string, operation = "", path = "") => `openapi: 3.0.3
info: { title: A, version: "1" }
servers: [{ url: "https://a.internal" }]
components: { securitySchemes: { key: { type: apiKey, in: header, name: k }, basic: { type: http, scheme: basic } } }
${root}
paths:
  /a:
    get:
      operationId: one
      ${operation}
      responses: { "200": { description: OK, headers: { X-Kong-Request-Id: { schema: { type: string } } }, content: { application/json: { schema: { type: object, properties: { x-kong-foo: { type: string } } }, example: { x-kong-bar: 1 } } } } }
    ${path}
  /b:
    get:
      operationId: two
      responses: { "200": { description: OK } }
`;
  const messages = async (...args: Parameters<typeof api>) => (await run(api(...args))).map((i) => i.message);

  it("knows on which level a login is checked", async () => {
    assert.deepEqual(await messages(""), []);
    assert.deepEqual(await messages("security: [{ key: [] }]"), ['No Kong plugin checks "key", so Kong lets everyone use 2 operations']);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}"), []);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-acme-jwt: {}"), [], "a plugin of one's own");
    assert.deepEqual(await messages("security: [{ key: [] }]", "x-kong-plugin-key-auth: {}"), ['No Kong plugin checks "key", so Kong lets everyone use GET /b']);
    assert.deepEqual(await messages("security: [{ key: [] }]", "", "x-kong-plugin-key-auth: {}"), ['No Kong plugin checks "key", so Kong lets everyone use GET /b']);
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", "x-kong-plugin-key-auth: { enabled: false }"), [], "Kong then uses the one of the service");
    const op = "servers: [{ url: 'https://b.internal' }]\n      x-kong-plugin-key-auth: { enabled: false }";
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", op), ['No Kong plugin checks "key", so Kong lets everyone use GET /a'], "with a service of its own, both are for the route");
    assert.deepEqual(await messages("", "security: [{ key: [] }, { basic: [] }]"), ['No Kong plugin checks "key" or "basic", so Kong lets everyone use GET /a']);
    assert.deepEqual(await messages("security: [{ key: [] }, {}]"), [], "optional");
    assert.deepEqual(await messages("security: [{ key: [] }]\nx-kong-plugin-key-auth: {}", "security: []"), ["Kong asks for a login here (key-auth), but the description doesn't say so for GET /a"]);
  });

  it("corrects misspelled names", async () => {
    let text = api("x-kong-rate-limiting: { config: { minute: 5 } }\nx-kong-service-default: { retries: 3 }", "x-kong-plugin-corss: {}");
    for (let round = 0; round < 3; round++) {
      const result = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": text }), packs: [openapiPack], optional: ["kong"] });
      const fix = result.issues.filter((i) => i.ruleId.startsWith("kong/")).flatMap(fixesFor)[0];
      assert.ok(fix !== undefined, "there is another fix");
      const edit = editFor(fix.doc, fix.change);
      assert.ok(edit !== undefined);
      text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    }
    assert.deepEqual(await run(text), []);
    assert.match(text, /^x-kong-plugin-rate-limiting: \{ config/m);
    assert.match(text, /^x-kong-service-defaults: /m);
    assert.match(text, /x-kong-plugin-cors: \{\}/);
  });

  it("names things as decK does", () => {
    assert.deepEqual(["List Orders!", "/a/{order_id}/", "größe", "A__B--c_", "v1.list", "/"].map((s) => slug(s)), ["list-orders", "a-order-id", "grosse", "a-b-c", "v1-list", ""]);
    assert.notEqual(slug("注文"), slug("書籍"), "what can't be compared isn't called the same");
  });

  it("stays out of the way unless it is asked for", async () => {
    const result = await check([{ id: "a", entry: "mem:///a.yaml" }], { host: new MemoryHost({ "mem:///a.yaml": api("security: [{ key: [] }]") }), packs: [openapiPack], recommended: true });
    assert.ok(!result.issues.some((i) => i.ruleId.startsWith("kong/")));
  });
});
