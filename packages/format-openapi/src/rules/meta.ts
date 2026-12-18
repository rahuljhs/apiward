import type { RuleMeta, SeveritySetting } from "@apiward/engine";
import type { Family } from "../types.ts";
import { HOW_TO_FIX } from "./advice.ts";

// Anchors are checked against the published spec HTML (spec.openapis.org) by
// test/conformance-anchors.test.ts, using the id lists in vendor/oai-tests/anchors/.
export const SPEC_BASE: Record<Family, string> = {
  "3.0": "https://spec.openapis.org/oas/v3.0.4",
  "3.1": "https://spec.openapis.org/oas/v3.1.1",
  "3.2": "https://spec.openapis.org/oas/v3.2.1",
};

export interface MetaOptions {
  /** Defaults to "error". Use "warn" where the spec says SHOULD or "SHALL be ignored". */
  readonly severity?: SeveritySetting;
  /** Defaults to true for errors and false otherwise (FR-SC-5: only MUSTs are locked). */
  readonly locked?: boolean;
}

/** Metadata for a spec-compliance rule (FR-SC-4, FR-SC-5). */
export function complianceMeta(family: Family, name: string, anchor: string, why: string, options: MetaOptions = {}): RuleMeta {
  const severity = options.severity ?? "error";
  return {
    id: `oas${family}/${name}`,
    category: "compliance",
    severity,
    locked: options.locked ?? severity === "error",
    formats: ["openapi"],
    why,
    howToFix: HOW_TO_FIX[name] as string,
    docs: `${SPEC_BASE[family]}#${anchor}`,
  };
}
