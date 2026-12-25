import type { Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import {
  deprecatedOperationExplained,
  errorResponses,
  operationDescription,
  operationId,
  operationTags,
  securityDefined,
  successResponse,
  tagsDefined,
  tagUnused,
} from "./operations.ts";
import {
  infoContact,
  infoDescription,
  infoLicense,
  mediaTypeSchema,
  noApiKeyInQuery,
  parameterDescription,
  pathDuplicate,
  pathTrailingSlash,
  propertyDescription,
  requestBodyContent,
  schemaExample,
  serverHttps,
  serversDefined,
  unusedComponents,
} from "./structure.ts";
import { patternPortable } from "./patterns.ts";
import { requiredPropertyDescribed, returnedPropertyDescribed } from "./required.ts";
import { enumValuesValid, schemaSatisfiable } from "./satisfiable.ts";
import { likelyTypo } from "./typos.ts";

const RULES: readonly Rule[] = [
  // What the API does
  operationDescription,
  operationId,
  operationTags,
  tagsDefined,
  tagUnused,
  infoDescription,
  infoContact,
  infoLicense,
  parameterDescription,
  propertyDescription,
  schemaExample,
  // How it behaves
  successResponse,
  errorResponses,
  requestBodyContent,
  mediaTypeSchema,
  unusedComponents,
  pathTrailingSlash,
  pathDuplicate,
  serversDefined,
  // Security and lifecycle
  securityDefined,
  serverHttps,
  noApiKeyInQuery,
  deprecatedOperationExplained,
];

/** About `requestBody` and `content`, which Swagger 2.0 doesn't have. */
const ONLY_3: ReadonlySet<Rule> = new Set([requestBodyContent, mediaTypeSchema]);

/** Those that look at other places in each version. */
const own = (family: Family): readonly Rule[] => [patternPortable(family), likelyTypo(family), requiredPropertyDescribed(family), returnedPropertyDescribed(family), schemaSatisfiable(family), enumValuesValid(family)];
const OWN: Record<Family, readonly Rule[]> = { "2.0": own("2.0"), "3.0": own("3.0"), "3.1": own("3.1"), "3.2": own("3.2") };

/** The `apiward:recommended` rules for OpenAPI (FR-CP-1). */
export function recommendedRules(family: Family): readonly Rule[] {
  return [...(family === "2.0" ? RULES.filter((r) => !ONLY_3.has(r)) : RULES), ...OWN[family]];
}
