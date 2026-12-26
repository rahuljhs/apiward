import { get, getEntry, isString, secretRules, type ApiGraph, type FormatPack, type Target } from "@apiward/engine";
import { agentRules } from "./agents.ts";
import { hasAnchors } from "./assemble.ts";
import { openapiChangeCatalog } from "./diff/catalog.ts";
import { kongRules } from "./kong/index.ts";
import { casesOpenApi } from "./mock/cases.ts";
import { trafficOpenApi } from "./mock/traffic.ts";
import { recommendedRules } from "./recommended/index.ts";
import { complianceRules } from "./rules/index.ts";
import { toolsOf } from "./tools.ts";
import { referencesOf } from "./references.ts";
import { familyOf, typesFor } from "./types.ts";
import { reading } from "./reading.ts";

/**
 * A component by name: "Pet" (a schema) or "<section>/<name>", e.g. "responses/NotFound",
 * "parameters/limit" (ADR 0009 item 4). Looks in the entry document's components.
 */
function resolveName(graph: ApiGraph, name: string): Target | undefined {
  const doc = graph.entry;
  if (doc === undefined) return undefined;
  const slash = name.indexOf("/");
  const section = slash === -1 ? "schemas" : name.slice(0, slash);
  const key = slash === -1 ? name : name.slice(slash + 1);
  if (get(doc.root, "swagger") !== undefined) {
    // Swagger 2.0 has them at the top; both versions' names work, so that rules can be written for both
    const top = { schemas: "definitions", securitySchemes: "securityDefinitions" }[section] ?? section;
    const found = getEntry(get(doc.root, top), key);
    return found === undefined ? undefined : { doc, node: found.value, pointer: [top, key] };
  }
  const entry = getEntry(get(get(doc.root, "components"), section), key);
  return entry === undefined ? undefined : { doc, node: entry.value, pointer: ["components", section, key] };
}

function family(version: string) {
  const f = familyOf(version);
  if (f === undefined) throw new Error(`Unsupported OpenAPI version ${version}`);
  return f;
}

export const openapiPack: FormatPack = {
  versionNamespaces: ["swagger2", "oas3.0", "oas3.1", "oas3.2"],
  ...reading,
  types: (version) => typesFor(family(version)),
  refOf(node) {
    if (node.kind !== "object") return undefined;
    const ref = get(node, "$ref");
    return isString(ref) ? ref.value : undefined;
  },
  refBeside(node, type, version) {
    // OpenAPI 3.0 has no `$dynamicRef`
    if (type !== "Schema" || node.kind !== "object" || !hasAnchors(version)) return undefined;
    const ref = get(node, "$dynamicRef");
    return isString(ref) ? { key: "$dynamicRef", ref: ref.value } : undefined;
  },
  compliance: (version) => complianceRules(family(version)),
  recommended: (version) => recommendedRules(family(version)),
  optional: { kong: (version) => kongRules(family(version)), agents: (version) => agentRules(family(version)), secrets: secretRules },
  diff: openapiChangeCatalog,
  references: (graph, version) => referencesOf(graph, family(version), version),
  tools: toolsOf,
  cases: (graph, version, seed) => casesOpenApi(graph, family(version), seed),
  traffic: (graph, version) => trafficOpenApi(graph, family(version)),
  trafficRules: ["operation-documented", "status-documented", "media-type-documented", "header-documented", "header-valid", "body-valid", "wrong-request-refused", "not-covered"],
  resolveName,
};
