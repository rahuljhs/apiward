/** How to fix what a rule finds, by the rule's name. See the OpenAPI pack's advice.ts. */
export const HOW_TO_FIX: Readonly<Record<string, string>> = {
  "unique-names": "Rename or remove one of them. To add fields to a type from another file, use `extend type`.",
  "extension-targets": "Correct the name after `extend`, use the same kind as the definition, such as `extend type` for a `type`, or define the type.",
  "reserved-names": "Remove the two underscores at the start of the name.",
  "known-types": "Correct the name if it is misspelled. Otherwise define the type, or load the file that defines it.",
  "type-positions": "Use an `input` type for arguments and input fields, and an object, interface or union for fields. If both need the same shape, define it twice.",
  "root-operation-types": "Define `type Query` with at least one field, or name another object type in `schema { query: … }`. Use a different type for each operation.",
  "type-has-members": "Add at least one member, or remove the type if nothing uses it.",
  "union-members": "List only object types. Replace an interface or another union with the object types it stands for.",
  "interface-implementation": "Add the missing field or argument with the type that the interface gives it. Or remove the interface from `implements`.",
  "directives-valid": "Correct the directive's name, place or arguments. If it is your own, define it with `directive @name on …`.",
  "default-values-valid": "Change the default to a value of the argument's type, or correct the type.",
  "deprecated-required": "Make it optional first, by removing the `!` or adding a default value. Then mark it deprecated.",
  "input-objects-valid": "Remove a `!` or a default value somewhere in the circle. Fields of a `@oneOf` input can have neither.",
};
