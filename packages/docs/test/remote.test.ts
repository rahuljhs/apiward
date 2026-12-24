import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addressOf } from "../src/remote.ts";

describe("requests to a server", () => {
  it("go to the API", () => {
    for (const [base, target, url] of [
      ["https://a.test/v1", "/pets?limit=3", "https://a.test/v1/pets?limit=3"],
      ["https://a.test/v1/", "/pets", "https://a.test/v1/pets"],
      ["https://a.test", "/", "https://a.test/"],
      ["https://a.test", "//evil.test/x", "https://a.test//evil.test/x"],
      ["https://a.test/v1", "/a/../b", "https://a.test/v1/b"],
    ] as const) assert.equal(addressOf(base, target), url);
  });

  it("can't be led out of it by a description", () => {
    for (const [base, target] of [
      ["https://a.test/m/evil/v1", "/../../../mocks/orders"],
      ["https://a.test/m/evil", "/%2e%2e/orders"],
      ["https://a.test/m/evil", "\\..\\..\\mocks"],
      ["https://a.test/m/evil", "x"],
      ["https://a.test", ".evil.test/x"],
      ["https://a.test", "@evil.test/x"],
      ["https://a.test", ":81/x"],
    ] as const) assert.throws(() => addressOf(base, target), /leave the API/, target);
  });
});
