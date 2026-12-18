import { HOW_TO_FIX } from "./advice.ts";
import type { Document, Node, PointerSegment, Rule } from "@apiward/engine";

const YAML11_BOOL = /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/;
const SEXAGESIMAL = /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?$/;
const LEADING_ZERO_INT = /^[-+]?0[0-9_]+$/;

/**
 * FR-CP-3: unquoted YAML values that YAML 1.2 (Apiward) and YAML 1.1 tools read
 * differently, or that lose information when read as numbers. Never reinterprets
 * anything (D4): it only suggests quoting.
 */
export const yamlAmbiguousScalar: Rule = {
  meta: {
    id: "apiward/yaml-ambiguous-scalar",
    category: "design",
    severity: "warn",
    why: "Different YAML tools read this unquoted value differently (YAML 1.1 vs 1.2), or read it as a number that loses digits; quoting it makes the contract mean the same thing everywhere.",
    howToFix: HOW_TO_FIX["yaml-ambiguous-scalar"] as string,
    docs: "https://github.com/rahuljhs/apiward/blob/main/docs/requirements.md#additional-requirement-from-the-decisions-below",
  },
  create: (ctx) => ({
    visit: {
      Root: () => {
        for (const doc of ctx.graph.documents.values()) {
          if (!/\.ya?ml$/i.test(doc.uri.replace(/[?#].*$/, ""))) continue;
          scan(doc, doc.root, [], (node, pointer, message) => {
            const source = doc.text.slice(node.range.start, node.range.end);
            ctx.reportAt(doc, pointer, node, message, undefined, () => [{ title: `Quote it: "${source}"`, doc, change: { set: source, at: pointer }, ...(node.kind === "scalar" && node.value === source ? { safe: true } : { decision: true }) }]);
          });
        }
      },
    },
  }),
};

function scan(
  doc: Document,
  node: Node,
  pointer: PointerSegment[],
  report: (node: Node, pointer: readonly PointerSegment[], message: string) => void,
): void {
  if (node.kind === "object") {
    for (const e of node.entries) {
      pointer.push(e.key);
      scan(doc, e.value, pointer, report);
      pointer.pop();
    }
    return;
  }
  if (node.kind === "array") {
    node.items.forEach((item, i) => {
      pointer.push(i);
      scan(doc, item, pointer, report);
      pointer.pop();
    });
    return;
  }
  if (node.style !== "plain") return;
  const source = doc.text.slice(node.range.start, node.range.end);
  const message = describe(source, node.value);
  if (message !== undefined) report(node, pointer.slice(), message);
}

function describe(source: string, value: unknown): string | undefined {
  if (typeof value === "string") {
    if (YAML11_BOOL.test(source)) {
      return `${source} is the string "${source}" in YAML 1.2 but the boolean ${/^(?:y|yes|on)$/i.test(source)} in YAML 1.1 tools; quote it ("${source}") or use true/false`;
    }
    if (SEXAGESIMAL.test(source)) {
      return `${source} is a string in YAML 1.2 but a base-60 number in YAML 1.1 tools; quote it ("${source}")`;
    }
    return undefined;
  }
  if (typeof value === "number") {
    if (LEADING_ZERO_INT.test(source)) {
      return `${source} is the number ${value} in YAML 1.2 but an octal number in YAML 1.1 tools; quote it ("${source}") if it is an identifier`;
    }
    // Trailing zeros after the decimal point are lost: 3.10 → 3.1, 1.0 → 1
    if (/^[-+]?[0-9]*\.[0-9]*0$/.test(source)) {
      return `${source} is read as the number ${value}, losing digits; quote it ("${source}") if it is a version or identifier`;
    }
  }
  return undefined;
}
