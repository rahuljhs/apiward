/** Our own services keep every rule that we recommend to others, down to the suggestions, without waivers. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { check, MemoryHost, parseWaivers } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { describeUploads } from "../src/mock/description.ts";
import { OPTIONAL_PACKS } from "../src/packs.ts";
import { describeService } from "../src/serve/description.ts";

/** Rule sets that can't apply, and why. A new one is used here by itself. */
const NOT_FOR_US: Readonly<Record<string, string>> = {
  kong: "for descriptions that are deployed to Kong: it asks for the address behind the gateway and for plugins",
};
const SETS = OPTIONAL_PACKS.filter((name) => !Object.hasOwn(NOT_FOR_US, name));

/** Every service, in each form that it can describe itself. */
const SERVICES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  "apiward serve": {
    "without a token": describeService("1.0.0", false),
    "with a token": describeService("1.0.0", true),
    "with OAuth 2": describeService("1.0.0", { scopes: ["apiward.check"], tokenUrl: "https://id.example.com/token" }),
    "with OAuth 2 and no scopes": describeService("1.0.0", { scopes: [] }),
  },
  "apiward mock --uploads": { "without a token": describeUploads("1.0.0", false), "with a token": describeUploads("1.0.0", true) },
};

const problems = async (doc: unknown) => {
  const result = await check([{ id: "a", entry: "mem:///openapi.json" }], { host: new MemoryHost({ "mem:///openapi.json": JSON.stringify(doc) }), packs: [openapiPack], recommended: true, optional: SETS });
  assert.deepEqual(result.apis[0]?.toolErrors, []);
  return result.issues.map((i) => `${i.severity} ${i.ruleId} ${i.location.pointer}: ${i.message}`);
};

for (const [service, forms] of Object.entries(SERVICES)) {
  describe(`${service} keeps all our rules`, () => {
    for (const [form, doc] of Object.entries(forms)) it(form, async () => assert.deepEqual(await problems(doc), []));
  });
}

describe("the rules for our own services", () => {
  it("really run", async () => {
    const doc = structuredClone(describeService("1.0.0", true)) as any;
    delete doc.components.schemas.Problem.properties.code;
    delete doc.components.schemas.Health.examples;
    assert.deepEqual((await problems(doc)).map((p) => p.split(" ")[1]).sort(), ["agents/error-has-code", "apiward/returned-property-described", "apiward/schema-example"]);
  });

  it("are those that contracts/ names, for every service, and no rule is waived there", () => {
    const folder = new URL("../../../contracts/", import.meta.url);
    const config = readFileSync(new URL(".apiward.yaml", folder), "utf8");
    assert.ok(config.includes(`extends: [${["recommended", ...SETS].map((s) => `apiward:${s}`).join(", ")}]`), config);
    const files = readdirSync(folder).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, Object.keys(SERVICES).length);
    for (const f of files) assert.ok(config.includes(`entry: ${f}`), f);
    // Intended breaking changes can be there (`change:`), but nothing that a rule finds
    const waivers = new URL(".apiward/waivers.yaml", folder);
    if (existsSync(waivers)) assert.deepEqual(parseWaivers(readFileSync(waivers, "utf8"), "waivers.yaml").waivers, []);
    assert.equal(existsSync(new URL(".apiward/baselines", folder)), false);
  });
});
