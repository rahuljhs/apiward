import type { RuleMeta, SeveritySetting } from "@apiward/engine";
import type { Family } from "../types.ts";
import { HOW_TO_FIX, SWAGGER_2 } from "./advice.ts";

// Anchors are checked against the published spec HTML (spec.openapis.org) by
// test/conformance-anchors.test.ts, using the id lists in vendor/oai-tests/anchors/.
export const SPEC_BASE: Record<Family, string> = {
  "2.0": "https://spec.openapis.org/oas/v2.0",
  "3.0": "https://spec.openapis.org/oas/v3.0.4",
  "3.1": "https://spec.openapis.org/oas/v3.1.1",
  "3.2": "https://spec.openapis.org/oas/v3.2.1",
};

/** Where Swagger 2.0 says what OpenAPI 3 says in a section with another name. */
const SWAGGER_2_SECTIONS: Readonly<Record<string, string>> = {
  "openapi-object": "swagger-object",
  "operation-parameters": "operation-object",
  "media-type-object": "example-object",
  "paths-path": "paths-object",
  "discriminator-object": "composition-and-inheritance-polymorphism",
};

/** The start of a family's rule IDs: "oas3.1", or "swagger2". */
export function rulePrefix(family: Family): string {
  return family === "2.0" ? "swagger2" : `oas${family}`;
}

export interface MetaOptions {
  /** Defaults to "error". Use "warn" where the spec says SHOULD or "SHALL be ignored". */
  readonly severity?: SeveritySetting;
  /** Defaults to true for errors and false otherwise (FR-SC-5: only MUSTs are locked). */
  readonly locked?: boolean;
}

/** Metadata for a spec-compliance rule (FR-SC-4, FR-SC-5). */
export function complianceMeta(family: Family, name: string, anchor: string, why: string, options: MetaOptions = {}): RuleMeta {
  const swagger = family === "2.0" ? SWAGGER_2[name] : undefined;
  const section = family === "2.0" ? (SWAGGER_2_SECTIONS[anchor] ?? anchor) : anchor;
  const severity = options.severity ?? "error";
  return {
    id: `${rulePrefix(family)}/${name}`,
    category: "compliance",
    severity,
    locked: options.locked ?? severity === "error",
    formats: ["openapi"],
    why: swagger?.why ?? why,
    howToFix: swagger?.howToFix ?? (HOW_TO_FIX[name] as string),
    docs: `${SPEC_BASE[family]}#${section}`,
  };
}
