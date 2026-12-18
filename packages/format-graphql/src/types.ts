import type { SemanticTypeTree } from "@apiward/engine";

/**
 * Semantic type tree for the SDL node tree (see syntax/parser.ts). The `kind`
 * of each definition picks its type (ObjectType, EnumType, …) through the
 * TypeDef discriminator. Structural shared concepts (Type, Field, Argument,
 * EnumValue, Description) are declared here; `Operation` (a root type's field)
 * and `Deprecation` (@deprecated) depend on names and come from concepts.ts.
 * Fields, input fields and enum values keep distinct keys in the tree, so JSON
 * pointers (and fingerprints, baselines) say what they point at.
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
    // Discriminated by `kind` (ADR 0009 item 2); "Type" is the fallback for unknown kinds.
    Type: {
      properties: shapeOfType,
      concepts: ["Type"],
      select: {
        key: "kind",
        types: {
          OBJECT: "ObjectType",
          INTERFACE: "InterfaceType",
          UNION: "UnionType",
          ENUM: "EnumType",
          INPUT_OBJECT: "InputObjectType",
          SCALAR: "ScalarType",
        },
      },
    },
    ObjectType: { properties: { description: "Description", directives: "DirectiveList", interfaces: "NamedTypeList", fields: "FieldMap" }, concepts: ["Type"] },
    InterfaceType: { properties: { description: "Description", directives: "DirectiveList", interfaces: "NamedTypeList", fields: "FieldMap" }, concepts: ["Type"] },
    UnionType: { properties: { description: "Description", directives: "DirectiveList", members: "NamedTypeList" }, concepts: ["Type"] },
    EnumType: { properties: { description: "Description", directives: "DirectiveList", values: "EnumValueMap" }, concepts: ["Type"] },
    InputObjectType: { properties: { description: "Description", directives: "DirectiveList", inputFields: "InputFieldMap" }, concepts: ["Type"] },
    ScalarType: { properties: { description: "Description", directives: "DirectiveList" }, concepts: ["Type"] },
    TypeExtensionList: { items: "TypeExtension" },
    TypeExtension: { properties: shapeOfType },
    NamedTypeList: { items: "NamedType" },
    NamedType: {},
    FieldMap: { additionalProperties: "Field" },
    Field: { properties: { description: "Description", args: "ArgumentMap", type: "TypeReference", directives: "DirectiveList" }, concepts: ["Field"] },
    ArgumentMap: { additionalProperties: "Argument" },
    Argument: { properties: { description: "Description", type: "TypeReference", default: "Value", directives: "DirectiveList" }, concepts: ["Argument"] },
    InputFieldMap: { additionalProperties: "InputField" },
    InputField: { properties: { description: "Description", type: "TypeReference", default: "Value", directives: "DirectiveList" }, concepts: ["Field"] },
    EnumValueMap: { additionalProperties: "EnumValue" },
    EnumValue: { properties: { description: "Description", directives: "DirectiveList" }, concepts: ["EnumValue"] },
    DirectiveList: { items: "Directive" },
    Directive: { properties: { args: "DirectiveArgumentMap" } },
    DirectiveArgumentMap: { additionalProperties: "Value" },
    DirectiveDefinitionMap: { additionalProperties: "DirectiveDefinition" },
    DirectiveDefinition: { properties: { description: "Description", args: "ArgumentMap" } },
    TypeReference: {},
    Value: {},
    Description: { concepts: ["Description"] },
  },
};
