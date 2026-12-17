import { get, type Rule } from "@apiward/engine";
import { isOpenApiGraph, isRemote, refDocumentUri, splitRef } from "../assemble.ts";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";

export function refResolvable(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "ref-resolvable",
      "reference-object",
      "A $ref that points nowhere leaves part of the contract undefined; tools either fail or silently drop that part.",
    ),
    create: (ctx) => ({
      visit: {},
      reference: (node, ref, visit, target) => {
        if (target !== undefined) return;
        const { uriPart, fragment } = splitRef(ref);
        const docUri = refDocumentUri(visit.doc.uri, uriPart);
        const graph = ctx.graph;
        let reason: string;
        if (docUri === undefined) reason = "it is not a valid URI reference";
        else if (isRemote(docUri)) reason = "it points to a remote URL, and remote references are disabled";
        else if (isOpenApiGraph(graph) && graph.missing.has(docUri)) reason = `file "${uriPart}" not found`;
        else if (isOpenApiGraph(graph) && graph.failed.has(docUri)) reason = `file "${uriPart}" could not be read or parsed`;
        else reason = `"#${fragment}" does not exist in ${uriPart === "" ? "this document" : `"${uriPart}"`}`;
        const value = get(node, "$ref");
        ctx.report(visit, { message: `Cannot resolve $ref "${ref}": ${reason}`, ...(value && { node: value, path: ["$ref"] }) });
      },
    }),
  };
}
