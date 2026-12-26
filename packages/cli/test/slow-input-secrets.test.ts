import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { check, compileRules, MemoryHost } from "@apiward/engine";
import { packs } from "../src/runner.ts";
import { MB } from "./slow-input.ts";

describe("text made to be slow: apiward:secrets", () => {
  it("long texts that are nearly credentials, for apiward:secrets and a rule with secret", async () => {
    const starts = ["ghp_", "ghs_1_eyJ", "ghs_a_eyJa.", "github_pat_", "glpat-", "glpat-a.", "xoxb-", "xoxb-123456789-", "xoxe.xoxp-1-", "xapp-1-A1234567-", "sk_live_", "npm_", "pypi-", "AIza", "SG.", "SG.aaaaaaaaaaaaaaaaaaaa.", "dop_v1_", "shpat_", "hvs.", "hf_", "hf_oauth_", "sk-", "sk-ant-api03-", "T3Blbk" + "FJ", "sk-aaaaaaaaaaaaaaaaT3Blbk" + "FJ", "AccountKey=", "hooks.slack.com/services/T1234567/", "hooks.slack.com/workflows/T1234567/A1234567/1", "AccessKeyId=AKIA", "&amp;", "&amp;token=", "://a:b1@$", "://a:b1@sha256:", "eyJ", "eyJhbGciOiJ9.", "eyJhbGciOiJ9.eyJhbGciOiJ9.", "Bearer ", "bearer a", "Basic ", "Basic QWxhZGRpbjpv", "://", "://a:", "://a:b", "a:b@", "?token=", "&api_key=a1", "-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA ", "-----BEGIN A B C ", "\\n", "%3D", "=", "A", "a1", ".", "-", "_",
      "glpat-aaaaaaaaaaaaaaaaaaaa...", "Bearer%20", "Bearer+", "Basic%20", "Basic+", "%20", "+", "\\nBearer ", "eyAi", "ewog.", "ewogICJhbGciOiJ9.ewogICJhbGciOiJ9.", "Bearer eyAi.ey", ".ey", "shpca_", "Bearer%2F", "Bearer a%2F", "Basic%2B", "%2F", "%2", "?token=%2F", "://a:%2F", "://a:b@/", "://a:b@(", "config-", "a1_", "?api_key=0a", `?api_key=${"7c9e66f9".repeat(4)}`];
    const id = "AKIA" + "Q3V7XK2M" + "T5RZ4LWB";
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    // What is long after a start, and what is read only if the start is right
    const long: [string, string][] = [
      ...["glpat-k7", "gloas-k7"].map((start): [string, string] => [`${start}…`, start + ".".repeat(MB)]),
      ...[" ", "\\n", " &", "&Signature", "'", ",\n"].map((after): [string, string] => [`AccessKeyId=${JSON.stringify(after)}`, `AccessKeyId=${id}${after.repeat(500)}&`.repeat(MB / 1000)]),
      ["a signed part of 1 MB", `AccessKeyId=${id}${" ".repeat(MB)}&`],
      ...["\\", "\\\\n", "a:", ":\n", "A".repeat(39) + ":", "A".repeat(40) + " "].map((after): [string, string] => [`a key and ${JSON.stringify(after.slice(0, 5))}`, `-----BEGIN PRIVATE KEY-----${after.repeat(Math.ceil(1000 / after.length))}`.repeat(MB / 1000)]),
      ["a hexadecimal key", `?api_key=${"7c9e66f98a".repeat(MB / 10)}g`],
      ["a password of digits", `Basic ${base64(`anna:anna${"1".repeat(MB / 2)}a`)}`],
      ["a password of weak words", `Basic ${base64(`anna:${"passroot7K".repeat(MB / 20)}`)}`],
      ["a password of letters", `Basic ${base64(`anna:${"vKqmZrTwLp".repeat(MB / 20)}`)}`],
      ["an ID in signed URLs, and without one at the end", `https://a.com/?AWSAccessKeyId=${id}&Signature=a `.repeat(MB / 60) + `AccessKeyId=${id}`],
      ["a key after many placeholders", `${"-----BEGIN PRIVATE " + "KEY-----"}\n...\n`.repeat(MB / 30) + ["-----BEGIN PRIVATE ", "KEY-----"].join("") + "\n" + "k7VbQ2mXz9".repeat(8)],
      ...["\\", "\\/", "\\u0026", "\\u002", "\\\\\\/:", ":\\/\\/a:"].map((escape): [string, string] => [`escapes such as ${escape}`, escape.repeat(MB / escape.length)]),
      ["credentials between escapes", `\\/${id} `.repeat(MB / 23)],
      ["an encoded token", `?access_token=${"k7%2Fb9%2B".repeat(MB / 10)}`],
      ["a token before full stops", `Bearer k7Vb2QmXz94Tq8LwRc1N${".".repeat(MB)}`],
      ["a readable name", `glagent-${"config-for-prod2_".repeat(MB / 17)}`],
      ["one that is nearly readable", `Bearer ${"a-1".repeat(MB / 3)}_9x9x`],
      ["a key of zeros", `-----BEGIN PRIVATE KEY-----${"A".repeat(900)}`.repeat(MB / 1000)],
      ["a long user", `Basic ${base64(`${"a7".repeat(MB / 4)}:${"a7".repeat(MB / 4)}1`)}`],
    ];
    const { rules } = compileRules({ "acme/a": { secret: "acme_[a-z0-9]{32}" }, "acme/b": { secret: "^(a+)+$" } }, { baseUri: "mem:///c.yaml" });
    for (const [start, text] of [...starts.map((s) => [s, s.repeat(Math.ceil(MB / s.length))] as const), ...long]) {
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1", description: text }, paths: {}, [`x-${text}`]: { a: 1 } }) });
      const began = performance.now();
      const result = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional: ["secrets"], rules });
      assert.ok(performance.now() - began < 3000, `${start}: ${(performance.now() - began).toFixed(0)} ms`);
      assert.deepEqual(result.issues.filter((i) => i.ruleId === "apiward/rule-crashed"), [], start);
    }
  });

  it("thousands of references to the same values, and credentials below very long names, for apiward:secrets", async () => {
    const many = 5000;
    const token = "ghp_" + "k3Vx9QmT2bLr7YwN" + "c5HsJ8dFg4ZpR6uKa1Ee";
    const ref = { $ref: "#/components/schemas/s" };
    const schemas = { s: { description: "x ".repeat(MB / 2), default: token, properties: Object.fromEntries(Array.from({ length: many }, (_, i) => [`p${i}`, ref])) } };
    const paths = Object.fromEntries(Array.from({ length: many }, (_, i) => [`/a${i}`, { get: { responses: { 200: { description: "OK", content: { "application/json": { schema: ref } } } } } }]));
    let below: object = Object.fromEntries(Array.from({ length: many }, (_, i) => [`n${i}`, token]));
    for (let i = 0; i < 10; i++) below = { [`${i}${"y".repeat(MB / 1000)}`]: below };
    const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths, components: { schemas } }), "mem:///b.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1" }, paths: {}, "x-a": below }) });
    const time = async (entry: string, optional: string[]) => {
      const start = performance.now();
      const { issues } = await check([{ id: "a", entry }], { host, packs, optional });
      return { ms: performance.now() - start, found: issues.filter((i) => i.ruleId.startsWith("secrets/")).length };
    };
    for (const [entry, found] of [["mem:///a.json", 1], ["mem:///b.json", many]] as const) {
      const without = await time(entry, []);
      const run = await time(entry, ["secrets"]);
      assert.equal(run.found, found);
      assert.ok(run.ms - without.ms < 1500, `${entry}: ${run.ms.toFixed(0)} ms, ${without.ms.toFixed(0)} without`);
    }
  });

  it("thousands of credentials in one text and one object, for apiward:secrets and a rule with secret", async () => {
    const many = 20_000;
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let seed = 7;
    const ids = Array.from({ length: many }, () => "AKIA" + Array.from({ length: 16 }, () => letters[(seed = (seed * 48271) % 2147483647) % 32]).join(""));
    const { rules } = compileRules({ "acme/a": { secret: "^AKIA[A-Z0-9]{16}$" } }, { baseUri: "mem:///c.yaml" });
    // The second one is written with an escape after each, so that the file doesn't have the same text
    for (const more of [{ description: ids.map((id) => `AccessKeyId=${id}`).join(" ") }, { description: ids.join("\n") }, { "x-a": Object.fromEntries(ids.map((id) => [id, 1])) }]) {
      const host = new MemoryHost({ "mem:///a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "A", version: "1", ...more }, paths: {} }) });
      const began = performance.now();
      const { issues } = await check([{ id: "a", entry: "mem:///a.json" }], { host, packs, optional: ["secrets"], rules });
      assert.ok(performance.now() - began < 3000, `${(performance.now() - began).toFixed(0)} ms`);
      assert.ok(issues.filter((i) => i.ruleId === "secrets/known-token").length > many * 0.8);
    }
  });
});
