// Runs the official JSON-Schema-Test-Suite (vendor/JSON-Schema-Test-Suite) for draft-04 and 2020-12.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fromValue } from "../src/model.ts";
import { compileSchema, Effort, type CompiledSchema, type Dialect } from "../src/schema/index.ts";

const dir = join(import.meta.dirname, "../../../vendor/JSON-Schema-Test-Suite/tests");

interface Case {
  description: string;
  schema: unknown;
  compatibility?: string;
  tags?: string[];
  externalSchemas?: Record<string, unknown>;
  tests: { description: string; data: unknown; valid: boolean }[];
}

/** Known failures, keyed by `<version>|<file>|<case description>|<test description>`. Keep tiny. */
const EXCLUSIONS: Record<string, string> = {};

/** Formats we do not assert (need Unicode IDNA tables); their format-assertion cases are skipped, not failed. */
const UNSUPPORTED_FORMATS = new Set(["idn-email", "idn-hostname"]);

/** Assertion cases needing full IDNA2008 / RFC 5891 checks of A-labels (punycode). */
const IDNA_CASES = new Set(["validation of A-label (punycode) host names", "validation of separators in internationalized host names"]);

function applies(compatibility: string | undefined, version: number): boolean {
  if (compatibility === undefined) return true;
  let valid = true;
  for (const c of compatibility.split(",")) {
    const m = /^(<=|=)?(\d+)$/.exec(c.trim());
    if (m === null) continue;
    const op = m[1] ?? "";
    const ver = Number(m[2]);
    valid = op === "" ? version >= ver : op === "<=" ? version <= ver : version === ver;
    if (version <= ver) break;
  }
  return valid;
}

const VERSIONS: [number, Dialect][] = [
  [4, "draft-04"],
  [2020, "2020-12"],
];

/** With too few steps, whatever their number, a value that is right isn't called wrong, and one that is wrong isn't called right. */
function cutOff(validator: CompiledSchema, data: unknown, valid: boolean): string | undefined {
  const node = fromValue(data);
  for (let steps = 0, more = true; more && steps < 200; steps++) {
    const errors = validator.validate(node, { effort: new Effort(steps) });
    more = errors.at(-1)?.unchecked === true;
    if (valid && errors.length > (more ? 1 : 0)) return `wrong after ${steps} steps`;
    if (!valid && errors.length === 0) return `right after ${steps} steps`;
    if (!valid && !more && validator.isValid(node, { effort: new Effort(steps) })) return `isValid is right after ${steps} steps`;
  }
  return undefined;
}

const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const totals = new Map<number, { passed: number; skipped: number; excluded: number }>();

for (const [version, dialect] of VERSIONS) {
  const counts = { passed: 0, skipped: 0, excluded: 0 };
  totals.set(version, counts);
  for (const file of files) {
    const format = /^format-(.+)\.json$/.exec(file)?.[1];
    const doc = JSON.parse(readFileSync(join(dir, file), "utf8")) as { tests: Case[] };
    const cases = doc.tests.filter((c) => applies(c.compatibility, version));
    if (cases.length === 0) continue;
    test(`suite ${dialect}: ${file}`, () => {
      const failures: string[] = [];
      for (const c of cases) {
        const assertion = c.tags?.includes("format-assertion") ?? false;
        if (assertion && (UNSUPPORTED_FORMATS.has(format ?? "") || (format === "hostname" && IDNA_CASES.has(c.description)))) {
          counts.skipped += c.tests.length;
          continue;
        }
        const external = new Map(Object.entries(c.externalSchemas ?? {}).map(([k, v]) => [k.split("#")[0] as string, v]));
        const validator = compileSchema(c.schema, {
          dialect,
          baseUri: "https://test.json-schema.org/root.json",
          retrieve: (uri) => external.get(uri),
          assertFormats: assertion,
        });
        for (const t of c.tests) {
          const key = `${version}|${file}|${c.description}|${t.description}`;
          if (EXCLUSIONS[key] !== undefined) {
            counts.excluded++;
            continue;
          }
          const errors = validator.validate(fromValue(t.data));
          if (errors.length === 0 !== t.valid) {
            failures.push(`${key} (expected ${t.valid ? "valid" : "invalid"}) ${JSON.stringify(t.data)}\n    ${errors.map((e) => `${e.schemaPointer}: ${e.message}`).join("\n    ")}`);
          } else if (validator.isValid(fromValue(t.data)) !== t.valid) {
            failures.push(`isValid disagrees with validate: ${key}`);
          } else {
            counts.passed++;
            const wrong = cutOff(validator, t.data, t.valid);
            if (wrong !== undefined) failures.push(`${wrong}: ${key}`);
          }
        }
      }
      assert.deepEqual(failures, []);
    });
  }
}

test("suite totals", () => {
  for (const [version, c] of totals) {
    console.log(`JSON-Schema-Test-Suite ${version}: ${c.passed} passed, ${c.skipped} skipped (unsupported formats), ${c.excluded} excluded`);
  }
  assert.ok(Object.keys(EXCLUSIONS).length <= 5);
});
