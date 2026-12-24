/** Answers requests as an OpenAPI description says (ADR 0008). */
import type { ApiGraph, ApiMock, MockAnswer, MockForm, MockListing, MockOperation, MockOptions, MockRequest } from "@apiward/engine";
import type { Family } from "../types.ts";
import { HTTP_METHODS } from "../types.ts";
import { FormOf } from "./form.ts";
import { Places, serverUrl, step, text, type Place } from "./place.ts";
import { RequestCheck } from "./request.ts";
import { problem, Responses, wantedBy } from "./response.ts";
import { match, template } from "./route.ts";
import { missingCredentials, unknownSchemes } from "./security.ts";

export function mockOpenApi(graph: ApiGraph, family: Family, options: MockOptions): ApiMock {
  const places = new Places(graph, family);
  const unknown = new Set(unknownSchemes(places, places.root));
  const paths = pathsIn(places, family).flatMap(({ path, item, operations: found }) => {
    const operations = new Map<string, Operation>();
    for (const [method, place] of found) {
      for (const name of unknownSchemes(places, place)) unknown.add(name);
      operations.set(method, new Operation(method, path, places, family, item, place, options));
    }
    return operations.size === 0 ? [] : [template(path, operations)];
  });
  return {
    operations: paths.flatMap((p) => [...p.target.values()]),
    bases: basesOf(places, family),
    problems: [...places.lost(), ...[...unknown].map((name) => ({ uri: places.root.uri, message: `there is no security scheme ${JSON.stringify(name)}, so the mock doesn't ask for it` }))],
    find(method, path, meant) {
      const found = match(paths, path);
      if (found.length === 0) return undefined;
      for (const m of method === "HEAD" ? ["HEAD", "GET"] : [method]) {
        const hit = found.find((f) => f.target.has(m));
        const operation = hit?.target.get(m);
        if (hit === undefined || operation === undefined) continue;
        // Paths of AWS differ only after a "#": the request that fits tells which one it is
        const same = found.flatMap((f) => (withoutMark(f.target.get(m)?.path) === withoutMark(operation.path) ? (f.target.get(m) ?? []) : []));
        const chosen = same.find((o) => o === meant);
        const answer: MockOperation["answer"] = (request) => (chosen ?? (same.length === 1 ? operation : bestOf(same, request, hit.values))).answer(request, hit.values);
        return { label: operation.label, answer } satisfies MockOperation;
      }
      const allow = new Set(found.flatMap((f) => [...f.target.keys()]));
      if (allow.has("GET")) allow.add("HEAD");
      return { allow: [...allow].sort() };
    },
  };
}

/** Bodies can be large, so only a few operations look at them. */
const MOST_BODIES = 10;

function bestOf(operations: readonly Operation[], request: MockRequest, path: ReadonlyMap<string, string>): Operation {
  const likely = operations.filter((o) => o.takes(request, path));
  const [first = operations[0] as Operation] = likely;
  if (likely.length < 2 || request.body === "") return first;
  return likely.slice(0, MOST_BODIES).find((o) => o.fits(request, path)) ?? first;
}

const withoutMark = (path: string | undefined) => path?.split(/[?#]/, 1)[0];

/** The operations that can be called. The documentation has them in the same order. */
export function pathsIn(places: Places, family: Family): { readonly path: string; readonly item: Place; readonly operations: readonly (readonly [string, Place])[] }[] {
  return places.entries(places.root, "paths").flatMap(([path, item]) => (path.startsWith("/") ? [{ path, item, operations: [...new Map(operationsIn(places, item, family))] }] : []));
}

export function operationsIn(places: Places, item: Place, family: Family): (readonly [string, Place])[] {
  const methods = family === "3.2" ? [...HTTP_METHODS, "query"] : HTTP_METHODS;
  const more = family === "3.2" ? places.entries(item, "additionalOperations").filter(([method]) => /^[\w!#$%&'*+.^`|~-]+$/.test(method)) : [];
  return [...methods.flatMap((m) => {
    const place = step(item, m);
    return place === undefined ? [] : [[m.toUpperCase(), place] as const];
  }), ...more];
}

/** The paths of the servers. Those of single paths and operations don't count. */
function basesOf(places: Places, family: Family): string[] {
  const urls = family === "2.0" ? [text(places.root, "basePath") ?? ""] : places.list(places.root, "servers").map((server) => serverUrl(places, server));
  const bases = urls.map((url) => {
    const start = /^[a-z][a-z\d+.-]{0,30}:\/\//i.exec(url)?.[0].length ?? (url.startsWith("//") ? 2 : 0);
    const rest = url.slice(start).split(/[?#]/, 1)[0] as string;
    const path = start === 0 ? rest : rest.includes("/") ? rest.slice(rest.indexOf("/")) : "";
    const parts = path.split("/").filter((p) => p !== "" && p !== "." && p !== "..");
    return parts.map((p) => `/${p}`).join("");
  });
  return bases.length === 0 ? [""] : [...new Set(bases)];
}

interface Parts {
  readonly check: RequestCheck;
  readonly responses: Responses;
  readonly form: FormOf;
}

class Operation implements MockListing {
  readonly label: string;
  readonly id?: string;
  readonly method: string;
  readonly path: string;
  readonly about?: string;
  private readonly places: Places;
  private readonly place: Place;
  private readonly options: MockOptions;
  private readonly make: () => Parts;
  private made: Parts | undefined;

  constructor(method: string, path: string, places: Places, family: Family, item: Place, place: Place, options: MockOptions) {
    this.method = method;
    this.path = path;
    this.label = `${method} ${path}`;
    const id = text(place, "operationId");
    if (id !== undefined) this.id = id;
    const about = text(place, "summary");
    if (about !== undefined) this.about = about;
    this.places = places;
    this.place = place;
    this.options = options;
    // When it is first used: an API can have thousands of operations
    this.make = () => {
      const check = new RequestCheck(places, family, item, place);
      return { check, responses: new Responses(places, family, place, options.seed), form: new FormOf(places, family, path, place, check, options.seed) };
    };
  }

  private get parts(): Parts {
    return (this.made ??= this.make());
  }

  /** Whether the parameters are right. */
  takes(request: MockRequest, path: ReadonlyMap<string, string>): boolean {
    return this.parts.check.parameterIssues(request, path).length === 0;
  }

  fits(request: MockRequest, path: ReadonlyMap<string, string>): boolean {
    return this.parts.check.issues(request, path).length === 0;
  }

  form(): MockForm {
    return this.parts.form.form(this.parts.responses.choices());
  }

  request(fields: Parameters<MockListing["request"]>[0], body: Parameters<MockListing["request"]>[1], withPath?: boolean): MockRequest {
    return this.parts.form.request(fields, body, withPath);
  }

  answer(request: MockRequest, path: ReadonlyMap<string, string>): MockAnswer {
    const { check, responses } = this.parts;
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
    // An invalid one was refused above, as a real service does before it does anything
    const answer = responses.answer(request, wanted);
    // Nor is an explanation of the mock itself dropped: something has to be corrected first
    if (answer.reason !== undefined || answer.issues !== undefined) return answer;
    const asked = wanted.code !== undefined && wanted.code >= 400; // that wasn't checked
    return wanted.noAnswer === true || (!asked && this.options.drops?.(this) === true) ? { ...answer, dropped: true } : answer;
  }
}
