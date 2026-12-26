/** Compares GraphQL requests over HTTP, and their answers, with a schema. */
import type { ApiGraph, ApiTraffic, Compared, Exchange, TrafficOperation, TrafficOptions, TrafficSite, Unmatched } from "@apiward/engine";
import type { Field } from "../model.ts";
import { DataCheck, readAnswer } from "./answer.ts";
import { Budget, TooLong } from "./budget.ts";
import { accepted, checkRequest, parameters, readRequest } from "./request.ts";
import { Schema } from "./schema.ts";

/** Also below another path, as in `/api/graphql`. */
const USUAL = "/graphql";

export function trafficGraphql(graph: ApiGraph, { endpoint }: TrafficOptions = {}): ApiTraffic {
  const schema = new Schema(graph);
  const operations = new Map<Field, TrafficOperation>();
  for (const kind of ["query", "mutation"]) {
    const root = schema.root(kind);
    for (const f of root?.fields.values() ?? []) operations.set(f, { label: `${root?.name}.${f.name}`, place: schema.at(f.loc), answers: [] });
  }
  return {
    operations: [...operations.values()],
    sites: [siteOf(schema, operations, endpoint)],
    paths: schema.home,
    problems: schema.root("query") === undefined && graph.entry !== undefined ? [{ uri: graph.entry.uri, message: "the schema has no type for queries, so they can't be compared; are all of its files there?" }] : [],
    ...(endpoint === undefined ? { guessed: USUAL } : {}),
  };
}

/** An address, or only a path. The origin is without the usual port. */
function partsOf(endpoint: string): { readonly origin: string | undefined; readonly path: string } {
  const scheme = /^https?:\/\//i.exec(endpoint)?.[0].toLowerCase();
  if (scheme === undefined) return { origin: undefined, path: endpoint };
  const slash = endpoint.indexOf("/", scheme.length);
  const end = slash === -1 ? endpoint.length : slash;
  const origin = endpoint.slice(0, end).toLowerCase();
  const usual = scheme === "https://" ? ":443" : ":80";
  return { origin: origin.endsWith(usual) ? origin.slice(0, -usual.length) : origin, path: endpoint.slice(end) };
}

function siteOf(schema: Schema, operations: ReadonlyMap<Field, TrafficOperation>, endpoint: string | undefined): TrafficSite {
  const budget = new Budget();
  const { origin, path } = partsOf(endpoint ?? "");
  const bare = path.replace(/\/$/, "");
  const same = (a: string, b: string) => a === b || a === `${b}/`;
  return {
    bases: [bare],
    origins: origin === undefined ? [] : [origin],
    takes(exchange, below, named) {
      const { method, query, answerHeaders } = exchange;
      // A page to try queries is often at the same address, and WebSockets are opened there
      if (method === "GET") {
        const asked = parameters(query);
        if (!(asked.has("query") || asked.has("extensions")) || /^text\/html/i.test(answerHeaders["content-type"] ?? "")) return 0;
      } else if (method !== "POST") return 0;
      if (endpoint !== undefined && same(exchange.path, bare)) return 4;
      if (endpoint !== undefined && same(below, bare)) return 3;
      if (named && below === "/") return 2;
      return endpoint === undefined && (below.endsWith(USUAL) || below.endsWith(`${USUAL}/`)) ? 1 : 0;
    },
    compare: (exchange) => compare(schema, operations, budget, exchange),
  };
}

/** Without a deviation, only data of an operation shows that the API does what the schema says: a token that has expired gives an error for each request. */
const emptyOf = (done: boolean, { operations, deviations }: Pick<Compared, "operations" | "deviations">): Pick<Compared, "empty"> =>
  deviations.length > 0 || (done && operations.length > 0) ? {} : { empty: done ? "answers without an operation of the contract" : "answers that have errors and no data" };

function compare(schema: Schema, operations: ReadonlyMap<Field, TrafficOperation>, budget: Budget, exchange: Exchange): Compared | Unmatched {
  budget.start(exchange.query.length + (exchange.body?.length ?? 0) + (exchange.answerBody?.length ?? 0));
  const { status } = exchange;
  const result = { operations: [], refused: false, deviations: [], unchecked: [] };
  try {
    const asked = readRequest(exchange, budget);
    if ("skipped" in asked) return { ...result, unchecked: [asked.skipped], skipped: true, unsure: true };
    const answer = readAnswer(exchange, budget, schema.home);
    /** Nobody knows whether the API did what was asked, unless it refused it. */
    const open = (isWrong: boolean): Compared | undefined => (answer.unchecked === undefined ? undefined : { ...result, refused: isWrong && status >= 400 && status < 500, unchecked: [answer.unchecked], skipped: true });
    const { data } = answer;
    // Without data, nothing was done. A server can also answer with null for each of them
    const done = data !== undefined && !(answer.failed && Object.values(data).every((v) => v === null));
    const { failed } = answer;
    if ("wrong" in asked) {
      const unknown = open(true);
      if (unknown !== undefined) return { ...unknown, unsure: true };
      const wrong = { ...accepted(asked.wrong, schema.home), detail: `${asked.detail ?? ""}; it answered ${status}` };
      const deviations = [...(done ? [wrong] : []), ...answer.deviations];
      return { ...result, unsure: true, refused: failed && !done, failed, deviations, ...emptyOf(done, { operations: [], deviations }) };
    }
    const checked = checkRequest(schema, budget, asked);
    const unknown = open(checked.deviations.length > 0);
    if (unknown !== undefined) return checked.foreign ? { path: exchange.path, unknown } : { ...unknown, unsure: !checked.known };
    const wrong = done ? checked.deviations.map((d) => ({ ...d, detail: `; it answered ${status}` })) : [];
    const root = schema.root(asked.operation.type);
    const check = new DataCheck(schema, budget, asked);
    if (data !== undefined && root !== undefined) check.run(data, root, asked.operation.selections, answer.errors);
    const compared: Compared = {
      operations: [...check.answered].flatMap((f) => operations.get(f) ?? []),
      refused: checked.deviations.length > 0 && failed && !done,
      failed,
      unsure: !checked.known,
      deviations: [...wrong, ...answer.deviations, ...check.deviations],
      unchecked: [...check.unchecked],
    };
    // Another API at the same path, as in the recording of a browser, or one with more than the schema
    return checked.foreign ? { path: exchange.path, unknown: { ...compared, deviations: done ? compared.deviations : [] } } : { ...compared, ...emptyOf(done, compared) };
  } catch (err) {
    if (!(err instanceof TooLong)) throw err;
    return { ...result, unchecked: ["requests that take too long to compare"], skipped: true, unsure: true };
  }
}
