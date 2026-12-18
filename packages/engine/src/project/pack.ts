import { positionAt, toValue, type Document } from "../model.ts";
import { compileSchema, type CompiledSchema } from "../schema/index.ts";
import { parseJson } from "../syntax/json.ts";
import { parseYaml } from "../syntax/yaml/index.ts";
import type { ConfigError } from "./config.ts";
import { parseRange, parseVersion } from "./semver.ts";

/** File that marks a folder or npm package as an Apiward rule pack (docs/design/rules.md §6). */
export const PACK_FILE = "apiward-pack.yaml";

export interface PackManifest {
  readonly uri: string;
  readonly name: string;
  readonly version: string;
  /** Compatible engine range, e.g. ">=1.0 <2". */
  readonly engine?: string;
  readonly extends: readonly string[];
  /** Inline rule map. */
  readonly rules: Readonly<Record<string, unknown>>;
  /** Globs (relative to the pack) of rule files: *.yaml with a rules map, *.ts/*.js Tier 3 modules. */
  readonly ruleFiles: readonly string[];
  readonly doc: Document;
}

const SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["name", "version"],
  properties: {
    name: { type: "string", pattern: "^(@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$" },
    version: { type: "string" },
    description: { type: "string" },
    apiward: { type: "string" },
    extends: { type: "array", items: { type: "string", minLength: 1 } },
    rules: {
      oneOf: [{ type: "object" }, { type: "string" }, { type: "array", items: { type: "string" } }],
    },
    fixes: { type: "string" },
    docs: { type: "string" },
  },
};
let validator: CompiledSchema | undefined;

export function loadPackManifest(text: string, uri: string): { manifest?: PackManifest; errors: ConfigError[] } {
  const parsed = /\.json$/i.test(uri) ? parseJson(text, uri) : parseYaml(text, uri);
  const doc = parsed.doc;
  if (doc === undefined || parsed.diagnostics.length > 0) {
    return { errors: parsed.diagnostics.map((d) => ({ uri, pointer: "", message: d.message, ...(d.start !== undefined && doc ? { start: positionAt(doc, d.start) } : {}) })) };
  }
  validator ??= compileSchema(SCHEMA, { dialect: "2020-12", baseUri: "https://apiward.invalid/pack.json" });
  const errors: ConfigError[] = validator.validate(doc.root).map((e) => ({
    uri,
    pointer: "/" + e.instancePointer.join("/"),
    message: `${e.instancePointer.length ? `${e.instancePointer.join(".")}: ` : ""}${e.message}`,
    start: positionAt(doc, e.instance.range.start),
  }));
  if (errors.length > 0) return { errors };

  const raw = toValue(doc.root) as { name: string; version: string; apiward?: string; extends?: string[]; rules?: unknown };
  if (parseVersion(raw.version) === undefined) errors.push({ uri, pointer: "/version", message: `version "${raw.version}" is not a semver version like 1.2.0` });
  if (raw.apiward !== undefined && parseRange(raw.apiward) === undefined) errors.push({ uri, pointer: "/apiward", message: `apiward "${raw.apiward}" is not a version range like ">=1.0 <2"` });
  if (errors.length > 0) return { errors };

  const rules = typeof raw.rules === "object" && raw.rules !== null && !Array.isArray(raw.rules) ? (raw.rules as Record<string, unknown>) : {};
  const ruleFiles = typeof raw.rules === "string" ? [raw.rules] : Array.isArray(raw.rules) ? (raw.rules as string[]) : [];
  return {
    errors: [],
    manifest: {
      uri,
      name: raw.name,
      version: raw.version,
      ...(raw.apiward !== undefined ? { engine: raw.apiward } : {}),
      extends: raw.extends ?? [],
      rules,
      ruleFiles,
      doc,
    },
  };
}

/** `npm:@acme/rules@^2` → { name: "@acme/rules", range: "^2" }; undefined if it isn't an npm reference. */
export function parseNpmRef(ref: string): { name: string; range: string } | undefined {
  const m = /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(.+))?$/.exec(ref);
  return m ? { name: m[1] as string, range: m[2] ?? "*" } : undefined;
}
