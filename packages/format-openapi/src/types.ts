import type { SemanticTypeTree, TypeDef } from "@apiward/engine";

export type Family = "3.0" | "3.1";

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/** Keys of maps that hold Responses, Callbacks etc. skip `x-` extensions. */
const NOT_EXTENSION = /^(?!x-)/;

function build(family: Family): SemanticTypeTree {
  const is31 = family === "3.1";
  const operations: Record<string, string> = {};
  for (const m of HTTP_METHODS) operations[m] = "Operation";

  const types: Record<string, TypeDef> = {
    Root: {
      properties: {
        info: "Info",
        servers: "ServerList",
        paths: "Paths",
        components: "Components",
        security: "SecurityRequirementList",
        tags: "TagList",
        externalDocs: "ExternalDocs",
        ...(is31 && { webhooks: "Webhooks" }),
      },
    },
    Info: { properties: { contact: "Contact", license: "License" } },
    Contact: {},
    License: {},
    ExternalDocs: {},

    ServerList: { items: "Server" },
    Server: { properties: { variables: "ServerVariableMap" } },
    ServerVariableMap: { additionalProperties: "ServerVariable" },
    ServerVariable: {},

    Paths: { additionalProperties: "PathItem", keyPattern: /^\// },
    Webhooks: { additionalProperties: "PathItem", keyPattern: NOT_EXTENSION },
    PathItem: { properties: { ...operations, parameters: "ParameterList", servers: "ServerList" } },
    PathItemMap: { additionalProperties: "PathItem" },

    Operation: {
      properties: {
        externalDocs: "ExternalDocs",
        parameters: "ParameterList",
        requestBody: "RequestBody",
        responses: "Responses",
        callbacks: "CallbackMap",
        security: "SecurityRequirementList",
        servers: "ServerList",
      },
    },

    ParameterList: { items: "Parameter" },
    ParameterMap: { additionalProperties: "Parameter" },
    Parameter: { properties: { schema: "Schema", content: "MediaTypeMap", examples: "ExampleMap" } },

    RequestBody: { properties: { content: "MediaTypeMap" } },
    RequestBodyMap: { additionalProperties: "RequestBody" },

    MediaTypeMap: { additionalProperties: "MediaType" },
    MediaType: { properties: { schema: "Schema", examples: "ExampleMap", encoding: "EncodingMap" } },
    EncodingMap: { additionalProperties: "Encoding" },
    Encoding: { properties: { headers: "HeaderMap" } },

    Responses: { additionalProperties: "Response", keyPattern: NOT_EXTENSION },
    Response: { properties: { headers: "HeaderMap", content: "MediaTypeMap", links: "LinkMap" } },
    ResponseMap: { additionalProperties: "Response" },

    HeaderMap: { additionalProperties: "Header" },
    Header: { properties: { schema: "Schema", content: "MediaTypeMap", examples: "ExampleMap" } },

    ExampleMap: { additionalProperties: "Example" },
    Example: {},
    LinkMap: { additionalProperties: "Link" },
    Link: { properties: { server: "Server" } },

    CallbackMap: { additionalProperties: "Callback" },
    Callback: { additionalProperties: "PathItem", keyPattern: NOT_EXTENSION },

    SecurityRequirementList: { items: "SecurityRequirement" },
    SecurityRequirement: {},
    SecuritySchemeMap: { additionalProperties: "SecurityScheme" },
    SecurityScheme: { properties: { flows: "OAuthFlows" } },
    OAuthFlows: {},

    TagList: { items: "Tag" },
    Tag: { properties: { externalDocs: "ExternalDocs" } },

    Components: {
      properties: {
        schemas: "SchemaMap",
        responses: "ResponseMap",
        parameters: "ParameterMap",
        examples: "ExampleMap",
        requestBodies: "RequestBodyMap",
        headers: "HeaderMap",
        securitySchemes: "SecuritySchemeMap",
        links: "LinkMap",
        callbacks: "CallbackMap",
        ...(is31 && { pathItems: "PathItemMap" }),
      },
    },

    SchemaMap: { additionalProperties: "Schema" },
    SchemaList: { items: "Schema" },
    Schema: {
      properties: {
        properties: "SchemaMap",
        items: "Schema",
        allOf: "SchemaList",
        oneOf: "SchemaList",
        anyOf: "SchemaList",
        not: "Schema",
        additionalProperties: "Schema",
        externalDocs: "ExternalDocs",
        ...(is31 && {
          prefixItems: "SchemaList",
          patternProperties: "SchemaMap",
          $defs: "SchemaMap",
          dependentSchemas: "SchemaMap",
          contains: "Schema",
          propertyNames: "Schema",
          if: "Schema",
          then: "Schema",
          else: "Schema",
          unevaluatedItems: "Schema",
          unevaluatedProperties: "Schema",
        }),
      },
    },
  };
  return { root: "Root", types };
}

const trees: Record<Family, SemanticTypeTree> = { "3.0": build("3.0"), "3.1": build("3.1") };

export function familyOf(version: string): Family | undefined {
  if (/^3\.0\.\d+$/.test(version)) return "3.0";
  if (/^3\.1\.\d+$/.test(version)) return "3.1";
  return undefined;
}

export function typesFor(family: Family): SemanticTypeTree {
  return trees[family];
}
