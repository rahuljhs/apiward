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

/** The `apiward:recommended` rules for OpenAPI (FR-CP-1). Same rules for every 3.x version. */
export function recommendedRules(_family: Family): readonly Rule[] {
  return RULES;
}
