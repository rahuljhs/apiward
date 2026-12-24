import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, HostError, tier3Rules, type Host } from "@apiward/engine";
import { openapiPack } from "@apiward/format-openapi";
import { createSandbox, sandboxUnsupported } from "../src/sandbox/index.ts";

const DIR = new URL("../../engine/test/fixtures/custom/", import.meta.url).href;
const mod = (name: string) => fileURLToPath(new URL(name, DIR));
const fileHost: Host = {
  async readText(uri) {
    try {
      return await readFile(new URL(uri), "utf8");
    } catch {
      throw new HostError("not-found", uri);
    }
  },
};

const unsupported = sandboxUnsupported();

describe("Tier 3 sandbox availability", () => {
  it("refuses to start where Node can't block the network (Node < 25)", { skip: unsupported === undefined && "this Node can isolate rules" }, () => {
    assert.throws(() => createSandbox({ modules: [] }), /can't run safely/);
  });
});

describe("Tier 3 rules in the Node sandbox", { skip: unsupported }, () => {
  // Created lazily: the suite body still runs when skipped (Node 24), and createSandbox refuses there.
  let sandboxInstance: ReturnType<typeof createSandbox> | undefined;
  const sandbox = new Proxy({} as ReturnType<typeof createSandbox>, {
    get: (_t, prop) => {
      sandboxInstance ??= createSandbox({
        modules: ["tier3-id-readonly.ts", "tier3-escape.ts", "tier3-crash.ts", "tier3-bad.ts"].map(mod),
        timeoutMs: 10_000,
      });
      const value = sandboxInstance[prop as keyof typeof sandboxInstance];
      return typeof value === "function" ? value.bind(sandboxInstance) : value;
    },
  });
  after(() => sandboxInstance?.close());

  it("loads modules, rejects invalid definitions, and runs checks on semantic and JSONPath targets", async () => {
    const described = await sandbox.describe([]);
    assert.deepEqual(described.modules.map((m) => m.definition.id), ["acme/id-readonly", "acme/escape", "acme/crash"]);
    assert.deepEqual(described.errors.map((e) => e.message), ['the "apiward/" namespace is reserved for built-in rules']);

    const set = tier3Rules(
      described.modules.map((m) => (m.definition.id === "acme/id-readonly" ? { ...m, options: { property: "id" } } : m)),
      sandbox,
    );
    const { issues } = await check([{ id: "shop", entry: DIR + "api.yaml" }], { host: fileHost, packs: [openapiPack], rules: set.rules });

    const byRule = (id: string) => issues.filter((i) => i.ruleId === id);
    assert.deepEqual(byRule("acme/id-readonly").map((i) => [i.location.pointer, i.message, i.severity, i.location.range.start.line]), [
      ["/components/schemas/Order/properties/id", "`id` must be readOnly", "warn", 41],
    ]);
    const escape = byRule("acme/escape")[0]?.message ?? "";
    assert.equal(escape, "read:ERR_ACCESS_DENIED write:ERR_ACCESS_DENIED spawn:ERR_ACCESS_DENIED net:ERR_ACCESS_DENIED worker:ERR_ACCESS_DENIED");
    assert.deepEqual(byRule("apiward/rule-crashed").map((i) => i.message), ["Rule acme/crash crashed: boom"]);
  });

  it("ctx.resolve finds every file of the API, whatever other rules select", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apiward-resolve-"));
    try {
      const write = (name: string, text: string) => writeFile(join(dir, name), text);
      await write("api.yaml", 'openapi: 3.1.0\ninfo: { title: T, version: "1" }\npaths:\n  /a/{id}:\n    get:\n      operationId: a\n      responses:\n        "200": { description: ok }\n        "400": { $ref: "other%20one.yaml#/E" }\n');
      await write("other one.yaml", "E: { description: bad, content: { application/json: { schema: { type: object, properties: { oops: { type: string } } } } } }\n");
      await write("ext.js", `export default { id: "t/ext", severity: "error", given: { type: "Operation" }, check(op, ctx) {
        const of = (ref) => JSON.stringify(ctx.resolve(ref))?.slice(0, 20);
        ctx.report({ message: [op.responses["400"].$ref, "#/info/title", "#/paths/~1a~1%7Bid%7D/get/operationId", "gone.yaml#/E", "http://[", "other%20one.yaml#/no"].map(of).join(" | ") });
      } };`);
      await write("other.js", 'export default { id: "t/other", severity: "warn", given: "$..properties.oops", check() {} };');
      const messages = async (...files: string[]) => {
        const box = createSandbox({ modules: files.map((f) => join(dir, f)), timeoutMs: 10_000 });
        try {
          const { modules, errors } = await box.describe([]);
          assert.deepEqual(errors, []);
          const { issues } = await check([{ id: "a", entry: pathToFileURL(join(dir, "api.yaml")).href }], { host: fileHost, packs: [openapiPack], rules: tier3Rules(modules, box).rules });
          return issues.filter((i) => i.ruleId === "t/ext" || i.ruleId === "apiward/rule-crashed").map((i) => [i.message, i.location.pointer]);
        } finally {
          await box.close();
        }
      };
      const expected = [['{"description":"bad" | "T" | "a" |  |  | ', "/paths/~1a~1{id}/get"]];
      assert.deepEqual(await messages("ext.js"), expected);
      assert.deepEqual(await messages("ext.js", "other.js"), expected);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("kills a rule that never returns and reports it as crashed", async () => {
    const slow = createSandbox({ modules: [mod("tier3-loop.ts")], timeoutMs: 1500 });
    try {
      const { modules } = await slow.describe([]);
      const set = tier3Rules(modules, slow);
      const started = Date.now();
      const { issues } = await check([{ id: "shop", entry: DIR + "api.yaml" }], { host: fileHost, packs: [openapiPack], rules: set.rules });
      assert.ok(Date.now() - started < 5000);
      assert.deepEqual(
        issues.filter((i) => i.ruleId === "apiward/rule-crashed").map((i) => i.message),
        ["Rule acme/loop crashed: timed out after 1500 ms"],
      );
    } finally {
      await slow.close();
    }
  });
});
