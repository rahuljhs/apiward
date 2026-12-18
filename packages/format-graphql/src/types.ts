import type { SemanticTypeTree } from "@apiward/engine";

/**
 * Semantic type tree for the SDL node tree (see syntax/parser.ts). Type names
 * follow the shared concepts where they map structurally (Type, Field,
 * Argument, EnumValue, Description). `Operation` (a root-type field) and
 * `Deprecation` (@deprecated) depend on names, not structure, so the tree
 * can't express them: see ADR 0009.
 */
const shapeOfType = {
  description: "Description",
  directives: "DirectiveList",
  interfaces: "NamedTypeList",
  members: "NamedTypeList",
  fields: "FieldMap",
  inputFields: "InputFieldMap",
  values: "EnumValueMap",
};

export const graphqlTypes: SemanticTypeTree = {
  root: "Document",
  types: {
    Document: {
      properties: {
        schema: "SchemaList",
        schemaExtensions: "SchemaExtensionList",
        types: "TypeMap",
        typeExtensions: "TypeExtensionList",
        directiveDefinitions: "DirectiveDefinitionMap",
      },
    },
    SchemaList: { items: "Schema" },
    SchemaExtensionList: { items: "SchemaExtension" },
    Schema: { properties: { description: "Description", directives: "DirectiveList", operationTypes: "OperationTypeMap" } },
    SchemaExtension: { properties: { directives: "DirectiveList", operationTypes: "OperationTypeMap" } },
    OperationTypeMap: { additionalProperties: "NamedType" },
    TypeMap: { additionalProperties: "Type" },
    TypeExtensionList: { items: "TypeExtension" },
    Type: { properties: shapeOfType },
    TypeExtension: { properties: shapeOfType },
    NamedTypeList: { items: "NamedType" },
    NamedType: {},
    FieldMap: { additionalProperties: "Field" },
    Field: { properties: { description: "Description", args: "ArgumentMap", type: "TypeReference", directives: "DirectiveList" } },
    ArgumentMap: { additionalProperties: "Argument" },
    Argument: { properties: { description: "Description", type: "TypeReference", default: "Value", directives: "DirectiveList" } },
    InputFieldMap: { additionalProperties: "InputField" },
    InputField: { properties: { description: "Description", type: "TypeReference", default: "Value", directives: "DirectiveList" } },
    EnumValueMap: { additionalProperties: "EnumValue" },
    EnumValue: { properties: { description: "Description", directives: "DirectiveList" } },
    DirectiveList: { items: "Directive" },
    Directive: { properties: { args: "DirectiveArgumentMap" } },
    DirectiveArgumentMap: { additionalProperties: "Value" },
    DirectiveDefinitionMap: { additionalProperties: "DirectiveDefinition" },
    DirectiveDefinition: { properties: { description: "Description", args: "ArgumentMap" } },
    TypeReference: {},
    Value: {},
    Description: {},
  },
};
