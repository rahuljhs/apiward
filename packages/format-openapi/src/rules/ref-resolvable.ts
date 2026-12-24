import { HOW_TO_FIX } from "./advice.ts";
import { at, closest, encodePointer, decodePointer, get, isObject, type Document, type Fix, type PointerSegment, type Rule } from "@apiward/engine";
import { isOpenApiGraph, lacksFile, isUnchecked, refDocumentUri, splitRef } from "../assemble.ts";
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
      reference: (node, ref, visit, target, key = "$ref") => {
        if (target !== undefined) return;
        const { uriPart, fragment } = splitRef(ref);
        const value = get(node, key);
        const docUri = refDocumentUri(visit.doc.uri, uriPart);
        const graph = ctx.graph;
        let reason: string;
        if (docUri === undefined) reason = "it is not a valid URI reference";
        else if (isUnchecked(graph, visit.doc, uriPart, value) && !(key === "$ref" && lacksFile(graph, visit.doc, uriPart))) return; // not an error: reported as info by apiward/remote-ref-unchecked
        else if (isOpenApiGraph(graph) && graph.missing.has(docUri) && graph.byId(visit.doc, uriPart, value)?.known !== true) reason = `file "${uriPart}" not found`;
        else if (isOpenApiGraph(graph) && graph.failed.has(docUri)) reason = `file "${uriPart}" could not be read or parsed`;
        else reason = `"#${fragment}" does not exist in ${uriPart === "" ? "this document" : `"${uriPart}"`}`;
        ctx.report(visit, { message: `Cannot resolve ${key} "${ref}": ${reason}`, ...(value && { node: value, path: [key] }), fixes: () => similarTargets(ctx.graph.documents.get(docUri ?? ""), ref, visit.doc, [...visit.pointer, key]) });
      },
    }),
  };
}

/** Definitions in the same place with almost the same name. */
function similarTargets(target: Document | undefined, ref: string, doc: Document, at$: readonly PointerSegment[]): Fix[] {
  const { uriPart, fragment } = splitRef(ref);
  let path: string[] | undefined;
  try {
    path = decodePointer(decodeURIComponent(fragment));
  } catch {
    return [];
  }
  const name = path?.pop();
  if (target === undefined || path === undefined || name === undefined) return [];
  const siblings = at(target.root, path);
  if (!isObject(siblings)) return [];
  const prefix = path;
  return closest(name, siblings.entries.map((e) => e.key)).map((k, _, all) => {
    const fixed = `${uriPart}#${encodePointer([...prefix, k]).split("/").map(encodeURIComponent).join("/")}`;
    return { title: `Change to "${fixed}"`, doc, change: { set: fixed, at: at$ }, safe: all.length === 1 && k.toLowerCase() === name.toLowerCase(), decision: k.replace(/\D/g, "") !== name.replace(/\D/g, "") }; // UserV1 and UserV2 are two things
  });
}

/** Remote $refs are not followed unless enabled (FR-IN-9); say so instead of failing the API. */
export const remoteRefUnchecked: Rule = {
  meta: {
    id: "apiward/remote-ref-unchecked",
    category: "compliance",
    severity: "info",
    formats: ["openapi"],
    why: "Remote references are off by default, so the referenced part of the contract was not checked. Enable remote references to check it.",
    howToFix: HOW_TO_FIX["remote-ref-unchecked"] as string,
    docs: "https://github.com/rahuljhs/apiward/blob/main/docs/configuration.md",
  },
  create: (ctx) => ({
    visit: {},
    reference: (node, ref, visit, target, key = "$ref") => {
      if (target !== undefined) return;
      const value = get(node, key);
      const { uriPart } = splitRef(ref);
      if (!isUnchecked(ctx.graph, visit.doc, uriPart, value) || (key === "$ref" && lacksFile(ctx.graph, visit.doc, uriPart))) return;
      const id = isOpenApiGraph(ctx.graph) ? ctx.graph.byId(visit.doc, uriPart, value) : undefined;
      ctx.report(visit, { message: id === undefined ? `Remote ${key} "${ref}" was not checked (remote references are disabled)` : `${key} "${ref}" was not checked: ${id.address === undefined ? "the $id around it is not a usable address" : `the $id around it makes it "${id.address}", which is remote`}`, ...(value && { node: value, path: [key] }) });
    },
  }),
};
