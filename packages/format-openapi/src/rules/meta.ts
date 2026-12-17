import type { RuleMeta } from "@apiward/engine";
import type { Family } from "../types.ts";

// TODO(citations): verify every anchor below against the published spec HTML
// (spec.openapis.org) before v1.0; the conformance corpus should link the same ones.
const SPEC_BASE: Record<Family, string> = {
  "3.0": "https://spec.openapis.org/oas/v3.0.4",
  "3.1": "https://spec.openapis.org/oas/v3.1.1",
};

/** Metadata for a locked spec-compliance rule (FR-SC-4, FR-SC-5). */
export function complianceMeta(family: Family, name: string, anchor: string, why: string): RuleMeta {
  return {
    id: `oas${family}/${name}`,
    category: "compliance",
    severity: "error",
    locked: true,
    formats: ["openapi"],
    why,
    docs: `${SPEC_BASE[family]}#${anchor}`,
  };
}
