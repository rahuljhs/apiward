/** Answers requests as an OpenAPI description says (ADR 0008). */
import { Effort, type Like, type MockIssue, type Schemas, type ApiGraph, type ApiMock, type MockAnswer, type MockForm, type MockListing, type MockOperation, type MockOptions, type MockRequest } from "@apiward/engine";
import type { Family } from "../types.ts";
import { HTTP_METHODS } from "../types.ts";
import { FormOf } from "./form.ts";
import { Places, serverUrl, step, text, type Place } from "./place.ts";
import { RequestCheck, type Found } from "./request.ts";
import { problem, Responses, wantedBy } from "./response.ts";
import { decoded, match, template } from "./route.ts";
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
        const answer: MockOperation["answer"] = (request) => (chosen ?? (same.length === 1 ? operation : bestOf(same, request, hit.values, places.schemas))).answer(request, hit.values);
        return { label: operation.label, answer } satisfies MockOperation;
      }
      const allow = new Set(found.flatMap((f) => [...f.target.keys()]));
      if (allow.has("GET")) allow.add("HEAD");
      return { allow: [...allow].sort() };
    },
  };
}

interface Checked {
  readonly check: RequestCheck;
}

/** Of larger or deeper bodies, an answer takes nothing over. With its indentation, it would be many times as large. */
const LONGEST_LIKE = 100_000;
const DEEPEST_LIKE = 40;

function isDeep(value: unknown): boolean {
  let level = [value];
  for (let depth = 0; depth <= DEEPEST_LIKE; depth++) {
    level = level.flatMap((v) => (typeof v === "object" && v !== null ? Object.values(v) : []));
    if (level.length === 0) return false;
  }
  return true;
}
const MOST_ISSUES = 20;

/** For the form of one operation. */
const FORM_STEPS = 5_000_000;

/** Bodies can be large, so only a few operations look at them. */
const MOST_BODIES = 10;
/** To choose an operation, before the request is checked. Each gets a part, so that a slow one leaves enough for the others. */
const CHOICE_STEPS = 20_000_000;

export function bestOf<O extends Checked>(operations: readonly O[], request: MockRequest, path: ReadonlyMap<string, string>, schemas: Schemas): O {
  const steps = new Effort(CHOICE_STEPS);
  const within = (check: () => Found) => steps.part(CHOICE_STEPS / MOST_BODIES, (effort) => schemas.together(check, effort));
  const likely = fitting(operations, (o) => within(() => o.check.inParameters(request, path)));
  const [first = operations[0] as O] = likely;
  if (likely.length < 2 || request.body === "") return first;
  return fitting(likely.slice(0, MOST_BODIES), (o) => within(() => o.check.all(request, path)))[0] ?? first;
}

/** Without those that the request is wrong for. Those that can't be checked completely come last. */
function fitting<O>(operations: readonly O[], check: (o: O) => Found): O[] {
  const [sure, unsure]: [O[], O[]] = [[], []];
  for (const o of operations) {
    const { issues, unchecked } = check(o);
    if (issues.length === 0) (unchecked.length === 0 ? sure : unsure).push(o);
  }
  return [...sure, ...unsure];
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
  return pathsOfServers(family === "2.0" ? [text(places.root, "basePath") ?? ""] : places.list(places.root, "servers").map((server) => serverUrl(places, server)));
}

export function pathsOfServers(urls: readonly string[]): string[] {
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
  private filled: MockForm | undefined;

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

  get check(): RequestCheck {
    return this.parts.check;
  }

  /** Kept, as all forms share a limit: a collection has that of each operation. */
  form(): MockForm {
    return (this.filled ??= this.places.forms.part(FORM_STEPS, (steps) => this.places.schemas.together(() => this.parts.form.form(this.parts.responses.choices()), steps)));
  }

  request(fields: Parameters<MockListing["request"]>[0], body: Parameters<MockListing["request"]>[1], withPath?: boolean): MockRequest {
    return this.parts.form.request(fields, body, withPath);
  }

  /** What the answer takes over from a request: who orders 7 lamps gets an order of 7 lamps. */
  private likeOf(request: MockRequest, path: ReadonlyMap<string, string>): Like | undefined {
    const { check } = this.parts;
    const members = new Map<string, readonly unknown[]>();
    for (const [name, sent] of path) {
      const parameter = check.parameters.find((p) => p.in === "path" && p.name === name);
      const plain = decoded(sent);
      // The answer can have a number where the path has text
      members.set(name, [...(parameter === undefined ? [] : [check.valueOf(parameter, sent)]), plain, ...(/^-?(?:0|[1-9]\d{0,14})$/.test(plain) ? [Number(plain)] : [])]);
    }
    // `?status=OPEN,DONE` lists orders with one or the other
    const items = new Map([...check.queryOf(request.query)].map(([name, value]) => [name, Array.isArray(value) ? value.slice(0, 1) : [value]]));
    const value = request.body.length > LONGEST_LIKE ? undefined : check.bodyOf(request);
    if (members.size === 0 && items.size === 0 && value === undefined) return undefined;
    return { members, items, ...(value !== undefined && !isDeep(value) ? { value } : {}) };
  }

  answer(request: MockRequest, path: ReadonlyMap<string, string>): MockAnswer {
    const { check, responses } = this.parts;
    const wanted = wantedBy(request);
    if ("status" in wanted) return wanted;
    const { schemas } = this.places;
    let unchecked: readonly string[] = [];
    let warnings: readonly MockIssue[] = [];
    let like: Like | undefined;
    // Who asks for an error gets it, whatever the request is like
    if (wanted.code === undefined || wanted.code < 400) {
      const missing = missingCredentials(this.places, this.place, request);
      if (missing !== undefined) {
        const status = !responses.has(401) && responses.has(403) ? 403 : 401;
        const headers: Record<string, string> = missing.challenge !== undefined && status === 401 ? { "www-authenticate": missing.challenge } : {};
        const reason = `the request has no credentials: ${missing.names.join(" and ")}`;
        const own = responses.has(status) ? schemas.together(() => responses.answer(request, { code: status, dynamic: false }, { anyType: true })) : undefined;
        if (own?.status !== status) return problem(status, "Credentials are missing", reason, { headers });
        return { ...own, headers: { ...headers, ...own.headers }, reason };
      }
      const found = schemas.together(() => check.all(request, path));
      let { issues } = found;
      ({ unchecked } = found);
      const wrong = new Set(issues.map((i) => i.in === "body" ? i.pointer : undefined));
      warnings = check.unknown(request, this.path).filter((w) => w.pointer === undefined || !wrong.has(w.pointer));
      if (this.options.strict === true) [issues, warnings] = [[...issues, ...warnings.map((w) => ({ ...w, severity: "error" as const }))].slice(0, MOST_ISSUES), []];
      if (issues.length > 0) {
        const { invalidStatus } = this.options;
        const title = "The request breaks the contract";
        const reason = `${issues.length} problem${issues.length === 1 ? "" : "s"} in the request for ${this.label}`;
        const own = schemas.together(() => responses.refuse(request, wanted, invalidStatus, { issues, title }));
        const refused = own === undefined ? problem(invalidStatus, title, reason, { issues }) : { ...own, reason, issues };
        const all = [...unchecked, ...(own?.unchecked ?? [])];
        return { ...refused, ...(warnings.length > 0 ? { warnings } : {}), ...(all.length > 0 ? { unchecked: all } : {}) };
      }
      like = schemas.together(() => this.likeOf(request, path));
    }
    // An invalid one was refused above, as a real service does before it does anything
    const made = schemas.together(() => responses.answer(request, wanted, like === undefined ? {} : { like }));
    const all = [...unchecked, ...(made.unchecked ?? [])];
    const answer = { ...made, ...(warnings.length > 0 ? { warnings } : {}), ...(all.length > 0 ? { unchecked: all } : {}) };
    // Nor is an explanation of the mock itself dropped: something has to be corrected first
    if (answer.reason !== undefined || answer.issues !== undefined) return answer;
    const asked = wanted.code !== undefined && wanted.code >= 400; // that wasn't checked
    return wanted.noAnswer === true || (!asked && this.options.drops?.(this) === true) ? { ...answer, dropped: true } : answer;
  }
}
