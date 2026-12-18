import type { Category, Node, Rule, RuleMeta, Severity, Visit } from "@apiward/engine";
import { HOW_TO_FIX } from "../rules/advice.ts";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/packages/format-openapi/src/recommended/README.md";

/** Metadata for an `apiward:recommended` rule: not locked, severity can be changed or turned off. */
export function recommendedMeta(name: string, category: Category, severity: Severity | "off", why: string): RuleMeta {
  return {
    id: `apiward/${name}`,
    category,
    severity,
    formats: ["openapi"],
    why,
    howToFix: HOW_TO_FIX[name] as string,
    docs: `${DOCS}#apiward${name}`,
  };
}

export type { Rule };

/** Where an operation sits: its method, its path (or webhook/callback expression) and the containing map type. */
export interface OperationInfo {
  readonly method: string;
  readonly path: string;
  /** "Paths", "Webhooks", "Callback" or "PathItemMap" (3.1+ components.pathItems). */
  readonly container: string;
  /** The Path Item object holding the operation. */
  readonly pathItem: Node | undefined;
  /** "GET /pets", "POST webhook newPet", "POST callback {$request.body#/url}". */
  readonly label: string;
}

export function operationInfo(visit: Visit): OperationInfo {
  const all = visit.ancestors;
  const last = all[all.length - 1];
  const additional = last?.type === "OperationMap"; // 3.2 additionalOperations: one level deeper, keys are the method as sent
  const a = additional ? all.slice(0, -1) : all;
  const method = additional ? String(last.key) : String(last?.key ?? "").toUpperCase();
  const parent = a[a.length - 2];
  const path = String(parent?.key ?? "");
  const container = parent?.type ?? "";
  const pathItem = a[a.length - 1]?.node;
  const prefix = container === "Webhooks" ? "webhook " : container === "Callback" ? "callback " : container === "PathItemMap" ? "path item " : "";
  return { method, path, container, pathItem, label: `${method} ${prefix}${path}` };
}

/** Non-empty string value. */
export function hasText(node: Node | undefined): boolean {
  return node !== undefined && node.kind === "scalar" && typeof node.value === "string" && node.value.trim() !== "";
}
