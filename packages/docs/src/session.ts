/** The documentation and the mocks of loaded descriptions. No server: each request is answered here. */
import { collectionOf, type CollectionFile, type CollectionKind } from "./collection.ts";
import { at, decodePointer, markOf, positionAt, type ApiDocs, type ApiGraph, type ApiMock, type DocsOverview, type FormatPack, type MockAnswer, type MockBody, type MockField, type MockForm, type MockPart, type MockRequest } from "@apiward/engine";

export interface MockedApi {
  readonly id: string;
  /** Why there is no mock. */
  readonly problem?: string;
  readonly base: string;
  readonly operations: readonly { readonly method: string; readonly path: string; readonly about?: string }[];
}

export interface DocumentedApi {
  readonly id: string;
  /** Why it can't be shown. */
  readonly problem?: string;
  readonly overview?: DocsOverview;
}

export interface MockSend {
  readonly api: string;
  readonly operation: number;
  readonly fields: readonly Pick<MockField, "in" | "name" | "value">[];
  readonly body?: MockBody;
  readonly prefer: { readonly code?: number; readonly example?: string; /** Make up data, also if there is an example. Each number gives other data. */ readonly made?: number };
}

export interface Mistake {
  readonly path: string;
  readonly pointer: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
}

export interface MockSent {
  /** `/v1/pets?limit=3` */
  readonly url: string;
  /** The same request, for other tools. */
  readonly request: { readonly target: string; readonly headers: Readonly<Record<string, string>>; readonly body: string; readonly parts?: readonly MockPart[]; readonly missing?: string };
  readonly answer: Pick<MockAnswer, "status" | "headers" | "body" | "reason" | "issues" | "warnings" | "source" | "unchecked">;
  /** The place in the description that has to be corrected first. */
  readonly mistake?: Mistake;
  /** What to set `made` to for data that is not the same as this. Without it, there is none. */
  readonly next?: number;
  /** This is made up, and without `made` there would be an example. */
  readonly given: boolean;
}

/** What the request form asks, here or in a worker. */
export interface MockAsk {
  (what: { readonly list: true }): Promise<{ readonly apis?: readonly MockedApi[]; readonly error?: string }>;
  (what: { readonly form: { readonly api: string; readonly operation: number } }): Promise<{ readonly form?: MockForm; readonly error?: string }>;
  (what: { readonly request: MockSend }): Promise<{ readonly request?: MockSent["request"]; readonly error?: string }>;
  (what: { readonly send: MockSend }): Promise<{ readonly sent?: MockSent; readonly error?: string }>;
}

export interface SessionApi {
  readonly id: string;
  readonly pack: Pick<FormatPack, "version" | "supports" | "misspelledVersion" | "mock" | "docs">;
  readonly graph: ApiGraph;
}

export interface Session {
  /** The mocks. */
  readonly apis: readonly MockedApi[];
  /** Made when it is first asked for. */
  docs(): readonly DocumentedApi[];
  api(id: string): ApiDocs | undefined;
  /** The operation that is written at a line, or the first one of the path there. */
  at(path: string, line: number): { readonly api: string; readonly operation: string } | undefined;
  form(api: string, operation: number): MockForm | undefined;
  /** The operations as a file for another tool. */
  collection(api: string, kind: CollectionKind): CollectionFile | undefined;
  /** What would be sent. */
  request(what: MockSend): MockSent["request"] | undefined;
  send(what: MockSend): MockSent | undefined;
}

/** A 500 can also be what was asked for. */
export const works = (answer: Pick<MockAnswer, "source" | "issues">): boolean => answer.source !== undefined && answer.issues === undefined;

const sentOf = ({ path, query, headers, body, parts, missing }: MockRequest): MockSent["request"] => ({
  target: `${path}${query === "" ? "" : `?${query}`}`,
  headers: Object.fromEntries(Object.entries(headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))),
  body,
  ...(parts !== undefined ? { parts } : {}),
  ...(missing !== undefined ? { missing } : {}),
});

/** Some schemas allow only a few values, which come again. */
const TRIES = [1, 2, 3, 4, 5, 6, 7, 8];

/** `pathOf` gives the name that people know a file by. */
export function openSession(apis: readonly SessionApi[], pathOf: (uri: string) => string): Session {
  const mocks = new Map<string, ApiMock>();
  const graphs = new Map<string, ApiGraph>();
  const makers = new Map<string, () => ApiDocs>();
  const made = new Map<string, ApiDocs>();
  const out: MockedApi[] = [];
  for (const { id, pack, graph } of apis) {
    if (pack.mock === undefined) continue;
    const no = (problem: string) => out.push({ id, problem, base: "", operations: [] });
    const version = pack.version(graph);
    if (graph.diagnostics.some((d) => (d.severity ?? "error") === "error") || version === undefined) no("The description can't be read. The problems say why.");
    else if (!pack.supports(version)) no(pack.misspelledVersion?.(graph, version)?.message ?? `OpenAPI ${version} is not supported yet`);
    else {
      const mock = pack.mock(graph, version, { seed: 1, invalidStatus: 422 });
      mocks.set(id, mock);
      graphs.set(id, graph);
      if (pack.docs !== undefined) makers.set(id, () => (pack.docs as NonNullable<FormatPack["docs"]>)(graph, version));
      out.push({ id, base: mock.bases[0] ?? "", operations: mock.operations.map(({ method, path, about }) => ({ method, path, ...(about !== undefined ? { about } : {}) })) });
    }
  }
  const docsOf = (id: string): ApiDocs | undefined => {
    const known = made.get(id) ?? makers.get(id)?.();
    if (known !== undefined) made.set(id, known);
    return known;
  };
  return {
    apis: out,
    docs: () => out.map(({ id, problem }) => {
      const overview = docsOf(id)?.overview();
      return { id, ...(problem !== undefined ? { problem } : {}), ...(overview !== undefined ? { overview } : {}) };
    }),
    api: docsOf,
    at(path, line) {
      for (const level of [0, 1, 2]) {
        let best: { api: string; operation: string; line: number } | undefined;
        for (const [id, graph] of graphs) {
          const docs = docsOf(id);
          docs?.overview().operations.forEach(({ method, path: name }, i) => {
            const place = docs.writtenAt(i)[level];
            const doc = place && graph.documents.get(place.uri);
            if (place === undefined || doc === undefined || pathOf(doc.uri) !== path) return;
            const start = markOf(doc, place.pointer).start.line;
            const node = at(doc.root, place.pointer);
            // The last one that starts before the line: an end can be on the line where the next one starts
            if (node === undefined || start > line || positionAt(doc, node.range.end).line < line || start <= (best?.line ?? 0)) return;
            best = { api: id, operation: `${method} ${name}`, line: start };
          });
        }
        if (best !== undefined) return { api: best.api, operation: best.operation };
      }
      return undefined;
    },
    collection(api, kind) {
      const [docs, mock] = [docsOf(api), mocks.get(api)];
      return docs === undefined || mock === undefined ? undefined : collectionOf(kind, docs, mock);
    },
    form: (api, operation) => mocks.get(api)?.operations[operation]?.form(),
    request({ api, operation, fields, body }) {
      const made = mocks.get(api)?.operations[operation]?.request(fields, body);
      return made && sentOf(made);
    },
    send({ api, operation, fields, body, prefer }) {
      const mock = mocks.get(api);
      const chosen = mock?.operations[operation];
      if (mock === undefined || chosen === undefined) return undefined;
      const request = chosen.request(fields, body);
      const found = mock.find(chosen.method, request.path, chosen);
      const ask = (made: number | undefined): MockAnswer => {
        // In the query, because names of examples can have commas
        const wants = [...(prefer.code !== undefined ? [`__code=${prefer.code}`] : []), ...(prefer.example !== undefined ? [`__example=${encodeURIComponent(prefer.example)}`] : []), ...(made !== undefined ? ["__dynamic=true", `__seed=${made}`] : [])];
        return found !== undefined && "answer" in found
          ? found.answer({ ...request, query: [...(request.query === "" ? [] : [request.query]), ...wants].join("&") })
          : { status: 404, headers: {}, body: "", reason: "the API has no such path. A value in the path can't be empty" };
      };
      const { mistake, ...answer } = ask(prefer.made);
      const next = answer.source === undefined ? undefined : TRIES.map((n) => (prefer.made ?? 1) + n).find((made) => {
        const other = ask(made);
        return other.source === "generated" && works(other) && other.body !== answer.body;
      });
      const usual = prefer.made === undefined ? undefined : ask(undefined);
      const given = usual !== undefined && works(usual) && usual.source !== "generated";
      const sent = sentOf(request);
      return { url: `${mock.bases[0] ?? ""}${sent.target}`, request: sent, answer, ...placeOf(graphs.get(api), mistake, pathOf), ...(next !== undefined ? { next } : {}), given };
    },
  };
}

function placeOf(graph: ApiGraph | undefined, mistake: string | undefined, pathOf: (uri: string) => string): { mistake?: Mistake } {
  const at = mistake?.indexOf("#") ?? -1;
  if (graph === undefined || mistake === undefined || at === -1) return {};
  const pointer = mistake.slice(at + 1);
  const doc = graph.documents.get(mistake.slice(0, at));
  if (doc === undefined) return {};
  const { start, end } = markOf(doc, decodePointer(pointer) ?? []);
  return { mistake: { path: pathOf(doc.uri), pointer, line: start.line, column: start.column, endLine: end.line } };
}
