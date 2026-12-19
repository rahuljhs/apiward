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

const TYPOS: Record<Family, Rule> = { "3.0": likelyTypo("3.0"), "3.1": likelyTypo("3.1"), "3.2": likelyTypo("3.2") };

/** The `apiward:recommended` rules for OpenAPI (FR-CP-1). */
export function recommendedRules(family: Family): readonly Rule[] {
  return [...RULES, TYPOS[family]];
}
