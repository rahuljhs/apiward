/**
 * Spectral's own OpenAPI rules (`spectral:oas`) and what does the same job here.
 * Checked against @stoplight/spectral-rulesets as of Spectral CLI 6.17.
 */
export type Severity = "error" | "warn" | "info" | "hint" | "off";

export interface BuiltIn {
  /** Off unless the ruleset asks for all rules or turns it on. */
  readonly optional?: true;
  readonly severity?: Severity;
  /** An `apiward:recommended` rule that checks this. */
  readonly recommended?: string;
  /** Part of Apiward's specification checks, which always run. */
  readonly compliance?: string;
  /** Written into the pack: Apiward has no rule of its own for it. */
  readonly definition?: Readonly<Record<string, unknown>>;
  readonly missing?: string;
}

const METHODS = "['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query']";
const OPERATION = `$.paths[*]${METHODS}`;
const MARKDOWN = "$..['description', 'title']";

export const BUILT_IN: Readonly<Record<string, BuiltIn>> = {
  "operation-success-response": { recommended: "success-response" },
  "operation-operationId-unique": { severity: "error", compliance: "operation-id-unique" },
  "operation-parameters": { compliance: "parameters-unique" },
  "operation-tag-defined": { recommended: "tags-defined" },
  "path-params": { severity: "error", compliance: "path-params-declared" },
  "contact-properties": {
    optional: true,
    definition: {
      message: "The contact needs a name, a URL and an email address ({{property}} is missing)",
      given: "$.info.contact",
      then: ["name", "url", "email"].map((field) => ({ field, function: "truthy" })),
    },
  },
  "duplicated-entry-in-enum": {
    definition: {
      message: "The enum lists a value more than once: {{error}}",
      given: "$..[?key(@) != 'properties' && type(@.enum) == 'array'].enum",
      then: { function: "schema", schema: { type: "array", uniqueItems: true } },
    },
  },
  "info-contact": { recommended: "info-contact" },
  "info-description": { recommended: "info-description" },
  "info-license": { optional: true, recommended: "info-license" },
  "license-url": { optional: true, definition: { message: "The license needs a URL", given: "$.info", then: { field: "license.url", function: "truthy" } } },
  "no-eval-in-markdown": { definition: { message: 'Descriptions must not contain "eval("', given: MARKDOWN, then: { function: "pattern", notMatch: "eval\\(" } } },
  "no-script-tags-in-markdown": { definition: { message: "Descriptions must not contain <script> tags", given: MARKDOWN, then: { function: "pattern", notMatch: "<script" } } },
  "openapi-tags-alphabetical": {
    optional: true,
    definition: { message: "The tags list must be in alphabetical order: {{error}}", given: "$.tags", then: { function: "alphabetical", keyedBy: "name" } },
  },
  "openapi-tags-uniqueness": { severity: "error", definition: { message: "Two tags have the same name: {{value}}", given: "$.tags[*].name", then: { function: "unique" } } },
  "openapi-tags": { optional: true, definition: { message: "The description needs a tags list with at least one tag", given: "$", then: [{ field: "tags", function: "truthy" }, { field: "tags", function: "length", min: 1 }] } },
  "operation-description": { definition: { message: "The operation needs a description", given: OPERATION, then: { field: "description", function: "truthy" } } },
  "operation-operationId": { recommended: "operation-id" },
  "operation-operationId-valid-in-url": {
    definition: { message: "operationId has characters that are not valid in a URL", given: OPERATION, then: { field: "operationId", function: "pattern", match: "^[A-Za-z0-9-._~:/?#\\[\\]@!\\$&'()*+,;=]*$" } },
  },
  "operation-singular-tag": { optional: true, definition: { message: "The operation has more than one tag", given: OPERATION, then: { field: "tags", function: "length", max: 1 } } },
  "operation-tags": { recommended: "operation-tags" },
  "path-declarations-must-exist": { definition: { message: "The path has an empty parameter: {}", given: "$.paths[*]~", then: { function: "pattern", notMatch: "{}" } } },
  "path-keys-no-trailing-slash": { recommended: "path-trailing-slash" },
  "path-not-include-query": { definition: { message: "The path must not contain a query string", given: "$.paths[*]~", then: { function: "pattern", notMatch: "\\?" } } },
  "tag-description": { optional: true, definition: { message: "The tag needs a description", given: "$.tags[*]", then: { field: "description", function: "truthy" } } },
  "no-$ref-siblings": { severity: "error", missing: "in OpenAPI 3.1 most siblings of $ref are allowed, and Apiward doesn't check them for 3.0" },
  "array-items": { severity: "error", definition: { message: "An array schema needs items", given: "$..[?@.type == 'array']", then: { field: "items", function: "truthy" } } },
  "typed-enum": { missing: "in Apiward this is part of apiward/enum-values-valid and apiward/schema-satisfiable, which apiward:recommended has" },
  "oas3-api-servers": { recommended: "servers-defined" },
  "oas3-examples-value-or-externalValue": {
    definition: {
      message: "An example needs either value or externalValue",
      given: ["$.components.examples[*]", "$.paths[*][*]..content[*].examples[*]", "$.paths[*][*]..parameters[*].examples[*]", "$.components.parameters[*].examples[*]", "$.paths[*][*]..headers[*].examples[*]", "$.components.headers[*].examples[*]"],
      then: [
        { function: "or", properties: ["externalValue", "value", "dataValue", "serializedValue"] }, // the last two: OpenAPI 3.2
        { function: "schema", schema: { not: { required: ["externalValue", "value"] } } },
      ],
    },
  },
  "oas3-operation-security-defined": { compliance: "security-schemes-defined" },
  "oas3-parameter-description": { optional: true, recommended: "parameter-description" },
  "oas3-server-not-example.com": { optional: true, definition: { message: "The server URL must not point to example.com", given: "$.servers[*].url", then: { function: "pattern", notMatch: "example\\.com" } } },
  "oas3-server-trailing-slash": { definition: { message: "The server URL must not end with a slash", given: "$.servers[*].url", then: { function: "pattern", notMatch: "./$" } } },
  "oas3-valid-media-example": { severity: "error", compliance: "examples-valid" },
  "oas3-valid-schema-example": { severity: "error", compliance: "examples-valid" },
  "oas3-schema": { severity: "error", compliance: "schema-valid" },
  "oas3-unused-component": { recommended: "unused-components" },
  "oas3-server-variables": { severity: "error", compliance: "server-variables-valid" },
  "oas3-callbacks-in-callbacks": { definition: { message: "A callback must not define callbacks itself", given: `${OPERATION}.callbacks[*][*][*].callbacks`, then: { function: "undefined" } } },
  "oas3_1-servers-in-webhook": { definition: { message: "Servers have no meaning in a webhook", given: ["$.webhooks.servers", "$.webhooks[*][*].servers"], then: { function: "undefined" } } },
  "oas3_1-callbacks-in-webhook": { definition: { message: "Callbacks have no meaning in a webhook", given: "$.webhooks[*][*].callbacks", then: { function: "undefined" } } },
  "oas3_2-no-deprecated-xml-attribute": { missing: "Apiward has no rule for the XML fields that OpenAPI 3.2 deprecates" },
};

/** Aliases a ruleset gets by extending `spectral:oas` (OpenAPI 3 variants). */
export const ALIASES: Readonly<Record<string, readonly string[]>> = {
  PathItem: ["$.paths[*]"],
  OperationObject: ["#PathItem[get,put,post,delete,options,head,patch,trace,query]", "#PathItem.additionalOperations[*]"],
  SecurityRequirementObject: ["$.security[*]", "#OperationObject.security[*]"],
  ResponseObject: ["#OperationObject.responses[*]", "$.components.responses[*]"],
  LinkObject: ["$.components.links[*]", "#ResponseObject.links[*]"],
  ArrayProperties: ['$..[?(@ && @.type=="array")]'],
};
