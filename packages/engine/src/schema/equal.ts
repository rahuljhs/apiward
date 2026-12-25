import type { Node } from "../model.ts";
import type { Effort } from "./compile.ts";

/**
 * Canonical string forms used for JSON equality (const, enum, uniqueItems).
 * Equal JSON values give equal strings: numbers compare by value (1 == 1.0),
 * object key order is ignored, and duplicate keys keep their first occurrence.
 */
export function canonicalNode(node: Node, effort: Effort): string {
  effort.spend(1 + (node.kind === "scalar" && typeof node.value === "string" ? node.value.length / 32 : 0));
  switch (node.kind) {
    case "scalar":
      return canonicalScalar(node.value);
    case "array": {
      let out = "[";
      for (let i = 0; i < node.items.length; i++) {
        if (i > 0) out += ",";
        out += canonicalNode(node.items[i] as Node, effort);
      }
      return out + "]";
    }
    case "object": {
      const seen = new Set<string>();
      const parts: [string, string][] = [];
      for (const e of node.entries) {
        if (seen.has(e.key)) continue;
        seen.add(e.key);
        effort.spend(e.key.length / 32);
        parts.push([e.key, canonicalNode(e.value, effort)]);
      }
      parts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return "{" + parts.map(([k, v]) => JSON.stringify(k) + ":" + v).join(",") + "}";
    }
  }
}

export function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalValue).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalValue((value as Record<string, unknown>)[k])).join(",") + "}";
  }
  return canonicalScalar(value as string | number | boolean | null);
}

function canonicalScalar(v: string | number | boolean | null): string {
  if (typeof v === "number") return Object.is(v, -0) ? "0" : String(v);
  return JSON.stringify(v);
}
