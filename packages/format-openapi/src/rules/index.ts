import type { Rule } from "@apiward/engine";
import type { Family } from "../types.ts";
import { operationIdUnique } from "./operation-id-unique.ts";
import { pathParamsDeclared } from "./path-params-declared.ts";
import { refResolvable } from "./ref-resolvable.ts";
import { requiredFields } from "./required-fields.ts";
import { responseCodesValid } from "./response-codes-valid.ts";
import { schemaValid } from "./schema-valid.ts";
import { examplesValid } from "./examples-valid.ts";
import { yamlAmbiguousScalar } from "./yaml-ambiguous-scalar.ts";
import { securitySchemesDefined } from "./security-schemes-defined.ts";

const cache = new Map<Family, readonly Rule[]>();

/** Built-in rules for a version family: locked compliance rules, plus examples and YAML ambiguity warnings. */
export function complianceRules(family: Family): readonly Rule[] {
  let rules = cache.get(family);
  if (rules === undefined) {
    rules = [
      requiredFields(family),
      pathParamsDeclared(family),
      operationIdUnique(family),
      refResolvable(family),
      securitySchemesDefined(family),
      responseCodesValid(family),
      schemaValid(family),
      examplesValid(family),
      yamlAmbiguousScalar,
    ];
    cache.set(family, rules);
  }
  return rules;
}
