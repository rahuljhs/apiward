import { get, isObject, type Node, type SemanticTypeTree, type TypeDef } from "@apiward/engine";

/** Minor versions that are checked alike. "2.0" is Swagger 2.0. */
export type Family = "2.0" | "3.0" | "3.1" | "3.2";

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

/** An operation of a Path Item. `path` leads to it from the Path Item; `method` is as sent, e.g. "GET". */
export interface PathItemOperation {
  readonly method: string;
  readonly path: readonly string[];
  readonly node: Node;
}

/** Every operation of a Path Item: the fixed methods and, from OAS 3.2, `query` and `additionalOperations`. */
export function operationsOf(item: Node | undefined, family: Family = "3.2"): PathItemOperation[] {
  const out: PathItemOperation[] = [];
  for (const m of family === "3.2" ? [...HTTP_METHODS, "query"] : HTTP_METHODS) {
    const node = get(item, m);
    if (node !== undefined) out.push({ method: m.toUpperCase(), path: [m], node });
  }
  const more = family === "3.2" ? get(item, "additionalOperations") : undefined;
  if (isObject(more)) for (const e of more.entries) out.push({ method: e.key, path: ["additionalOperations", e.key], node: e.value });
  return out;
}

/** Whether a pointer's last segments name an operation: `…/get`, or `…/additionalOperations/COPY` in 3.2. */
export function isOperationKey(pointer: readonly (string | number)[], family: Family): boolean {
  const last = String(pointer[pointer.length - 1]);
  if ((HTTP_METHODS as readonly string[]).includes(last)) return true;
  return family === "3.2" && (last === "query" || pointer[pointer.length - 2] === "additionalOperations");
}

/** Keys of maps that hold Responses, Callbacks etc. skip `x-` extensions. */
const NOT_EXTENSION = /^(?!x-)/;

/** Concepts shared by every version: descriptions, deprecation flags and enum values. */
const SHARED: Readonly<Record<string, TypeDef>> = {
  EnumList: { items: "EnumEntry" },
  EnumEntry: { concepts: ["EnumValue"] },
  // Only `deprecated: true` is a Deprecation: the scalar's own value picks the type.
  DeprecatedFlag: { select: { types: { true: "Deprecation" } } },
  Deprecation: { concepts: ["Deprecation"] },
  Description: { concepts: ["Description"] },
};

/** Swagger 2.0. Types that mean the same as in OpenAPI 3 have the same name, so that rules work for both. */
function buildSwagger(): SemanticTypeTree {
  const operations = Object.fromEntries(HTTP_METHODS.filter((m) => m !== "trace").map((m) => [m, "Operation"]));
  const types: Record<string, TypeDef> = {
    Root: {
      properties: {
        info: "Info",
        paths: "Paths",
        definitions: "ComponentSchemaMap",
        parameters: "ParameterMap",
        responses: "ResponseMap",
        securityDefinitions: "SecuritySchemeMap",
        security: "SecurityRequirementList",
        tags: "TagList",
        externalDocs: "ExternalDocs",
      },
    },
    Info: { properties: { contact: "Contact", license: "License" } },
    Contact: {},
    License: {},
    ExternalDocs: {},
    Paths: { additionalProperties: "PathItem", keyPattern: /^\// },
    PathItem: { properties: { ...operations, parameters: "ParameterList" } },
    Operation: {
      concepts: ["Operation"],
      properties: { externalDocs: "ExternalDocs", parameters: "ParameterList", responses: "Responses", security: "SecurityRequirementList" },
    },
    ParameterList: { items: "Parameter" },
    ParameterMap: { additionalProperties: "Parameter" },
    Parameter: { properties: { schema: "Schema", items: "Items", enum: "EnumList" }, concepts: ["Argument"] },
    /** The limited schema of array items in a parameter or header. */
    Items: { properties: { items: "Items", enum: "EnumList" } },
    Responses: { additionalProperties: "Response", keyPattern: NOT_EXTENSION },
    ResponseMap: { additionalProperties: "Response" },
    Response: { properties: { schema: "Schema", headers: "HeaderMap" } },
    HeaderMap: { additionalProperties: "Header" },
    Header: { properties: { items: "Items", enum: "EnumList" } },
    SecurityRequirementList: { items: "SecurityRequirement" },
    SecurityRequirement: {},
    SecuritySchemeMap: { additionalProperties: "SecurityScheme" },
    SecurityScheme: {},
    TagList: { items: "Tag" },
    Tag: { properties: { externalDocs: "ExternalDocs" } },
    ComponentSchemaMap: { additionalProperties: "Schema", childConcepts: ["Type"] },
    PropertyMap: { additionalProperties: "Schema", childConcepts: ["Field"] },
    ...SHARED,
    SchemaList: { items: "Schema" },
    Schema: {
      properties: {
        properties: "PropertyMap",
        enum: "EnumList",
        items: "Schema",
        allOf: "SchemaList",
        additionalProperties: "Schema",
        externalDocs: "ExternalDocs",
      },
    },
  };
  for (const name of ["Info", "Operation", "Parameter", "Response", "Header", "SecurityScheme", "Tag", "ExternalDocs", "Schema"]) addProperty(types, name, "description", "Description");
  addProperty(types, "Operation", "deprecated", "DeprecatedFlag");
  return { root: "Root", types };
}

function build(family: Family): SemanticTypeTree {
  const is31 = family !== "3.0"; // and later
  const is32 = family === "3.2";
  const operations: Record<string, string> = {};
  for (const m of HTTP_METHODS) operations[m] = "Operation";
  if (is32) Object.assign(operations, { query: "Operation", additionalOperations: "OperationMap" });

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
    OperationMap: { additionalProperties: "Operation" },

    Operation: {
      concepts: ["Operation"],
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
    Parameter: { properties: { schema: "Schema", content: "MediaTypeMap", examples: "ExampleMap" }, concepts: ["Argument"] },

    RequestBody: { properties: { content: "MediaTypeMap" } },
    RequestBodyMap: { additionalProperties: "RequestBody" },

    MediaTypeMap: { additionalProperties: "MediaType" },
    MediaType: { properties: { schema: "Schema", examples: "ExampleMap", encoding: "EncodingMap", ...(is32 && { itemSchema: "Schema", prefixEncoding: "EncodingList", itemEncoding: "Encoding" }) } },
    EncodingMap: { additionalProperties: "Encoding" },
    EncodingList: { items: "Encoding" },
    Encoding: { properties: { headers: "HeaderMap", ...(is32 && { encoding: "EncodingMap", prefixEncoding: "EncodingList", itemEncoding: "Encoding" }) } },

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
        schemas: "ComponentSchemaMap",
        responses: "ResponseMap",
        parameters: "ParameterMap",
        examples: "ExampleMap",
        requestBodies: "RequestBodyMap",
        headers: "HeaderMap",
        securitySchemes: "SecuritySchemeMap",
        links: "LinkMap",
        callbacks: "CallbackMap",
        ...(is31 && { pathItems: "PathItemMap" }),
        ...(is32 && { mediaTypes: "MediaTypeMap" }),
      },
    },

    SchemaMap: { additionalProperties: "Schema" },
    // Named schemas are the format's types; schemas under `properties` are its fields.
    ComponentSchemaMap: { additionalProperties: "Schema", childConcepts: ["Type"] },
    PropertyMap: { additionalProperties: "Schema", childConcepts: ["Field"] },
    ...SHARED,
    SchemaList: { items: "Schema" },
    Schema: {
      properties: {
        properties: "PropertyMap",
        enum: "EnumList",
        items: "Schema",
        allOf: "SchemaList",
        oneOf: "SchemaList",
        anyOf: "SchemaList",
        not: "Schema",
        additionalProperties: "Schema",
        externalDocs: "ExternalDocs",
        ...(is31 && {
          prefixItems: "SchemaList",
          patternProperties: "PropertyMap",
          $defs: "ComponentSchemaMap",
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
  // Shared concepts on common fields (FR-FMT-4): descriptions and deprecation flags.
  const withDescription = ["Info", "Server", "ServerVariable", "PathItem", "Operation", "Parameter", "RequestBody", "MediaType", "Response", "Header", "Example", "Link", "SecurityScheme", "Tag", "ExternalDocs", "Schema"];
  const withDeprecated = ["Operation", "Parameter", "Header", "Schema", ...(is32 ? ["SecurityScheme"] : [])];
  for (const name of withDescription) addProperty(types, name, "description", "Description");
  for (const name of withDeprecated) addProperty(types, name, "deprecated", "DeprecatedFlag");
  return { root: "Root", types };
}

function addProperty(types: Record<string, TypeDef>, name: string, key: string, type: string): void {
  const def = types[name];
  if (def === undefined) throw new Error(`unknown type ${name}`);
  types[name] = { ...def, properties: { ...def.properties, [key]: type } };
}

const trees: Record<Family, SemanticTypeTree> = { "2.0": buildSwagger(), "3.0": build("3.0"), "3.1": build("3.1"), "3.2": build("3.2") };

export function familyOf(version: string): Family | undefined {
  if (version === "2.0") return "2.0";
  if (/^3\.0\.\d+$/.test(version)) return "3.0";
  if (/^3\.1\.\d+$/.test(version)) return "3.1";
  if (/^3\.2\.\d+$/.test(version)) return "3.2";
  return undefined;
}

export function typesFor(family: Family): SemanticTypeTree {
  return trees[family];
}
