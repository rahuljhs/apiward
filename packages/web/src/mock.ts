/** The playground's mocks: no server, each request is answered in the worker. */
import { decodePointer, markOf, type ApiGraph, type ApiMock, type FormatPack, type MockAnswer, type MockBody, type MockField, type MockForm } from "@apiward/engine";
import { hostFor, pathOf, uriOf, type ApiSummary, type RunInput } from "./run.ts";

export interface MockedApi {
  readonly id: string;
  /** Why there is no mock. */
  readonly problem?: string;
  readonly base: string;
  readonly operations: readonly { readonly method: string; readonly path: string; readonly about?: string }[];
}

/** A 500 can also be what was asked for. */
const works = (answer: MockAnswer) => answer.source !== undefined && answer.issues === undefined;

/** Some schemas allow only a few values, which come again. */
const TRIES = [1, 2, 3, 4, 5, 6, 7, 8];

export interface Mocks {
  readonly apis: readonly MockedApi[];
  form(api: string, operation: number): MockForm | undefined;
  send(what: MockSend): MockSent | undefined;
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
  readonly answer: Pick<MockAnswer, "status" | "headers" | "body" | "reason" | "issues" | "source">;
  /** The place in the description that has to be corrected first. */
  readonly mistake?: Mistake;
  /** What to set `made` to for data that is not the same as this. Without it, there is none. */
  readonly next?: number;
  /** This is made up, and without `made` there would be an example. */
  readonly given: boolean;
}

/** Mocks of the APIs that were checked. `fetched` are the files that the check has already loaded. */
export async function prepareMocks(input: RunInput, apis: readonly ApiSummary[], packs: readonly FormatPack[], fetched: Readonly<Record<string, string>> = {}): Promise<Mocks> {
  const { host } = hostFor({ ...input, fetch: async (url) => {
    const text = fetched[url];
    if (text === undefined) throw new Error("not loaded"); // the check has said why
    return { ok: true, status: 200, text: async () => text };
  } });
  const mocks = new Map<string, ApiMock>();
  const graphs = new Map<string, ApiGraph>();
  const out: MockedApi[] = [];
  for (const { id, format, entry } of apis) {
    const pack = packs.find((p) => p.id === format);
    if (pack?.mock === undefined || entry === undefined) continue;
    const no = (problem: string) => out.push({ id, problem, base: "", operations: [] });
    const graph = await pack.assemble(input.url === undefined ? uriOf(entry) : entry, host);
    const version = pack.version(graph);
    if (graph.diagnostics.some((d) => (d.severity ?? "error") === "error") || version === undefined) no("The description can't be read. The problems say why.");
    else if (!pack.supports(version)) no(pack.misspelledVersion?.(graph, version)?.message ?? `OpenAPI ${version} is not supported yet`);
    else {
      const mock = pack.mock(graph, version, { seed: 1, invalidStatus: 422 });
      mocks.set(id, mock);
      graphs.set(id, graph);
      out.push({ id, base: mock.bases[0] ?? "", operations: mock.operations.map(({ method, path, about }) => ({ method, path, ...(about !== undefined ? { about } : {}) })) });
    }
  }
  return {
    apis: out,
    form: (api, operation) => mocks.get(api)?.operations[operation]?.form(),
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
      return { url: `${mock.bases[0] ?? ""}${request.path}${request.query === "" ? "" : `?${request.query}`}`, answer, ...placeOf(graphs.get(api), mistake), ...(next !== undefined ? { next } : {}), given };
    },
  };
}

function placeOf(graph: ApiGraph | undefined, mistake: string | undefined): { mistake?: Mistake } {
  const at = mistake?.indexOf("#") ?? -1;
  if (graph === undefined || mistake === undefined || at === -1) return {};
  const pointer = mistake.slice(at + 1);
  const doc = graph.documents.get(mistake.slice(0, at));
  if (doc === undefined) return {};
  const { start, end } = markOf(doc, decodePointer(pointer) ?? []);
  return { mistake: { path: pathOf(doc.uri), pointer, line: start.line, column: start.column, endLine: end.line } };
}
