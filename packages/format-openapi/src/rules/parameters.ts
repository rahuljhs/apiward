import { closest, isClearTypo, get, getEntry, isObject, type Node, type Rule, type Visit } from "@apiward/engine";
import type { Family } from "../types.ts";
import { complianceMeta } from "./meta.ts";
import { here, listItems, str, type Located } from "./util.ts";

/** Path Item and Operation parameter lists MUST NOT contain duplicates by (name, in). */
export function parametersUnique(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "parameters-unique",
      "operation-parameters",
      "A parameter is identified by its name and location; two definitions of the same one leave clients and servers guessing which applies.",
    ),
    create: (ctx) => {
      const check = (owner: Located) => {
        const seen = new Map<string, Located>();
        for (const p of listItems(ctx, owner, "parameters")) {
          const name = str(p.node, "name");
          const where = str(p.node, "in");
          if (name === undefined || where === undefined || where === "body") continue; // 2.0: body-parameter-unique
          // Header names are case-insensitive (RFC 9110); others are case-sensitive.
          const key = `${where}:${where === "header" ? name.toLowerCase() : name}`;
          const first = seen.get(key);
          if (first === undefined) {
            seen.set(key, p);
            continue;
          }
          if (first.node === p.node) continue;
          ctx.reportAt(p.doc, p.pointer, p.node, `Duplicate parameter "${name}" in ${where}: it is already defined at ${pointerLabel(first)}`);
        }
      };
      return { visit: { PathItem: (_n, v) => check(here(v)), Operation: (_n, v) => check(here(v)) } };
    },
  };
}

function pointerLabel(l: Located): string {
  return `#/${l.pointer.map((s) => String(s).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
}

/** Parameter and Header: exactly one of `schema` / `content`; `content` has exactly one entry. */
export function schemaOrContent(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "parameter-schema-or-content",
      "parameter-object",
      "A parameter or header is described either by a schema or by a single media type in content; with both, neither, or several media types, tools can't tell how to serialize it.",
    ),
    create: (ctx) => {
      const check = (node: Node, visit: Visit, what: string) => {
        if (!isObject(node)) return;
        const schema = getEntry(node, "schema");
        const content = getEntry(node, "content");
        const label = what === "Parameter" ? `Parameter "${str(node, "name") ?? "?"}"` : "Header";
        if (schema !== undefined && content !== undefined) {
          ctx.report(visit, { message: `${label} has both "schema" and "content"; use exactly one`, onKey: "content" });
        } else if (schema === undefined && content === undefined) {
          ctx.report(visit, { message: `${label} needs either "schema" or "content"` });
        }
        if (family === "3.0" && content !== undefined && schema === undefined) {
          // The official 3.0 schema: serialization fields only apply with "schema".
          for (const key of ["style", "explode", "allowReserved", "example", "examples"]) {
            if (getEntry(node, key) === undefined) continue;
            ctx.report(visit, { message: `${label} uses "content", so "${key}" is not allowed (it only applies with "schema")`, onKey: key });
          }
        }
        if (content !== undefined && isObject(content.value) && content.value.entries.length !== 1) {
          ctx.report(visit, {
            node: content.value,
            path: ["content"],
            message: `"content" must contain exactly one media type (found ${content.value.entries.length})`,
          });
        }
      };
      return {
        visit: {
          Parameter: (n, v) => check(n, v, "Parameter"),
          Header: (n, v) => check(n, v, "Header"),
        },
      };
    },
  };
}

const STYLES: Record<string, readonly string[]> = {
  path: ["matrix", "label", "simple"],
  query: ["form", "spaceDelimited", "pipeDelimited", "deepObject"],
  header: ["simple"],
  cookie: ["form"],
};

function stylesFor(family: Family, where: string): readonly string[] | undefined {
  return family === "3.2" && where === "cookie" ? ["form", "cookie"] : STYLES[where];
}

/** `style` must be allowed for the parameter's location (Style Values table). */
export function parameterStyleValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "parameter-style-valid",
      "style-values",
      "Each parameter location supports only some serialization styles; any other style has no defined wire format.",
    ),
    create: (ctx) => ({
      visit: {
        Parameter: (node, visit) => {
          const where = str(node, "in");
          if (family === "3.0" && where !== undefined && STYLES[where] === undefined) {
            // 3.1's official schema reports this itself; 3.0's buries it in a oneOf.
            ctx.report(visit, { node: get(node, "in"), path: ["in"], message: `"in" must be one of: "query", "header", "path", "cookie" (got "${where}")`, fixes: () => closest(where, Object.keys(STYLES)).map((k, _, all) => ({ title: `Change to "${k}"`, doc: visit.doc, change: { set: k, at: [...visit.pointer, "in"] }, safe: all.length === 1 && isClearTypo(where, k) })) });
            return;
          }
          const style = str(node, "style");
          if (where === undefined || style === undefined) return;
          const allowed = stylesFor(family, where);
          if (allowed === undefined || allowed.includes(style)) return;
          ctx.report(visit, {
            node: get(node, "style"),
            path: ["style"],
            message: `style "${style}" is not allowed for ${where} parameters (use ${allowed.map((s) => `"${s}"`).join(", ")})`,
          });
        },
        Header: (node, visit) => {
          const style = str(node, "style");
          if (style === undefined || style === "simple") return;
          ctx.report(visit, { node: get(node, "style"), path: ["style"], message: `style "${style}" is not allowed for headers (use "simple")` });
        },
      },
    }),
  };
}

/** `example` and `examples` are mutually exclusive on Parameter, Header and Media Type objects. */
export function exampleXorExamples(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "example-xor-examples",
      "parameter-example",
      "`example` and `examples` are mutually exclusive; with both, tools disagree on which one to show or mock.",
    ),
    create: (ctx) => {
      const check = (node: Node, visit: Visit) => {
        if (getEntry(node, "example") !== undefined && getEntry(node, "examples") !== undefined) {
          ctx.report(visit, { message: 'Use either "example" or "examples", not both', onKey: "examples" });
        }
      };
      return { visit: { Parameter: check, Header: check, MediaType: check } };
    },
  };
}

const IGNORED_HEADER_PARAMS = new Set(["accept", "content-type", "authorization"]);

/** Definitions the spec says SHALL be ignored: header params Accept/Content-Type/Authorization; response header Content-Type. */
export function ignoredHeaders(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "ignored-headers",
      "parameter-name",
      "The spec tells tools to ignore these definitions (they are covered by content negotiation, `content` and security schemes), so they have no effect.",
      { severity: "warn" },
    ),
    create: (ctx) => ({
      visit: {
        Parameter: (node, visit) => {
          const name = str(node, "name");
          if (str(node, "in") !== "header" || name === undefined || !IGNORED_HEADER_PARAMS.has(name.toLowerCase())) return;
          const instead =
            name.toLowerCase() === "authorization" ? "a security scheme" : name.toLowerCase() === "accept" ? "response content types" : "request body content types";
          ctx.report(visit, { node: get(node, "name"), path: ["name"], message: `Header parameter "${name}" is ignored by OpenAPI tools; describe it with ${instead} instead` });
        },
        Response: (node, visit) => {
          const headers = get(node, "headers");
          if (!isObject(headers)) return;
          for (const e of headers.entries) {
            if (e.key.toLowerCase() !== "content-type") continue;
            ctx.reportAt(visit.doc, [...visit.pointer, "headers"], headers, `Response header "${e.key}" is ignored by OpenAPI tools; the media types in "content" define it`, e.key);
          }
        },
      },
    }),
  };
}

/** Two templated paths that differ only in parameter names are identical (Paths Object). */
export function pathTemplatesUnique(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "path-templates-unique",
      "paths-path",
      "Templated paths that differ only in variable names match the same URLs, so routers can't tell which one a request is for.",
    ),
    create: (ctx) => ({
      visit: {
        Paths: (paths, visit) => {
          if (!isObject(paths)) return;
          const seen = new Map<string, string>();
          for (const e of paths.entries) {
            if (!e.key.startsWith("/") || !e.key.includes("{")) continue;
            const normalized = e.key.replace(/\{[^{}]*\}/g, "{}"); // a trailing slash makes a different path (apiward/path-duplicate warns)
            const first = seen.get(normalized);
            if (first === undefined) seen.set(normalized, e.key);
            else ctx.report(visit, { message: `Path "${e.key}" is identical to "${first}" (only the variable names differ)`, onKey: e.key });
          }
        },
      },
    }),
  };
}
