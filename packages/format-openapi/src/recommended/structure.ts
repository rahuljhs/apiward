import { get, getEntry, isArray, isObject, isString, type Document, type Node, type Rule } from "@apiward/engine";
import { mediaTypeName } from "../rules/util.ts";
import { hasText, recommendedMeta } from "./meta.ts";

function scanRefs(node: Node, onRef: (ref: string) => void): void {
  if (node.kind === "object") {
    for (const e of node.entries) {
      if (e.key === "$ref" && isString(e.value)) onRef(e.value.value);
      else scanRefs(e.value, onRef);
    }
  } else if (node.kind === "array") {
    for (const item of node.items) scanRefs(item, onRef);
  }
}

/** Swagger 2.0 keeps its components at the top of the document. */
const SWAGGER_KINDS = ["definitions", "parameters", "responses"];
const COMPONENT_KINDS = ["schemas", "responses", "parameters", "examples", "requestBodies", "headers", "links", "callbacks", "pathItems", "mediaTypes"];

/**
 * Components that nothing outside `components` reaches, directly or through other
 * components. Reachability (not just "is referenced") so unused cycles are found too.
 */
export const unusedComponents: Rule = {
  meta: recommendedMeta(
    "unused-components",
    "design",
    "warn",
    "Components that no operation uses still appear in docs and generated SDKs, and they drift out of date because nobody notices them.",
  ),
  create: (ctx) => {
    const entry = ctx.graph.entry;
    // Edges from a component key ("schemas/Pet") or "#root" to component keys.
    const edges = new Map<string, Set<string>>();
    const addEdge = (from: string, to: string) => {
      let set = edges.get(from);
      if (set === undefined) edges.set(from, (set = new Set()));
      set.add(to);
    };
    const swagger = get(entry?.root, "swagger") !== undefined;
    const componentKey = (doc: Document, pointer: readonly (string | number)[]): string | undefined => {
      if (doc !== entry) return undefined;
      if (swagger) return pointer.length >= 2 && SWAGGER_KINDS.includes(String(pointer[0])) ? `${String(pointer[0])}/${String(pointer[1])}` : undefined;
      if (pointer[0] !== "components" || pointer.length < 3) return undefined;
      const kind = String(pointer[1]);
      return COMPONENT_KINDS.includes(kind) ? `${kind}/${String(pointer[2])}` : undefined;
    };
    return {
      visit: {
        Schema: (schema, visit) => {
          // discriminator.mapping values name schemas without $ref nodes the walker sees.
          const disc = get(schema, "discriminator");
          const mapping = get(disc, "mapping");
          const fallback = get(disc, "defaultMapping");
          const values = [...(isObject(mapping) ? mapping.entries.map((e) => e.value) : []), ...(fallback === undefined ? [] : [fallback])];
          if (entry === undefined) return;
          const from = componentKey(visit.doc, visit.pointer) ?? "#root";
          // A schema that extends one with a discriminator can come wherever that one is used, though nothing names it
          const allOf = get(schema, "allOf");
          if (from !== "#root" && isArray(allOf)) {
            for (const member of allOf.items) {
              const parent = ctx.resolve(visit.doc, member);
              const key = parent && get(parent.node, "discriminator") !== undefined ? componentKey(parent.doc, parent.pointer) : undefined;
              if (key !== undefined) addEdge(key, from);
            }
          }
          for (const value of values) {
            if (!isString(value)) continue;
            const target = value.value.includes("/") || value.value.includes("#") ? ctx.graph.resolve(visit.doc, value.value) : undefined;
            const to = target ? componentKey(target.doc, target.pointer) : `schemas/${value.value}`;
            if (to !== undefined) addEdge(from, to);
          }
        },
      },
      reference: (_node, _ref, visit, target) => {
        if (target === undefined) return;
        const to = componentKey(target.doc, target.pointer);
        if (to === undefined) return;
        addEdge(componentKey(visit.doc, visit.pointer) ?? "#root", to);
      },
      end: () => {
        if (entry === undefined) return;
        const root = entry.root;
        // A components-only document (a shared library) has no users of its own.
        const paths = get(root, "paths");
        const hasOperations = (isObject(paths) && paths.entries.length > 0) || isObject(get(root, "webhooks"));
        if (!hasOperations && !isObject(get(root, "x-webhooks"))) return;
        // Root extensions such as 3.0 `x-webhooks` (GitHub) use components too; the walker skips extensions.
        if (isObject(root)) {
          for (const { key, value } of root.entries) if (key.startsWith("x-")) scanRefs(value, (ref) => {
            const target = ctx.graph.resolve(entry, ref);
            const to = target ? componentKey(target.doc, target.pointer) : undefined;
            if (to !== undefined) addEdge("#root", to);
          });
        }
        const reached = new Set<string>();
        const queue = ["#root"];
        while (queue.length > 0) {
          const k = queue.pop() as string;
          for (const to of edges.get(k) ?? []) if (!reached.has(to)) { reached.add(to); queue.push(to); }
        }
        const components = swagger ? root : get(root, "components");
        if (!isObject(components)) return;
        const at = swagger ? [] : ["components"];
        for (const kind of swagger ? SWAGGER_KINDS : COMPONENT_KINDS) {
          const map = get(components, kind);
          if (!isObject(map)) continue;
          for (const { key } of map.entries) {
            if (key.startsWith("x-") || reached.has(`${kind}/${key}`)) continue;
            ctx.reportAt(entry, [...at, kind], map, `${[...at, kind, key].join(".")} is not used by any operation`, key);
          }
        }
      },
    };
  },
};

export const parameterDescription: Rule = {
  meta: recommendedMeta(
    "parameter-description",
    "docs",
    "info",
    "A parameter name alone rarely says what values are accepted or what they change; the description is what client developers read.",
  ),
  create: (ctx) => ({
    visit: {
      Parameter: (param, visit) => {
        if (hasText(get(param, "description"))) return;
        const name = get(param, "name");
        const where = get(param, "in");
        if (!isString(name)) return;
        ctx.report(visit, {
          message: `Parameter "${name.value}"${isString(where) ? ` (in ${where.value})` : ""} has no description`,
          onKey: "name",
        });
      },
    },
  }),
};

export const propertyDescription: Rule = {
  meta: recommendedMeta(
    "property-description",
    "docs",
    // Off by default: tens of thousands of findings on large real specs (GitHub, Stripe)
    // would bury everything else. Turn on with `apiward/property-description: info`.
    "off",
    "Property descriptions are the field-level documentation in docs and SDK comments; without them readers guess meaning and units from the name.",
  ),
  create: (ctx) => ({
    visit: {
      Schema: (schema, visit) => {
        const props = get(schema, "properties");
        if (!isObject(props)) return;
        for (const { key, value } of props.entries) {
          if (!isObject(value) || getEntry(value, "$ref") !== undefined) continue; // the referenced schema documents itself
          if (hasText(get(value, "description")) || hasText(get(value, "title"))) continue;
          ctx.reportAt(visit.doc, [...visit.pointer, "properties"], props, `Property "${key}" has no description`, key);
        }
      },
    },
  }),
};

export const schemaExample: Rule = {
  meta: recommendedMeta(
    "schema-example",
    "docs",
    "info",
    "An example shows the shape of real data at a glance, and mocks and docs use it instead of generating placeholder values.",
  ),
  create: (ctx) => ({
    visit: {
      Schema: (schema, visit) => {
        const p = visit.pointer;
        const named = (p.length === 3 && p[0] === "components" && p[1] === "schemas") || (p.length === 2 && p[0] === "definitions");
        if (visit.doc !== ctx.graph.entry || !named) return;
        if (!isObject(schema) || getEntry(schema, "$ref") !== undefined) return;
        if (get(schema, "example") !== undefined || get(schema, "examples") !== undefined) return;
        const type = get(schema, "type");
        const isObjectSchema = get(schema, "properties") !== undefined || (isString(type) && type.value === "object");
        if (!isObjectSchema) return; // enums and scalars are usually self-explanatory
        const map = visit.ancestors[visit.ancestors.length - 1]?.node ?? schema;
        const name = String(p.at(-1));
        ctx.reportAt(visit.doc, p.slice(0, -1), map, `Schema "${name}" has no example`, name);
      },
    },
  }),
};

export const infoDescription: Rule = {
  meta: recommendedMeta("info-description", "docs", "info", "The API description is the landing page of its docs: what the API is for, who can use it and how to get access."),
  create: (ctx) => ({
    visit: {
      Info: (info, visit) => {
        if (!hasText(get(info, "description"))) ctx.report(visit, { message: "info has no description of the API", onKey: "title" });
      },
    },
  }),
};

export const infoContact: Rule = {
  meta: recommendedMeta("info-contact", "governance", "info", "Consumers need to know who owns the API when something breaks or a change is needed."),
  create: (ctx) => ({
    visit: {
      Info: (info, visit) => {
        const contact = get(info, "contact");
        if (isObject(contact) && (hasText(get(contact, "email")) || hasText(get(contact, "url")) || hasText(get(contact, "name")))) return;
        ctx.report(visit, { message: "info has no contact (name, email or url of the owning team)", onKey: "title" });
      },
    },
  }),
};

export const infoLicense: Rule = {
  meta: recommendedMeta("info-license", "governance", "info", "Public APIs and published specs should state the terms they can be used under."),
  create: (ctx) => ({
    visit: {
      Info: (info, visit) => {
        if (!isObject(get(info, "license"))) ctx.report(visit, { message: "info has no license", onKey: "title" });
      },
    },
  }),
};

export const serversDefined: Rule = {
  meta: recommendedMeta(
    "servers-defined",
    "design",
    "warn",
    "Without servers, tools default to \"/\" relative to wherever the spec is hosted, so docs \"try it\" buttons, mocks and SDKs point at the wrong place.",
  ),
  create: (ctx) => ({
    visit: {
      Root: (root, visit) => {
        if (get(root, "swagger") !== undefined) {
          if (!hasText(get(root, "host"))) ctx.report(visit, { message: 'The API declares no "host"' });
          return;
        }
        const servers = get(root, "servers");
        if (isArray(servers) && servers.items.length > 0) return;
        ctx.report(visit, { message: "The API declares no servers" });
      },
    },
  }),
};

/** Local and reserved hosts (RFC 2606, RFC 6761): development or placeholder URLs, not production servers. */
const LOCAL_HOST =
  /^https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|[^/:]*\.(?:local|localhost|test|example|invalid)|(?:[^/:]*\.)?example\.(?:com|org|net))(?::|\/|$)/i;

export const serverHttps: Rule = {
  meta: recommendedMeta(
    "server-https",
    "security",
    "warn",
    "Plain http sends credentials and data unencrypted; production servers should use https.",
  ),
  create: (ctx) => ({
    visit: {
      Root: (root, visit) => {
        // 2.0: `schemes` for the one `host`. An operation can have its own, which is rare.
        const schemes = get(root, "schemes");
        const host = get(root, "host");
        if (get(root, "swagger") === undefined || !isArray(schemes) || (isString(host) && LOCAL_HOST.test(`http://${host.value}`))) return;
        const secure = schemes.items.some((s) => isString(s) && s.value === "https");
        schemes.items.forEach((s, i) => {
          if (!isString(s) || s.value !== "http") return;
          const fixes = () => (secure ? [] : [{ title: "Use https", doc: visit.doc, change: { set: "https", at: ["schemes", i] }, decision: true }]);
          ctx.report(visit, { message: 'The API can be called with http, not only with https', node: s, path: ["schemes", i], fixes });
        });
      },
      Server: (server, visit) => {
        const url = get(server, "url");
        if (!isString(url) || !/^http:\/\//i.test(url.value) || LOCAL_HOST.test(url.value)) return;
        ctx.report(visit, { message: `Server URL "${url.value}" uses http instead of https`, node: url, path: ["url"], fixes: () => [{ title: "Use https", doc: visit.doc, change: { set: url.value.replace(/^http:/i, "https:"), at: [...visit.pointer, "url"] }, decision: true }] });
      },
    },
  }),
};

export const noApiKeyInQuery: Rule = {
  meta: recommendedMeta(
    "no-apikey-in-query",
    "security",
    "warn",
    "Query strings end up in server logs, proxies and browser history, which leaks the key; send API keys in a header instead.",
  ),
  create: (ctx) => ({
    visit: {
      SecurityScheme: (scheme, visit) => {
        const type = get(scheme, "type");
        const where = get(scheme, "in");
        if (!isString(type) || type.value !== "apiKey" || !isString(where) || where.value !== "query") return;
        ctx.report(visit, { message: `Security scheme "${String(visit.pointer[visit.pointer.length - 1])}" sends the API key in the query string`, node: where, path: ["in"] });
      },
    },
  }),
};

export const requestBodyContent: Rule = {
  meta: recommendedMeta(
    "request-body-content",
    "design",
    "warn",
    "A request body with no media types tells clients nothing about what to send.",
  ),
  create: (ctx) => ({
    visit: {
      RequestBody: (body, visit) => {
        const content = get(body, "content");
        if (isObject(content) && content.entries.length === 0) {
          ctx.report(visit, { message: "Request body lists no media types in content", node: content, path: ["content"] });
        }
      },
    },
  }),
};

/** Media types where a schema adds nothing: the body is opaque bytes or text by definition. */
const OPAQUE = /^(?:application\/octet-stream|\*\/\*|image\/|audio\/|video\/|font\/|text\/plain|application\/pdf|application\/zip|application\/vnd\.[\w.+-]*\b(?:raw|multiplexed)-stream)/i;

export const mediaTypeSchema: Rule = {
  meta: recommendedMeta(
    "media-type-schema",
    "design",
    "warn",
    "Without a schema, clients, mocks and validators can't know the structure of the body; only examples (if any) hint at it.",
  ),
  create: (ctx) => ({
    visit: {
      MediaType: (media, visit) => {
        if (get(media, "schema") !== undefined || get(media, "itemSchema") !== undefined) return;
        const type = mediaTypeName(visit);
        if (type === undefined || OPAQUE.test(type)) return;
        const inRequest = visit.ancestors.some((a) => a.type === "RequestBody");
        const inParamOrHeader = visit.ancestors.some((a) => a.type === "Parameter" || a.type === "Header");
        const what = inParamOrHeader ? "Parameter content" : inRequest ? "Request body" : "Response";
        ctx.reportAt(visit.doc, visit.pointer.slice(0, -1), visit.ancestors[visit.ancestors.length - 1]?.node ?? media, `${what} "${type}" has no schema`, type);
      },
    },
  }),
};

function normalizePath(path: string): string {
  return path.replace(/\{[^}]*\}/g, "{}").replace(/(.)\/+$/, "$1");
}

export const pathTrailingSlash: Rule = {
  meta: recommendedMeta(
    "path-trailing-slash",
    "naming",
    "warn",
    "Many servers and gateways treat /orders and /orders/ as different routes; a trailing slash usually causes 404s or redirects for clients.",
  ),
  create: (ctx) => ({
    visit: {
      Paths: (paths, visit) => {
        if (!isObject(paths)) return;
        const keys = paths.entries.map((e) => e.key).filter((key) => key.length > 1 && key.startsWith("/"));
        // Most paths end with a slash: that is the convention of this API (Django's default), not a slip
        if (keys.length > 2 && keys.filter((key) => key.endsWith("/")).length > keys.length / 2) return;
        for (const key of keys) {
          if (key.endsWith("/")) ctx.report(visit, { message: `Path "${key}" ends with a slash`, onKey: key });
        }
      },
    },
  }),
};

export const pathDuplicate: Rule = {
  meta: recommendedMeta(
    "path-duplicate",
    "design",
    "warn",
    "Paths that differ only in a trailing slash (or also in parameter names) match the same requests, so servers and clients can't tell which one applies. Paths that differ only in parameter names are reported by the compliance rule path-templates-unique.",
  ),
  create: (ctx) => ({
    visit: {
      Paths: (paths, visit) => {
        if (!isObject(paths)) return;
        const seen = new Map<string, string>();
        for (const { key } of paths.entries) {
          if (!key.startsWith("/")) continue;
          const norm = normalizePath(key);
          const first = seen.get(norm);
          if (first === undefined) seen.set(norm, key);
          // Differing only in parameter names is a spec violation (oas*/path-templates-unique); don't report it twice.
          else if (key.replace(/\{[^}]*\}/g, "{}") === first.replace(/\{[^}]*\}/g, "{}")) continue;
          else ctx.report(visit, { message: `Path "${key}" matches the same requests as "${first}"`, onKey: key });
        }
      },
    },
  }),
};

