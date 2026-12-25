/**
 * How to fix what a rule finds, by the rule's name without its prefix. One or two sentences
 * that say what to do, for someone who has just read what is wrong and why it matters.
 * A test makes sure that every rule has one.
 */
export const HOW_TO_FIX: Readonly<Record<string, string>> = {
  // Compliance
  "required-fields": "Add the missing field. Every document needs `openapi`, and `info` with a `title` and a `version`.",
  "path-params-declared": "Declare each {variable} of the path under `parameters` with the same name, `in: path` and `required: true`. Remove path parameters that the path doesn't use, or correct the name.",
  "operation-id-unique": "Rename one of them, so that each says what its own operation does, such as `listPets` and `getPet`. Keep the one that clients already use.",
  "ref-resolvable": "Correct the reference if it is misspelled. Otherwise add what it points to, for example under `components/schemas`, or add the missing file.",
  "security-schemes-defined": "Correct the name, or declare the scheme under `components/securitySchemes`.",
  "response-codes-valid": "Use a status code in quotes such as \"200\", a range such as \"4XX\", or `default`.",
  "schema-valid": "Correct or remove the field, or move it to where the specification allows it. The link shows which fields this object has. Your own fields start with `x-`.",
  "examples-valid": "Change the example so that it matches the schema. If the example is what the API really sends, correct the schema.",
  "default-valid": "Change the default to a value that the schema allows, with quotes if it is text such as \"true\" or \"10\". If the server really uses this value, correct the schema.",
  "pattern-valid": "Correct the regular expression. It has to work in JavaScript (ECMA-262), so leave out what only other languages have, such as `(?i)` at the start.",
  "parameters-unique": "Remove one of the two, or rename it if they mean different things.",
  "parameter-schema-or-content": "Keep either `schema`, or `content` with exactly one media type. `schema` is right for simple values.",
  "parameter-style-valid": "Remove `style` to get the default, or use one that this location supports: path has simple, label and matrix; query has form, spaceDelimited, pipeDelimited and deepObject; header has simple; cookie has form.",
  "example-xor-examples": "Keep one. Move the single `example` into `examples` if you want both.",
  "ignored-headers": "Remove it. Describe Accept and Content-Type with the media types under `content`, and Authorization with a security scheme.",
  "path-templates-unique": "Merge them into one path. If they are different resources, make a fixed part of the path different, such as /users/by-name/{name}.",
  "server-variables-valid": "Declare every {variable} of the URL under `variables` with a `default`. If it has an `enum`, the default must be one of its values.",
  "component-names-valid": "Rename it using only letters, digits, '.', '-' and '_', and update the references to it.",
  "discriminator-mapping-valid": "Correct the schema that the mapping points to, or remove the entry if the schema is gone.",
  "discriminator-placement": "Put it next to the `oneOf` or `anyOf` that it chooses from, or on the parent schema that the others extend with `allOf`. Otherwise remove it.",
  "discriminator-property-required": "Add the property to `required`, in this schema or in every schema that it chooses from.",
  "encoding-keys-defined": "Correct the name to match a property of the schema, or remove the entry.",
  "encoding-ignored": "Remove `encoding`, or use a media type that it works for: multipart or application/x-www-form-urlencoded.",
  "link-target-valid": "Give the link one `operationId` that exists, or one `operationRef`, but not both.",
  "runtime-expressions-valid": "Correct the expression. For example: `$response.body#/id`, `$request.path.id` or `$request.header.X-Request-Id`.",
  "schema-dialect-supported": "Remove `$schema` or `jsonSchemaDialect` if you don't need the other dialect. If you do, check these schemas with a tool made for it.",
  "querystring-parameter-valid": "Describe the query string in one way: either one `querystring` parameter, or a `query` parameter for each value.",
  "tag-parent-valid": "Correct the `parent` to a tag that is in the list, or add that tag. Break a circle by removing one `parent`.",
  "discriminator-default-mapping": "Add `defaultMapping` with the schema to use when the property is missing, or make the property required.",

  // Swagger 2.0 only
  "body-parameter-unique": "Keep one `in: body` parameter, and put everything that is sent into its `schema`. For a form, use only `in: formData` parameters.",
  "file-parameter-consumes": "Add `consumes: [multipart/form-data]` to the operation.",

  // apiward:recommended
  "likely-typo": "Correct the word. If it is a name of your own, add it as a field that starts with `x-`, or accept this with a waiver.",
  "required-property-described": "Describe the property under `properties`. If it was renamed or removed, correct or remove the name in `required`.",
  "returned-property-described": "Describe the property under `properties`. If it was renamed or removed, correct or remove the name in `required`.",
  "schema-satisfiable": "Correct the limit that is wrong. If they are swapped, exchange them. For an `enum`, correct the `type`, or put the values in quotes if they are text.",
  "enum-values-valid": "Correct the value, or remove it. Put it in quotes if it is text. If `null` is meant, allow it with `nullable: true`, or with `null` in the `type` from OpenAPI 3.1 on.",
  "yaml-ambiguous-scalar": "Put quotes around the value if it is text. If it is meant as a number or a boolean, write it the way both YAML versions read it, such as `true` or `10`.",
  "remote-ref-unchecked": "Copy the file into this project and refer to the copy, so that it is checked too and can't change unnoticed.",
  "operation-description": "Add a `summary` that says in a few words what it does, such as \"List the pets of a store\". Add a `description` for limits and side effects.",
  "operation-id": "Add an `operationId` that is unique in the API, such as `listPets`. It becomes the method's name in generated clients.",
  "operation-tags": "Add `tags` with the group it belongs to in the docs, such as `tags: [pets]`.",
  "tags-defined": "Correct the tag if it is misspelled. Otherwise add it to the top-level `tags` with a `description`.",
  "tag-unused": "Remove it from the top-level `tags`, or add it to the operations that belong to it.",
  "info-description": "Add a `description` to `info`: what the API is for, who can use it and how to get access.",
  "info-contact": "Add a `contact` to `info`, with the `name` of the owning team and an `email` or `url` that stays valid.",
  "info-license": "Add a `license` to `info` with its `name`, such as Apache-2.0. For an internal API, turn this rule off.",
  "parameter-description": "Add a `description` that says what it changes, which values it accepts and what happens without it.",
  "property-description": "Add a `description` with the meaning, and the unit or format where there is one, such as \"Price in cents\".",
  "pattern-portable": "Write it without. What must not match can go into `not: { pattern: … }`, and several conditions into a list of patterns under `allOf`. Or describe the condition in the `description`, and let the server check it.",
  "schema-example": "Add an `example` with realistic values, or `examples` in OpenAPI 3.1 and later.",
  "success-response": "Add the response that the operation gives when it works, such as \"200\", or \"204\" when it has no body.",
  "error-responses": "Add the errors that clients can cause, such as \"400\" for input that isn't valid, \"401\" without access and \"404\" for something that doesn't exist. Share one response in `components/responses`.",
  "request-body-content": "Add the media type that it accepts with its schema, such as `application/json`. Remove `requestBody` if the operation takes none.",
  "media-type-schema": "Add a `schema` that describes the body, or a `$ref` to one in `components/schemas`.",
  "unused-components": "Remove it, or refer to it with `$ref` where it was meant to be used.",
  "path-trailing-slash": "Remove the slash at the end. If clients already use it, let the server accept both.",
  "path-duplicate": "Keep one path, and move the operations of the other into it.",
  "servers-defined": "Add `servers` with the `url` of the production API, such as https://api.example.com/v1. In Swagger 2.0, add `host`, `basePath` and `schemes` instead.",
  "security-defined": "Add a top-level `security` with a scheme from `components/securitySchemes`. Write `security: []` on operations that are meant to be public.",
  "server-https": "Use the https address. If the server doesn't support https yet, set that up before publishing this.",
  "no-apikey-in-query": "Change it to `in: header`, such as X-API-Key. Accept both until clients have moved.",
  "deprecated-operation-explained": "Say in the `description` what to use instead and until when this works, or add `x-sunset` with the date.",
};

/** What is different for Swagger 2.0, where the same things have other names and places. */
export const SWAGGER_2: Readonly<Record<string, { readonly why?: string; readonly howToFix?: string }>> = {
  "required-fields": { howToFix: "Add the missing field. Every document needs `swagger: \"2.0\"` in quotes, `paths`, and `info` with a `title` and a `version`." },
  "ref-resolvable": { howToFix: "Correct the reference if it is misspelled. Otherwise add what it points to, for example under `definitions`, or add the missing file." },
  "security-schemes-defined": {
    why: "A security requirement must name a scheme declared in securityDefinitions; otherwise clients can't know how to authenticate.",
    howToFix: "Correct the name, or declare the scheme under `securityDefinitions`.",
  },
  "response-codes-valid": {
    why: "Response keys must be HTTP status codes (100–599) or default; anything else is ignored by tools, so those responses silently disappear.",
    howToFix: "Use a status code in quotes such as \"200\", or `default`. Swagger 2.0 has no ranges such as \"4XX\": list the codes, or use `default`.",
  },
  "schema-valid": { howToFix: "Correct or remove the field, or move it to where the specification allows it. The link shows which fields this object has. `oneOf`, `anyOf` and `nullable` came with OpenAPI 3. Your own fields start with `x-`." },
  "discriminator-property-required": { howToFix: "Add the property to `properties` and to `required` in the schema that has the `discriminator`." },
};
