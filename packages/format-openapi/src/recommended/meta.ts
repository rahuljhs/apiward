import type { Category, Node, Rule, RuleMeta, Severity, Visit } from "@apiward/engine";

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/packages/format-openapi/src/recommended/README.md";

/** Metadata for an `apiward:recommended` rule: not locked, severity can be changed or turned off. */
export function recommendedMeta(name: string, category: Category, severity: Severity | "off", why: string): RuleMeta {
  return {
    id: `apiward/${name}`,
    category,
    severity,
    formats: ["openapi"],
    why,
    docs: `${DOCS}#apiward${name}`,
  };
}

export type { Rule };

/** Where an operation sits: its method, its path (or webhook/callback expression) and the containing map type. */
export interface OperationInfo {
  readonly method: string;
  readonly path: string;
  /** "Paths", "Webhooks", "Callback" or "PathItemMap" (3.1 components.pathItems). */
  readonly container: string;
  /** The Path Item object holding the operation. */
  readonly pathItem: Node | undefined;
  /** "GET /pets", "POST webhook newPet", "POST callback {$request.body#/url}". */
  readonly label: string;
}

export function operationInfo(visit: Visit): OperationInfo {
  const a = visit.ancestors;
  const method = String(a[a.length - 1]?.key ?? "");
  const parent = a[a.length - 2];
  const path = String(parent?.key ?? "");
  const container = parent?.type ?? "";
  const pathItem = a[a.length - 1]?.node;
  const prefix = container === "Webhooks" ? "webhook " : container === "Callback" ? "callback " : container === "PathItemMap" ? "path item " : "";
  return { method, path, container, pathItem, label: `${method.toUpperCase()} ${prefix}${path}` };
}

/** Non-empty string value. */
export function hasText(node: Node | undefined): boolean {
  return node !== undefined && node.kind === "scalar" && typeof node.value === "string" && node.value.trim() !== "";
}
