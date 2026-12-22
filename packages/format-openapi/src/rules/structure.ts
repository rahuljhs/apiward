import { get, isArray, isObject, isString, type ApiGraph, type Document, type Node, type Rule, type RuleContext, type Visit } from "@apiward/engine";
import type { Family } from "../types.ts";
import { holds } from "../solve.ts";
import { complianceMeta } from "./meta.ts";
import { discriminatorMessage } from "./swagger2.ts";
import { mediaTypeName, str } from "./util.ts";

/**
 * Server URL variables: every `{name}` in the URL is defined; enum is not empty
 * and contains the default. 3.1 and later say MUST; 3.0 says SHOULD for the enum parts.
 */
export function serverVariablesValid(family: Family): Rule {
  const strict = family !== "3.0";
  return {
    meta: complianceMeta(
      family,
      "server-variables-valid",
      "server-variable-object",
      "Clients build the server URL by substituting variables; an undefined variable or a default outside the allowed values gives them a URL that doesn't work.",
      strict ? {} : { severity: "warn" },
    ),
    create: (ctx) => ({
      visit: {
        Server: (server, visit) => {
          const url = str(server, "url");
          const vars = get(server, "variables");
          if (url !== undefined) {
            for (const m of url.matchAll(/\{([^{}]*)\}/g)) {
              const name = m[1] as string;
              if (isObject(vars) && vars.entries.some((e) => e.key === name)) continue;
              ctx.report(visit, { node: get(server, "url"), path: ["url"], message: `Server URL uses {${name}} but "variables" doesn't define "${name}"` });
            }
          }
          if (!isObject(vars)) return;
          for (const e of vars.entries) {
            const enumNode = get(e.value, "enum");
            const def = str(e.value, "default");
            if (!isArray(enumNode)) continue;
            const p = [...visit.pointer, "variables", e.key];
            if (enumNode.items.length === 0) {
              ctx.reportAt(visit.doc, [...p, "enum"], enumNode, `Server variable "${e.key}" has an empty "enum"; list the allowed values or remove it`);
              continue;
            }
            const values = enumNode.items.filter(isString).map((n) => n.value);
            if (def !== undefined && !values.includes(def)) {
              ctx.reportAt(
                visit.doc,
                [...p, "default"],
                get(e.value, "default") as Node,
                `Server variable "${e.key}" default "${def}" is not one of its enum values (${values.map((v) => `"${v}"`).join(", ")})`,
              );
            }
          }
        },
      },
    }),
  };
}

const COMPONENT_KEY = /^[a-zA-Z0-9.\-_]+$/;
const COMPONENT_MAPS = ["schemas", "responses", "parameters", "examples", "requestBodies", "headers", "securitySchemes", "links", "callbacks", "pathItems", "mediaTypes"];

/** Components keys MUST match ^[a-zA-Z0-9\.\-_]+$. */
export function componentNamesValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "component-names-valid",
      "components-object",
      "Component names become JSON pointers, URLs and generated type names; characters outside letters, digits, '.', '-' and '_' break $refs and code generators.",
    ),
    create: (ctx) => ({
      visit: {
        Components: (components, visit) => {
          if (!isObject(components)) return;
          for (const map of components.entries) {
            if (!COMPONENT_MAPS.includes(map.key) || !isObject(map.value)) continue;
            for (const e of map.value.entries) {
              if (COMPONENT_KEY.test(e.key)) continue;
              ctx.reportAt(
                visit.doc,
                [...visit.pointer, map.key],
                map.value,
                `Component name "${e.key}" in ${map.key} may only contain letters, digits, ".", "-" and "_"`,
                e.key,
              );
            }
          }
        },
      },
    }),
  };
}

/** Discriminator mapping targets resolve to schemas. */
export function discriminatorValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "discriminator-mapping-valid",
      "discriminator-mapping",
      "A discriminator mapping sends each payload value to a schema; a mapping to a schema that doesn't exist leaves those payloads without a contract.",
    ),
    create: (ctx) => ({
      visit: {
        Schema: (schema, visit) => {
          const disc = get(schema, "discriminator");
          const mapping = get(disc, "mapping");
          const fallback = family === "3.2" ? get(disc, "defaultMapping") : undefined;
          const targets = [
            ...(isObject(mapping) ? mapping.entries.map((e) => ({ label: `mapping "${e.key}"`, path: ["mapping", e.key], value: e.value })) : []),
            ...(fallback === undefined ? [] : [{ label: "defaultMapping", path: ["defaultMapping"], value: fallback }]),
          ];
          const schemas = get(get(ctx.graph.entry?.root, "components"), "schemas");
          for (const e of targets) {
            if (!isString(e.value)) continue;
            const target = e.value.value;
            // Schema name first (names may contain "."), then a URI reference; remote URIs aren't checked.
            if (isObject(schemas) && schemas.entries.some((s) => s.key === target)) continue;
            if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
            if ((target.includes("#") || target.includes("/") || target.includes(".")) && ctx.graph.resolve(visit.doc, target) !== undefined) continue;
            ctx.reportAt(
              visit.doc,
              [...visit.pointer, "discriminator", ...e.path],
              e.value,
              `Discriminator ${e.label} points to "${target}", which is neither a schema in components.schemas nor a resolvable reference`,
            );
          }
        },
      },
    }),
  };
}

/**
 * "The Discriminator Object is legal only when using one of the composite keywords
 * oneOf, anyOf, allOf", or on a parent schema that others extend with allOf. Tools
 * ignore a misplaced discriminator rather than fail, so this is a warning.
 */
export function discriminatorPlacement(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "discriminator-placement",
      "conditions-for-using-the-discriminator-object",
      "A discriminator only has meaning next to oneOf/anyOf/allOf or on a parent schema extended with allOf; anywhere else tools ignore it, so the polymorphism it suggests isn't real.",
      { severity: "warn" },
    ),
    create: (ctx) => ({
      visit: {
        Schema: (schema, visit) => {
          const disc = get(schema, "discriminator");
          if (!isObject(disc)) return;
          if (["oneOf", "anyOf", "allOf"].some((k) => get(schema, k) !== undefined)) return;
          const n = visit.pointer.length;
          // A named component (a possible allOf parent), or a member of a parent's allOf.
          if (n >= 2 && visit.pointer[n - 2] === "schemas") return;
          if (n >= 2 && visit.pointer[n - 2] === "allOf") return;
          ctx.report(visit, { node: disc, path: ["discriminator"], message: '"discriminator" has no effect here: use it next to "oneOf", "anyOf" or "allOf", or on a schema that others extend with allOf' });
        },
      },
    }),
  };
}

/** propertyName SHOULD be a required property of the schema (else behavior is undefined). */
export function discriminatorPropertyRequired(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "discriminator-property-required",
      "discriminator-object",
      "If the discriminating property can be missing from the payload, the spec leaves behavior undefined and clients deserialize it differently.",
      family === "2.0" ? {} : { severity: "warn" }, // 2.0 says MUST
    ),
    create: (ctx) => ({
      visit: {
        Schema: (schema, visit) => {
          const name = family === "2.0" ? str(schema, "discriminator") : str(get(schema, "discriminator"), "propertyName");
          if (name === undefined) return;
          // 3.2 allows an optional property with a defaultMapping; discriminator-default-mapping reports a missing one.
          if (family === "3.2" && (get(get(schema, "discriminator"), "defaultMapping") !== undefined || definesOptional(ctx, visit.doc, schema, name))) return;
          if (requiresProperty(ctx, visit.doc, schema, name)) return;
          // With oneOf/anyOf, every branch must require it.
          for (const k of ["oneOf", "anyOf"]) {
            const list = get(schema, k);
            if (isArray(list) && list.items.length > 0 && list.items.every((b) => requiresProperty(ctx, visit.doc, b, name))) return;
          }
          ctx.report(visit, {
            node: family === "2.0" ? get(schema, "discriminator") : get(get(schema, "discriminator"), "propertyName"),
            path: family === "2.0" ? ["discriminator"] : ["discriminator", "propertyName"],
            message: family === "2.0" ? discriminatorMessage(schema, name, definesProperty(ctx, visit.doc, schema, name)) : `Discriminator property "${name}" should be listed in "required"`,
            fixes: () => {
              if (get(get(schema, "properties"), name) === undefined) return []; // in the schemas that it chooses from
              const title = `Add "${name}" to "required"`;
              return [{ title, doc: visit.doc, change: isArray(get(schema, "required")) ? { append: name, at: [...visit.pointer, "required"] } : { add: "required", value: [name], at: visit.pointer, after: ["type", "description"] } }];
            },
          });
        },
      },
    }),
  };
}

/** Whether the schema, or a oneOf/anyOf branch, clearly defines the property without requiring it. */
export function definesOptional(ctx: RuleContext, doc: Document, schema: Node, name: string): boolean {
  if (requiresProperty(ctx, doc, schema, name)) return false;
  if (definesProperty(ctx, doc, schema, name)) return true;
  return ["oneOf", "anyOf"].some((k) => {
    const list = get(schema, k);
    return isArray(list) && list.items.some((b) => definesProperty(ctx, doc, b, name) && !requiresProperty(ctx, doc, b, name));
  });
}

interface Lookups {
  readonly of: Map<string, Map<Node, boolean>>;
  readonly docs: Map<Node, Document>;
  steps: number;
}
const lookups = new WeakMap<ApiGraph, Lookups>();
const MAX_STEPS = 2_000_000;

function lookup(ctx: RuleContext, doc: Document, schema: Node, what: "defines" | "requires", name: string, own: (s: Node) => boolean): boolean {
  let l = lookups.get(ctx.graph);
  if (l === undefined) lookups.set(ctx.graph, (l = { of: new Map(), docs: new Map(), steps: 0 }));
  const { of, docs } = l;
  let known = of.get(`${what} ${name}`);
  if (known === undefined) of.set(`${what} ${name}`, (known = new Map()));
  docs.set(schema, doc);
  const before = known.size;
  const found = holds(schema, known, (s) => {
    const from = docs.get(s) as Document;
    const parts: Node[] = [];
    if (isString(get(s, "$ref"))) {
      const t = ctx.resolve(from, s);
      if (t !== undefined) {
        docs.set(t.node, t.doc);
        parts.push(t.node);
      }
      if (what === "requires") return { need: "any", of: parts };
    }
    if (own(s)) return true;
    const allOf = get(s, "allOf");
    if (isArray(allOf)) {
      for (const m of allOf.items) {
        docs.set(m, from);
        parts.push(m);
      }
    }
    return { need: "any", of: parts };
  });
  l.steps += known.size - before;
  // Thousands of names, each looked for in thousands of schemas
  if (l.steps > MAX_STEPS) throw new Error("the description has too many discriminators and schemas to check them all");
  return found;
}

const definesProperty = (ctx: RuleContext, doc: Document, schema: Node, name: string) => lookup(ctx, doc, schema, "defines", name, (s) => get(get(s, "properties"), name) !== undefined);

const requiresProperty = (ctx: RuleContext, doc: Document, schema: Node, name: string) =>
  lookup(ctx, doc, schema, "requires", name, (s) => {
    const req = get(s, "required");
    return isArray(req) && req.items.some((n) => isString(n) && n.value === name);
  });

const MULTIPART_OR_FORM = /^(multipart\/[^;]+|application\/x-www-form-urlencoded)\s*(;.*)?$/i;

/** Before 3.2 encoding is only for request bodies. */
function encodingApplies(family: Family, visit: Visit): boolean {
  return family === "3.2" || visit.ancestors.some((a) => a.type === "RequestBody");
}

/** Encoding keys MUST be schema properties; encoding SHALL only apply to request bodies with multipart / form media types. */
export function encodingValid(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "encoding-keys-defined",
      "media-type-encoding",
      "Each encoding entry describes how one schema property is sent; an entry for a property that doesn't exist describes nothing.",
    ),
    create: (ctx) => ({
      visit: {
        MediaType: (media, visit) => {
          const encoding = get(media, "encoding");
          if (!isObject(encoding) || encoding.entries.length === 0) return;
          // Where encoding doesn't apply, encoding-ignored says so; checking its keys would be noise.
          const mediaType = mediaTypeName(visit);
          if (!encodingApplies(family, visit) || mediaType === undefined || !MULTIPART_OR_FORM.test(mediaType)) return;
          const schema = get(media, "schema");
          if (schema === undefined) return;
          const props = collectProperties(ctx, visit.doc, schema);
          if (props === undefined) return; // can't tell (e.g. additionalProperties or composition we don't follow)
          for (const e of encoding.entries) {
            if (props.has(e.key)) continue;
            ctx.reportAt(visit.doc, [...visit.pointer, "encoding"], encoding, `Encoding "${e.key}" is not a property of the media type's schema`, e.key);
          }
        },
      },
    }),
  };
}

/** Property names a schema declares (through $ref and allOf); undefined when open-ended. */
function collectProperties(ctx: RuleContext, doc: Document, schema: Node): Set<string> | undefined {
  const out = new Set<string>();
  const left = [{ doc, node: schema }];
  const seen = new Set<Node>();
  for (let s = left.pop(); s !== undefined; s = left.pop()) {
    const { doc, node } = s;
    if (seen.has(node)) continue;
    seen.add(node);
    if (seen.size > MAX_PARTS) return undefined;
    if (isString(get(node, "$ref"))) {
      const t = ctx.resolve(doc, node);
      if (t === undefined) return undefined;
      left.push(t);
      continue;
    }
    if (!isObject(node)) return undefined;
    for (const k of ["oneOf", "anyOf", "patternProperties", "additionalProperties", "dependentSchemas", "if", "$dynamicRef"]) {
      const v = get(node, k);
      if (v !== undefined && !(k === "additionalProperties" && v.kind === "scalar" && v.value === false)) return undefined;
    }
    const props = get(node, "properties");
    if (isObject(props)) for (const e of props.entries) out.add(e.key);
    const allOf = get(node, "allOf");
    if (isArray(allOf)) for (const m of allOf.items) left.push({ doc, node: m });
  }
  return out;
}

/** Thousands of media types can share a schema, and each reads all of its parts. */
const MAX_PARTS = 500;

export function encodingIgnored(family: Family): Rule {
  return {
    meta: complianceMeta(
      family,
      "encoding-ignored",
      "media-type-encoding",
      family === "3.2"
        ? "The spec says `encoding` only applies to multipart and application/x-www-form-urlencoded content, and `prefixEncoding` and `itemEncoding` only to multipart; anywhere else tools ignore them."
        : "The spec says `encoding` only applies to request bodies sent as multipart or application/x-www-form-urlencoded; anywhere else tools ignore it.",
      { severity: "warn" },
    ),
    create: (ctx) => ({
      visit: {
        MediaType: (media, visit) => {
          if (family === "3.2") {
            const mediaType = mediaTypeName(visit);
            for (const key of ["prefixEncoding", "itemEncoding"]) {
              if (get(media, key) === undefined || mediaType === undefined || /^multipart\//i.test(mediaType)) continue;
              ctx.report(visit, { message: `"${key}" is ignored for media type "${mediaType}"; it only applies to multipart`, onKey: key });
            }
          }
          const encoding = get(media, "encoding");
          if (!isObject(encoding) || encoding.entries.length === 0) return;
          const mediaType = mediaTypeName(visit);
          if (family === "3.2") {
            if (mediaType === undefined || MULTIPART_OR_FORM.test(mediaType)) return;
            ctx.report(visit, { message: `"encoding" is ignored for media type "${mediaType}"; it only applies to multipart and application/x-www-form-urlencoded`, onKey: "encoding" });
            return;
          }
          const inRequestBody = visit.ancestors.some((a) => a.type === "RequestBody");
          if (inRequestBody && typeof mediaType === "string" && MULTIPART_OR_FORM.test(mediaType)) return;
          const why = inRequestBody ? `for media type "${String(mediaType)}"` : "outside a request body";
          ctx.report(visit, { message: `"encoding" is ignored ${why}; it only applies to multipart and application/x-www-form-urlencoded request bodies`, onKey: "encoding" });
        },
      },
    }),
  };
}
