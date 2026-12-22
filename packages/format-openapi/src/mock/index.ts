/** Answers requests as an OpenAPI description says (ADR 0008). */
import type { ApiGraph, ApiMock, MockAnswer, MockOperation, MockOptions, MockRequest } from "@apiward/engine";
import type { Family } from "../types.ts";
import { HTTP_METHODS } from "../types.ts";
import { Places, step, text, type Place } from "./place.ts";
import { RequestCheck } from "./request.ts";
import { problem, Responses, wantedBy } from "./response.ts";
import { match, template } from "./route.ts";
import { missingCredentials, unknownSchemes } from "./security.ts";

export function mockOpenApi(graph: ApiGraph, family: Family, options: MockOptions): ApiMock {
  const places = new Places(graph, family);
  const unknown = new Set(unknownSchemes(places, places.root));
  const paths = places.entries(places.root, "paths").flatMap(([path, item]) => {
    if (!path.startsWith("/")) return [];
    const operations = new Map<string, Operation>();
    for (const [method, place] of operationsIn(places, item, family)) {
      for (const name of unknownSchemes(places, place)) unknown.add(name);
      operations.set(method, new Operation(`${method} ${path}`, places, family, item, place, options));
    }
    return operations.size === 0 ? [] : [template(path, operations)];
  });
  return {
    operations: paths.reduce((n, p) => n + p.target.size, 0),
    bases: basesOf(places, family),
    problems: [...places.lost(), ...[...unknown].map((name) => ({ uri: places.root.uri, message: `there is no security scheme ${JSON.stringify(name)}, so the mock doesn't ask for it` }))],
    find(method, path) {
      const found = match(paths, path);
      if (found.length === 0) return undefined;
      for (const m of method === "HEAD" ? ["HEAD", "GET"] : [method]) {
        const hit = found.find((f) => f.target.has(m));
        const operation = hit?.target.get(m);
        if (hit !== undefined && operation !== undefined) return { label: operation.label, answer: (request) => operation.answer(request, hit.values) } satisfies MockOperation;
      }
      const allow = new Set(found.flatMap((f) => [...f.target.keys()]));
      if (allow.has("GET")) allow.add("HEAD");
      return { allow: [...allow].sort() };
    },
  };
}

function operationsIn(places: Places, item: Place, family: Family): (readonly [string, Place])[] {
  const methods = family === "3.2" ? [...HTTP_METHODS, "query"] : HTTP_METHODS;
  const more = family === "3.2" ? places.entries(item, "additionalOperations").filter(([method]) => /^[\w!#$%&'*+.^`|~-]+$/.test(method)) : [];
  return [...methods.flatMap((m) => {
    const place = step(item, m);
    return place === undefined ? [] : [[m.toUpperCase(), place] as const];
  }), ...more];
}

/** The paths of the servers. Those of single paths and operations don't count. */
function basesOf(places: Places, family: Family): string[] {
  const urls = family === "2.0" ? [text(places.root, "basePath") ?? ""] : places.list(places.root, "servers").map((server) => {
    let url = text(server, "url") ?? "";
    for (const [name, variable] of places.entries(server, "variables")) url = url.replaceAll(`{${name}}`, () => text(variable, "default") ?? "");
    return url;
  });
  const bases = urls.map((url) => {
    const start = /^[a-z][a-z\d+.-]{0,30}:\/\//i.exec(url)?.[0].length ?? (url.startsWith("//") ? 2 : 0);
    const rest = url.slice(start).split(/[?#]/, 1)[0] as string;
    const path = start === 0 ? rest : rest.includes("/") ? rest.slice(rest.indexOf("/")) : "";
    const parts = path.split("/").filter((p) => p !== "" && p !== "." && p !== "..");
    return parts.map((p) => `/${p}`).join("");
  });
  return bases.length === 0 ? [""] : [...new Set(bases)];
}

class Operation {
  readonly label: string;
  private readonly places: Places;
  private readonly place: Place;
  private readonly options: MockOptions;
  private readonly make: () => { readonly check: RequestCheck; readonly responses: Responses };
  private parts: { readonly check: RequestCheck; readonly responses: Responses } | undefined;

  constructor(label: string, places: Places, family: Family, item: Place, place: Place, options: MockOptions) {
    this.label = label;
    this.places = places;
    this.place = place;
    this.options = options;
    // When it is first used: an API can have thousands of operations
    this.make = () => ({ check: new RequestCheck(places, family, item, place), responses: new Responses(places, family, place, options.seed) });
  }

  answer(request: MockRequest, path: ReadonlyMap<string, string>): MockAnswer {
    const { check, responses } = (this.parts ??= this.make());
    const wanted = wantedBy(request);
    if ("status" in wanted) return wanted;
    // Who asks for an error gets it, whatever the request is like
    if (wanted.code === undefined || wanted.code < 400) {
      const missing = missingCredentials(this.places, this.place, request);
      if (missing !== undefined) {
        const status = !responses.has(401) && responses.has(403) ? 403 : 401;
        const headers: Record<string, string> = missing.challenge !== undefined && status === 401 ? { "www-authenticate": missing.challenge } : {};
        const reason = `the request has no credentials: ${missing.names.join(" and ")}`;
        const own = responses.has(status) ? responses.answer(request, { code: status, dynamic: false }) : undefined;
        if (own?.status !== status) return problem(status, "Credentials are missing", reason, { headers });
        return { ...own, headers: { ...headers, ...own.headers }, reason };
      }
      const issues = check.issues(request, path);
      if (issues.length > 0) return problem(this.options.invalidStatus, "The request breaks the contract", `${issues.length} problem${issues.length === 1 ? "" : "s"} in the request for ${this.label}`, { issues });
    }
    return responses.answer(request, wanted);
  }
}
