import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyBaseline,
  applyWaivers,
  createBaseline,
  inlineWaivers,
  loadConfig,
  parseBaseline,
  parseJson,
  parseWaivers,
  severityOverrides,
  type Issue,
} from "../src/index.ts";

const CFG = "file:///repo/.apiward.yaml";

describe("project config", () => {
  it("loads the documented example shape with defaults", () => {
    const { config, errors } = loadConfig(
      `apiward: "^1.0"
context: ci
apis:
  orders-v1:
    entry: specs/orders/v1/openapi.yaml
    status: deprecated
    sunset: 2027-06-30
  orders-v2:
    entry: specs/orders/v2/openapi.yaml
    supersedes: orders-v1
    rules:
      acme/error-format: error
  graph:
    format: graphql
    files: [schema/**/*.graphql]
shared: [specs/common/**]
rules:
  apiward/tags-defined: off
`,
      CFG,
    );
    assert.deepEqual(errors, []);
    assert.ok(config);
    assert.equal(config.context, "ci");
    assert.deepEqual(config.extends, ["apiward:recommended"]);
    const [v1, v2, graph] = config.apis;
    assert.equal(v1?.entry, "file:///repo/specs/orders/v1/openapi.yaml");
    assert.equal(v1?.status, "deprecated");
    assert.equal(v1?.baseline, "file:///repo/.apiward/baselines/orders-v1.json");
    assert.equal(v2?.supersedes, "orders-v1");
    assert.equal(v2?.status, "active");
    assert.deepEqual(graph?.files, ["schema/**/*.graphql"]);
    assert.equal(config.waivers, "file:///repo/.apiward/waivers.yaml");
    assert.deepEqual([...severityOverrides(config.rules)], [["apiward/tags-defined", "off"]]);
  });

  it("reports schema errors at config positions, in plain language", () => {
    const { config, errors } = loadConfig(
      `apis:
  orders:
    entri: specs/orders.yaml
  other:
    entry: a.yaml
    status: retird
`,
      CFG,
    );
    assert.equal(config, undefined);
    const msgs = errors.map((e) => `${e.start?.line}: ${e.message}`);
    assert.ok(msgs.some((m) => m.startsWith("3: apis.orders: property \"entri\" is not allowed")), msgs.join("\n"));
    assert.ok(msgs.some((m) => m.startsWith("6: apis.other.status: must be one of")), msgs.join("\n"));
  });

  it("rejects unknown and cyclic supersedes", () => {
    const unknown = loadConfig("apis:\n  b: { entry: b.yaml, supersedes: a }\n", CFG);
    assert.match(unknown.errors[0]?.message ?? "", /unknown API "a"/);
    const cyclic = loadConfig("apis:\n  a: { entry: a.yaml, supersedes: b }\n  b: { entry: b.yaml, supersedes: a }\n", CFG);
    assert.match(cyclic.errors[0]?.message ?? "", /cycle: a → b → a/);
  });

  it("reports YAML syntax errors", () => {
    const { errors } = loadConfig("apis: [\n", CFG);
    assert.equal(errors.length, 1);
  });
});

function issue(ruleId: string, pointer: string, fingerprint: string, api = "orders"): Issue {
  const pos = { line: 1, column: 1, offset: 0 };
  return {
    ruleId,
    severity: "error",
    category: "compliance",
    message: `${ruleId} at ${pointer}`,
    why: "",
    docs: "",
    api,
    format: "openapi",
    location: { uri: "file:///repo/a.yaml", pointer, range: { start: pos, end: pos } },
    fingerprint,
  };
}

describe("model safety", () => {
  it("toValue keeps inherited-looking keys and never sets the prototype", async () => {
    const { toValue } = await import("../src/index.ts");
    const { doc } = parseJson('{"__proto__":{"polluted":1},"constructor":{"type":"string"},"toString":2}', "mem:///a.json");
    assert.ok(doc);
    const v = toValue(doc.root) as Record<string, unknown>;
    assert.deepEqual(Object.keys(v), ["__proto__", "constructor", "toString"]);
    assert.equal(Object.getPrototypeOf(v), Object.prototype);
    assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
  });
});

describe("baselines", () => {
  it("round-trips, suppresses known issues by fingerprint and lists fixed ones", () => {
    const old = [issue("r/a", "/paths", "f1"), issue("r/b", "/info", "f2"), issue("r/a", "/x", "f1")];
    const text = createBaseline("orders", old);
    assert.equal(text, createBaseline("orders", [...old].reverse()), "stable output");
    const { baseline, error } = parseBaseline(text, "file:///b.json");
    assert.equal(error, undefined);
    assert.ok(baseline);

    // f1 occurs once now (one fixed), f2 is gone, f3 is new
    const now = [issue("r/a", "/paths", "f1"), issue("r/c", "/new", "f3")];
    const { issues, fixed } = applyBaseline(now, baseline);
    assert.deepEqual(issues.map((i) => i.suppressed?.kind ?? "new"), ["baseline", "new"]);
    assert.deepEqual(fixed.map((f) => f.fingerprint).sort(), ["f1", "f2"]);
  });

  it("doesn't count waived issues as fixed baseline entries", () => {
    const { baseline } = parseBaseline(createBaseline("orders", [issue("r/a", "/x", "f1")]), "file:///b.json");
    assert.ok(baseline);
    const waived = { ...issue("r/a", "/x", "f1"), suppressed: { kind: "waiver" as const, reason: "ok" } };
    const { issues, fixed } = applyBaseline([waived], baseline);
    assert.deepEqual(fixed, []);
    assert.equal(issues[0]?.suppressed?.kind, "waiver");
  });

  it("rejects files that aren't baselines", () => {
    assert.match(parseBaseline('{"issues": []}', "file:///b.json").error ?? "", /not an Apiward baseline/);
  });
});

describe("waivers", () => {
  it("waives by rule + pointer prefix, honours api and expiry", () => {
    const { waivers, problems } = parseWaivers(
      `- rule: r/a
  api: orders
  pointer: /paths/~1orders
  reason: Legacy clients
  owner: "@payments"
  expires: 2027-03-31
- rule: r/b
  pointer: /info
  reason: Old
  expires: 2020-01-01
- rule: r/c
  pointer: /x
`,
      "file:///repo/.apiward/waivers.yaml",
    );
    assert.deepEqual(problems.map((p) => p.message), ["a waiver needs a reason"]);
    const issues = [
      issue("r/a", "/paths/~1orders/get", "1"),
      issue("r/a", "/paths/~1ordersX", "2"),
      issue("r/a", "/paths/~1orders", "3", "billing"),
      issue("r/b", "/info", "4"),
    ];
    const r = applyWaivers(issues, waivers, "2026-12-17");
    assert.deepEqual(r.issues.map((i) => i.suppressed?.kind ?? "-"), ["waiver", "-", "-", "-"]);
    assert.equal(r.issues[0]?.suppressed?.owner, "@payments");
    assert.deepEqual(r.expired.map((w) => w.rule), ["r/b"]);
  });

  it("says which field of a waiver is misspelled, and doesn't apply it", () => {
    const parse = (entry: string) => parseWaivers(`- { ${entry} }\n`, "file:///w.yaml");
    const rule = "rule: r/a, pointer: /info, reason: temporary";
    const change = "change: operation-removed, subject: GET /a, reason: temporary";
    for (const [entry, message] of [
      [`${rule}, expire: 2026-12-31`, 'unknown field "expire"; did you mean "expires"?'],
      [`${change}, expire: 2026-12-31`, 'unknown field "expire"; did you mean "expires"?'],
      [`${rule}, subject: GET /a`, 'unknown field "subject"; it takes rule, api, pointer, file, reason, owner, expires'],
      [`${change}, pointer: /info`, 'unknown field "pointer"; it takes change, api, subject, reason, owner, expires'],
      [`${rule}, __proto__: x`, 'unknown field "__proto__"; it takes rule, api, pointer, file, reason, owner, expires'],
      // It would be for every API
      [`${change}, api: `, "api is empty; leave it out if this is for every API"],
      [`${change}, api: [a, b]`, "api must be the name of one API"],
      [`${rule}, api: [a, b]`, "api must be the name of one API"],
      [`${rule}, owner: [a]`, "owner must be text"],
    ] as const) {
      assert.deepEqual(parse(entry), { waivers: [], changes: [], problems: [{ source: "file:///w.yaml [0]", message }] }, entry);
    }
    for (const entry of [rule, change]) {
      const { waivers, changes, problems } = parse(`${entry}, api: 2024, owner: `);
      assert.deepEqual([[...waivers, ...changes].map((w) => [w.api, w.owner]), problems], [[["2024", undefined]], []], "a number is a name, and an empty owner is none");
    }
    assert.deepEqual(parse(`${change}, api: 2024.10`).changes.map((c) => c.api), ["2024.10"], "as written");
    assert.deepEqual(parse(`${rule}, api: 1.0`).waivers.map((w) => w.api), ["1.0"], "as written");
    for (const empty of ["-\n", "- null\n", "- text\n", "- []\n"]) assert.deepEqual(parseWaivers(empty, "file:///w.yaml").problems, [{ source: "file:///w.yaml [0]", message: "a waiver needs a rule" }], empty);
    // The others still count
    const both = parseWaivers(`- { ${rule}, expire: 2026-12-31 }\n- { ${rule}, api: a, file: b.yaml, owner: c, expires: 2026-12-31 }\n`, "file:///w.yaml");
    assert.deepEqual([both.waivers.map((w) => w.source), both.problems.length], [["file:///w.yaml [1]"], 1]);
  });

  it("takes only days that exist as an expiry date", () => {
    for (const entry of ["rule: r/a, pointer: /info, reason: x", "change: operation-removed, subject: GET /a, reason: x"]) {
      const ok = (date: string) => {
        const { waivers, changes, problems } = parseWaivers(JSON.stringify([{ ...Object.fromEntries(entry.split(", ").map((f) => f.split(": "))), expires: date }]), "file:///w.json");
        assert.equal(waivers.length + changes.length + problems.length, 1, date);
        if (problems.length > 0) assert.match(problems[0]?.message ?? "", /expires must be a date that exists/);
        return problems.length === 0;
      };
      for (const date of ["2026-01-01", "2026-12-31", "2026-04-30", "2026-02-28", "2028-02-29", "2000-02-29"]) assert.ok(ok(date), date);
      for (const date of ["2026-99-99", "2026-00-10", "2026-13-01", "2026-01-00", "2026-01-32", "2026-04-31", "2026-02-29", "2100-02-29", "2026-1-1", "2026-01-01T00:00:00Z", ""]) assert.ok(!ok(date), date);
    }
  });

  it("checks the fields of a waiver in a description too", () => {
    const problems = (fields: object) => {
      const { doc } = parseJson(JSON.stringify({ info: { "x-apiward-waive": [{ rule: "r/a", reason: "x", ...fields }] } }), "file:///a.json");
      const r = inlineWaivers([doc as NonNullable<typeof doc>], "a");
      assert.equal(r.waivers.length + r.problems.length, 1);
      return r.problems.map((p) => p.message);
    };
    assert.deepEqual(problems({ owner: "me", expires: "2028-02-29" }), []);
    assert.deepEqual(problems({ expire: "2026-12-31" }), ['unknown field "expire"; did you mean "expires"?']);
    assert.deepEqual(problems({ "z\n::error::x\u001b[2J": 1 }), ['unknown field "z\\u000a::error::x\\u001b[2J"; it takes rule, reason, owner, expires']);
    assert.match(problems({ expires: "2026-02-30" })[0] ?? "", /a date that exists/);
    assert.deepEqual(problems({ pointer: "/paths" }), ['"pointer" is only for the waivers file: a waiver in a description is for the place that it is in']);
  });

  it("reads inline x-apiward-waive with the node's pointer", () => {
    const { doc } = parseJson(
      JSON.stringify({ paths: { "/a": { get: { "x-apiward-waive": [{ rule: "r/a", reason: "because" }] } } } }),
      "file:///a.json",
    );
    assert.ok(doc);
    const { waivers } = inlineWaivers([doc], "orders");
    assert.deepEqual(
      waivers.map((w) => [w.rule, w.api, w.pointer]),
      [["r/a", "orders", "/paths/~1a/get"]],
    );
  });
});
