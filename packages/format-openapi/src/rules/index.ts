import type { Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import { operationIdUnique } from "./operation-id-unique.ts";
import { pathParamsDeclared } from "./path-params-declared.ts";
import { refResolvable, remoteRefUnchecked } from "./ref-resolvable.ts";
import { requiredFields } from "./required-fields.ts";
import { responseCodesValid } from "./response-codes-valid.ts";
import { schemaValid } from "./schema-valid.ts";
import { examplesValid } from "./examples-valid.ts";
import { defaultValid } from "./default-valid.ts";
import { patternValid } from "./patterns.ts";
import { yamlAmbiguousScalar } from "./yaml-ambiguous-scalar.ts";
import { securitySchemesDefined } from "./security-schemes-defined.ts";
import { exampleXorExamples, ignoredHeaders, parameterStyleValid, parametersUnique, pathTemplatesUnique, schemaOrContent } from "./parameters.ts";
import { linkTargetValid, runtimeExpressionsValid } from "./links.ts";
import { discriminatorDefaultMapping, querystringParameterValid, tagParentValid } from "./v32.ts";
import { bodyParameterUnique, fileParameterConsumes } from "./swagger2.ts";
import { schemaDialectSupported } from "./schema-dialect.ts";
import {
  componentNamesValid,
  discriminatorPlacement,
  discriminatorPropertyRequired,
  discriminatorValid,
  encodingIgnored,
  encodingValid,
  serverVariablesValid,
} from "./structure.ts";

const cache = new Map<Family, readonly Rule[]>();

/** Built-in rules for a version family: locked compliance rules, plus examples and YAML ambiguity warnings. */
export function complianceRules(family: Family): readonly Rule[] {
  let rules = cache.get(family);
  if (rules === undefined) {
    rules = family === "2.0" ? [
      requiredFields(family),
      pathParamsDeclared(family),
      operationIdUnique(family),
      refResolvable(family),
      securitySchemesDefined(family),
      responseCodesValid(family),
      schemaValid(family),
      examplesValid(family),
      defaultValid(family),
      patternValid(family),
      yamlAmbiguousScalar,
      remoteRefUnchecked,
      parametersUnique(family),
      pathTemplatesUnique(family),
      discriminatorPropertyRequired(family),
      bodyParameterUnique,
      fileParameterConsumes,
    ] : [
      requiredFields(family),
      pathParamsDeclared(family),
      operationIdUnique(family),
      refResolvable(family),
      securitySchemesDefined(family),
      responseCodesValid(family),
      schemaValid(family),
      examplesValid(family),
      defaultValid(family),
      patternValid(family),
      yamlAmbiguousScalar,
      remoteRefUnchecked,
      parametersUnique(family),
      schemaOrContent(family),
      parameterStyleValid(family),
      exampleXorExamples(family),
      ignoredHeaders(family),
      pathTemplatesUnique(family),
      serverVariablesValid(family),
      componentNamesValid(family),
      discriminatorValid(family),
      discriminatorPlacement(family),
      discriminatorPropertyRequired(family),
      encodingValid(family),
      encodingIgnored(family),
      linkTargetValid(family),
      runtimeExpressionsValid(family),
      ...(family === "3.0" ? [] : [schemaDialectSupported(family)]),
      ...(family === "3.2" ? [querystringParameterValid, tagParentValid, discriminatorDefaultMapping] : []),
    ];
    cache.set(family, rules);
  }
  return rules;
}
