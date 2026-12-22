/** The playground's mocks: no server, each request is answered in the worker. */
import type { ApiMock, FormatPack, MockAnswer, MockBody, MockField, MockForm } from "@apiward/engine";
import { hostFor, uriOf, type ApiSummary, type RunInput } from "./run.ts";

export interface MockedApi {
  readonly id: string;
  /** Why there is no mock. */
  readonly problem?: string;
  readonly base: string;
  readonly operations: readonly { readonly method: string; readonly path: string; readonly about?: string }[];
}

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
  readonly prefer: { readonly code?: number; readonly example?: string; readonly dynamic: boolean };
}

export interface MockSent {
  /** `/v1/pets?limit=3` */
  readonly url: string;
  readonly answer: Pick<MockAnswer, "status" | "headers" | "body" | "reason" | "issues">;
}

/** Mocks of the APIs that were checked. `fetched` are the files that the check has already loaded. */
export async function prepareMocks(input: RunInput, apis: readonly ApiSummary[], packs: readonly FormatPack[], fetched: Readonly<Record<string, string>> = {}): Promise<Mocks> {
  const { host } = hostFor({ ...input, fetch: async (url) => {
    const text = fetched[url];
    if (text === undefined) throw new Error("not loaded"); // the check has said why
    return { ok: true, status: 200, text: async () => text };
  } });
  const mocks = new Map<string, ApiMock>();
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
      // In the query, because names of examples can have commas
      const wants = [...(prefer.code !== undefined ? [`__code=${prefer.code}`] : []), ...(prefer.example !== undefined ? [`__example=${encodeURIComponent(prefer.example)}`] : []), ...(prefer.dynamic ? ["__dynamic=true"] : [])];
      const found = mock.find(chosen.method, request.path, chosen);
      const answer =
        found !== undefined && "answer" in found
          ? found.answer({ ...request, query: [...(request.query === "" ? [] : [request.query]), ...wants].join("&") })
          : { status: 404, headers: {}, body: "", reason: "the API has no such path. A value in the path can't be empty" };
      return { url: `${mock.bases[0] ?? ""}${request.path}${request.query === "" ? "" : `?${request.query}`}`, answer };
    },
  };
}
