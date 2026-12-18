import { get, isObject, isString, type Node, type Rule, type Visit } from "@apiward/engine";
import { isRemote, refDocumentUri, splitRef } from "../assemble.ts";
import { HTTP_METHODS, type Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";
import { str } from "./util.ts";

const TCHAR = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]";
const SOURCE = `(?:header\\.${TCHAR}+|query\\..*|path\\..*|body(?:#(?:/(?:[^/~]|~[01])*)*)?)`;
/** Runtime expression ABNF (Runtime Expressions section). */
export const RUNTIME_EXPRESSION = new RegExp(`^\\$(?:url|method|statusCode|(?:request|response)\\.${SOURCE})$`);
const EXPRESSION_START = /^\$(?:url|method|statusCode|request|response)\b/;

/** Problems with the runtime expressions in a string: whole-string ones (`$request.path.id`) and embedded `{$…}` ones. */
export function badExpressions(text: string): string[] {
  const bad: string[] = [];
  if (text.startsWith("$")) {
    if (EXPRESSION_START.test(text) && !RUNTIME_EXPRESSION.test(text)) bad.push(text);
    return bad;
  }
  for (const m of text.matchAll(/\{(\$[^{}]*)\}/g)) {
    const expr = m[1] as string;
    if (!RUNTIME_EXPRESSION.test(expr)) bad.push(expr);
  }
  return bad;
}

const HINT = "expected $url, $method, $statusCode, or $request./$response. followed by header.<name>, query.<name>, path.<name> or body#/<json-pointer>";

/** Link parameter / requestBody values and callback keys must be valid runtime expressions. */
export function runtimeExpressionsValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "runtime-expressions-valid",
      "runtime-expressions",
      "Links and callbacks are evaluated at runtime from these expressions; a malformed one can't be evaluated, so the link or callback URL can't be built.",
    ),
    create: (ctx) => {
      const checkString = (node: Node, visit: Visit, path: (string | number)[]) => {
        if (!isString(node)) return;
        for (const expr of badExpressions(node.value)) {
          ctx.report(visit, { node, path, message: `Invalid runtime expression "${expr}" (${HINT})` });
        }
      };
      return {
        visit: {
          Link: (link, visit) => {
            const params = get(link, "parameters");
            if (isObject(params)) for (const e of params.entries) checkString(e.value, visit, ["parameters", e.key]);
            const body = get(link, "requestBody");
            if (body !== undefined) checkString(body, visit, ["requestBody"]);
          },
          Callback: (callback, visit) => {
            if (!isObject(callback)) return;
            for (const e of callback.entries) {
              if (e.key.startsWith("x-")) continue;
              for (const expr of badExpressions(e.key)) {
                ctx.report(visit, { message: `Invalid runtime expression "${expr}" in callback URL "${e.key}" (${HINT})`, onKey: e.key });
              }
            }
          },
        },
      };
    },
  };
}

/** Exactly one of operationId / operationRef; operationId exists; local operationRef resolves to an Operation. */
export function linkTargetValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "link-target-valid",
      "link-object",
      "A link must name exactly one existing operation; otherwise clients following it don't know which call to make.",
    ),
    create: (ctx) => {
      const operationIds = new Set<string>();
      const links: { link: Node; visit: Visit }[] = [];
      return {
        visit: {
          Operation: (op) => {
            const id = str(op, "operationId");
            if (id !== undefined) operationIds.add(id);
          },
          Link: (link, visit) => {
            if (isObject(link)) links.push({ link, visit });
          },
        },
        end: () => {
          for (const { link, visit } of links) {
            const id = get(link, "operationId");
            const ref = get(link, "operationRef");
            if (id !== undefined && ref !== undefined) {
              ctx.report(visit, { message: 'A link must use either "operationId" or "operationRef", not both', onKey: "operationRef" });
              continue;
            }
            if (id === undefined && ref === undefined) {
              ctx.report(visit, { message: 'A link must name its target with "operationId" or "operationRef"' });
              continue;
            }
            if (isString(id) && !operationIds.has(id.value)) {
              ctx.report(visit, { node: id, path: ["operationId"], message: `Link points to operationId "${id.value}", which no operation in this API defines` });
            }
            if (isString(ref)) {
              const { uriPart, fragment } = splitRef(ref.value);
              const docUri = refDocumentUri(visit.doc.uri, uriPart);
              if (docUri !== undefined && isRemote(docUri, ctx.graph.entry?.uri)) continue;
              const target = ctx.graph.resolve(visit.doc, ref.value);
              const last = fragment.split("/").pop() ?? "";
              if (target === undefined) {
                ctx.report(visit, { node: ref, path: ["operationRef"], message: `operationRef "${ref.value}" can't be resolved` });
              } else if (!isObject(target.node) || !(HTTP_METHODS as readonly string[]).includes(last.toLowerCase())) {
                ctx.report(visit, { node: ref, path: ["operationRef"], message: `operationRef "${ref.value}" must point to an Operation Object (…/paths/<path>/<method>)` });
              }
            }
          }
        },
      };
    },
  };
}
