import { encodePointer, get, isString, type Document, type Node, type PointerSegment, type Rule, type Visit } from "@apiward/engine";
import type { Family } from "../types.ts";
import { operationInfo, type OperationInfo } from "../recommended/meta.ts";
import { suggestOperationId } from "../recommended/operations.ts";
import { complianceMeta } from "./meta.ts";

interface Use {
  readonly doc: Document;
  readonly node: Node;
  readonly pointer: readonly PointerSegment[];
  readonly label: string;
  readonly info: OperationInfo;
}

/** "GET /pets" when the operation sits under a path; otherwise file#pointer. */
function label(visit: Visit): string {
  // An operation under `additionalOperations` is one level deeper
  const n = visit.ancestors.length - (visit.ancestors.at(-1)?.type === "OperationMap" ? 1 : 0);
  const item = visit.ancestors[n - 1];
  const owner = visit.ancestors[n - 2];
  if (item?.type === "PathItem" && owner !== undefined && typeof item.key === "string") {
    const where = owner.type === "Webhooks" ? `webhook "${String(owner.key)}"` : String(owner.key);
    return `${item.key === "additionalOperations" ? String(visit.ancestors.at(-1)?.key) : item.key.toUpperCase()} ${where}`;
  }
  const file = visit.doc.uri.slice(visit.doc.uri.lastIndexOf("/") + 1);
  return `${file}#${encodePointer(visit.pointer)}`;
}

export function operationIdUnique(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "operation-id-unique",
      "operation-object",
      "operationId must be unique across the API: code generators turn it into method names, and duplicates make them collide or silently overwrite each other.",
    ),
    create: (ctx) => {
      const uses = new Map<string, Use[]>();
      return {
        visit: {
          Operation: (op, visit) => {
            const id = get(op, "operationId");
            if (!isString(id)) return;
            let list = uses.get(id.value);
            if (list === undefined) uses.set(id.value, (list = []));
            list.push({ doc: visit.doc, node: id, pointer: [...visit.pointer, "operationId"], label: label(visit), info: operationInfo(visit) });
          },
        },
        end: () => {
          for (const [id, list] of uses) {
            if (list.length < 2) continue;
            for (const [i, use] of list.entries()) {
              const others = list.filter((o) => o !== use).map((o) => o.label);
              ctx.reportAt(use.doc, use.pointer, use.node, `operationId "${id}" is also used by ${others.join(", ")}`, undefined, () => {
                // The first keeps its name: clients generated from this already have one of them
                if (i === 0 || use.info.container === "Callback") return [];
                const name = suggestOperationId(use.info.method, use.info.path, new Set(uses.keys()));
                return [{ title: `Rename to "${name}"`, doc: use.doc, change: { set: name, at: use.pointer } }];
              });
            }
          }
        },
      };
    },
  };
}
