/** Holds a service to its own OpenAPI description: whatever a test asks and gets must be in it. */
import assert from "node:assert/strict";
import { compileSchema, parseJson } from "@apiward/engine";

type Json = any;
export interface Exchange {
  readonly method: string;
  /** Path and query. */
  readonly target: string;
  readonly request?: { readonly type: string; readonly body: string };
  readonly status: number;
  readonly type: string | null;
  readonly body: string;
}

export function contractOf(doc: Json) {
  const templates = Object.keys(doc.paths).map((path) => ({ path, parts: path.split("/") }));
  const matches = (parts: readonly string[], path: string) => {
    const given = path.split("/");
    return given.length === parts.length && parts.every((p, i) => (p.startsWith("{") ? given[i] !== "" : p === given[i]));
  };
  const missing = new Set<string>(Object.entries<Json>(doc.paths).flatMap(([path, item]) => Object.keys(item).map((m) => `${m.toUpperCase()} ${path}`)));
  const deref = (x: Json): Json => (x?.$ref === undefined ? x : deref(x.$ref.split("/").slice(1).reduce((at: Json, key: string) => at[key], doc)));
  const compiled = new Map<string, ReturnType<typeof compileSchema>>();

  const fits = (schema: Json, text: string, what: string) => {
    const key = JSON.stringify(schema);
    if (!compiled.has(key)) compiled.set(key, compileSchema({ allOf: [schema], components: doc.components } as never, { dialect: "2020-12", baseUri: "mem:///s" }));
    const errors = compiled.get(key)!.validate(parseJson(text, "mem:///v.json").doc!.root);
    assert.deepEqual(errors.map((e) => `/${e.instancePointer.join("/")}: ${e.message}`), [], `${what} doesn't fit the contract`);
  };

  /** A schema with everything that it is made of. */
  const parts = (schema: Json): Json[] => {
    const s = deref(schema);
    return s === undefined ? [] : [s, ...["allOf", "oneOf", "anyOf"].flatMap((k) => (s[k] ?? []).flatMap(parts))];
  };
  /** Fields that the contract doesn't name. A schema alone allows them. */
  const unknown = (value: Json, schemas: Json[], at = ""): string[] => {
    if (Array.isArray(value)) {
      const items = schemas.filter((s) => s.items !== undefined).flatMap((s) => parts(s.items));
      return value.flatMap((v, i) => unknown(v, items, `${at}/${i}`));
    }
    if (value === null || typeof value !== "object" || !schemas.some((s) => s.properties !== undefined)) return [];
    const others = schemas.filter((s) => typeof s.additionalProperties === "object" || s.additionalProperties === true);
    return Object.entries(value).flatMap(([k, v]) => {
      const named = schemas.filter((s) => Object.hasOwn(s.properties ?? {}, k)).flatMap((s) => parts(s.properties[k]));
      if (named.length > 0) return unknown(v, named, `${at}/${k}`);
      return others.length > 0 ? [] : [`${at}/${k}`];
    });
  };

  return {
    check({ method, target, request, status, type, body }: Exchange): void {
      const [path = "", query = ""] = target.split("?");
      const what = `${method} ${path} ${status}`;
      const at = templates.find((t) => t.path === path) ?? templates.find((t) => matches(t.parts, path));
      const operation = at === undefined ? undefined : doc.paths[at.path][(method === "HEAD" ? "GET" : method).toLowerCase()];
      if (operation === undefined) {
        assert.ok(status >= 400 && status < 500, `${what}: the service has this, and its contract doesn't`);
        return;
      }
      const response = deref(operation.responses[status]);
      assert.ok(response !== undefined, `${what}: the contract doesn't have this status`);
      const media = type?.split(";")[0];
      if (response.content === undefined) assert.equal(body, "", `${what}: the contract has no body here`);
      else {
        const schema = response.content[media ?? ""]?.schema;
        assert.ok(schema !== undefined, `${what}: the contract doesn't have ${media}`);
        if (method !== "HEAD") {
          const value = /[/+]json$/.test(media ?? "") ? body : JSON.stringify(body); // a text is itself the value
          fits(schema, value, what);
          assert.deepEqual(unknown(JSON.parse(value), parts(schema)), [], `${what}: fields that the contract doesn't have`);
        }
      }
      if (status >= 300) return;
      missing.delete(`${method} ${at!.path}`);
      // What the service accepts is in the contract too
      const parameters = (operation.parameters ?? []).map(deref).filter((p: Json) => p.in === "query").map((p: Json) => p.name);
      assert.deepEqual([...new URLSearchParams(query).keys()].filter((k) => !parameters.includes(k)), [], `${what}: query parameters that the contract doesn't have`);
      const sent = request === undefined ? undefined : operation.requestBody?.content[request.type];
      if (request !== undefined && request.type !== "") assert.ok(sent !== undefined, `${what}: the contract doesn't take ${request.type}`);
      if (request?.type === "application/json") fits(sent.schema, request.body, `The request of ${what}`);
    },
    /** Operations that no test has used with success: they may not exist. */
    unused: () => [...missing],
  };
}
