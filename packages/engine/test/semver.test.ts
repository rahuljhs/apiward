import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRange, satisfies } from "../src/project/semver.ts";

// Cases follow npm's node-semver behaviour.
const yes: [string, string][] = [
  ["1.2.3", "1.2.3"], ["1.2.3", "^1.0.0"], ["1.9.9", "^1.2"], ["1.2.3", "~1.2.0"], ["1.2.9", "~1.2"], ["1.5.0", "~1"],
  ["0.2.5", "^0.2.3"], ["0.0.3", "^0.0.3"], ["2.0.0", ">=1.0 <3"], ["1.0.0", ">=1.0 <2"], ["1.4.0", "1.x"], ["3.0.0", "*"],
  ["1.2.3", ""], ["2.0.0", "1 || 2"], ["1.5.0", "1.2.3 - 1.9"], ["2.0.0", ">1"], ["1.3.0", ">1.2"], ["1.2.4", ">1.2.3"],
  ["1.9.9", "<=1"], ["1.2.9", "<=1.2"], ["1.2.3-beta.2", ">=1.2.3-beta.1"], ["1.0.0", ">= 1.0.0"], ["1.2.3", "=1.2.3"],
];
const no: [string, string][] = [
  ["2.0.0", "^1.0.0"], ["1.3.0", "~1.2.0"], ["0.3.0", "^0.2.3"], ["0.0.4", "^0.0.3"], ["1.0.0", ">1"], ["1.2.3", ">1.2"],
  ["2.0.0", "<=1"], ["1.3.0", "<=1.2"], ["3.0.0", ">=1.0 <3"], ["2.0.0-rc.1", "^1.0.0"], ["2.0.0-rc.1", ">=1.0.0"],
  ["1.2.3-beta.1", ">=1.2.3-beta.2"], ["1.2.4-beta", ">=1.2.3-beta.1"], ["not-a-version", "*"], ["1.0.0", "^banana"],
];

describe("semver ranges", () => {
  for (const [v, r] of yes) it(`${v} satisfies "${r}"`, () => assert.equal(satisfies(v, r), true));
  for (const [v, r] of no) it(`${v} does not satisfy "${r}"`, () => assert.equal(satisfies(v, r), false));
  it("rejects invalid ranges", () => {
    assert.equal(parseRange("^1.2.3.4"), undefined);
    assert.equal(parseRange(">=one"), undefined);
  });
});
