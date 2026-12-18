import type { ApiGraph, ConceptNode, Target } from "@apiward/engine";
import { schemaModel, type DirectiveUse, type Loc } from "./model.ts";

/**
 * Shared concepts that depend on names, not tree shape (ADR 0009 item 3):
 * - Operation: a field of the query, mutation or subscription root type;
 * - Deprecation: an `@deprecated` directive (on a field, argument, input field or enum value).
 */
export function* graphqlConcepts(graph: ApiGraph): Iterable<ConceptNode> {
  const model = schemaModel(graph);
  for (const root of model.operations.values()) {
    const type = model.types.get(root.name);
    if (type === undefined || type.builtin) continue;
    for (const field of type.fields.values()) yield at("Operation", field.loc, "Field");
  }
  const deprecations = (uses: readonly DirectiveUse[]) => uses.filter((d) => d.name === "deprecated");
  for (const type of model.types.values()) {
    if (type.builtin) continue;
    for (const field of type.fields.values()) {
      for (const d of deprecations(field.directives)) yield at("Deprecation", d.loc, "Directive");
      for (const arg of field.args.values()) for (const d of deprecations(arg.directives)) yield at("Deprecation", d.loc, "Directive");
    }
    for (const input of type.inputFields.values()) for (const d of deprecations(input.directives)) yield at("Deprecation", d.loc, "Directive");
    for (const value of type.values.values()) for (const d of deprecations(value.directives)) yield at("Deprecation", d.loc, "Directive");
  }
}

function at(concept: ConceptNode["concept"], loc: Loc, type: string): ConceptNode {
  return { concept, doc: loc.doc, pointer: loc.pointer, node: loc.node, type };
}

/** A named type's definition (where it is first defined), for RuleContext.resolveName. */
export function graphqlResolveName(graph: ApiGraph, name: string): Target | undefined {
  const loc = schemaModel(graph).types.get(name)?.loc;
  return loc === undefined ? undefined : { doc: loc.doc, node: loc.node, pointer: loc.pointer };
}
