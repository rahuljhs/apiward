/** Makes a mock from a description, in this process. */
import { HostError, type ApiConfig, type Host, type MockOptions } from "@apiward/engine";
import type { MockApi } from "@apiward/mock";
import { displayPath } from "../project.ts";
import { packs } from "../runner.ts";

export interface MockCommand {
  /** Names of APIs in the config, or files. Without any, all APIs of the config. */
  readonly names: readonly string[];
  readonly config?: string;
  readonly port: number;
  readonly host: string;
  readonly seed: number;
  readonly invalidStatus: number;
  /** Refuse what the contract doesn't have, such as other query parameters. */
  readonly strict?: boolean;
  readonly maxBody: number;
  /** Show the APIs at /docs. */
  readonly docs?: boolean;
  /** Which valid requests get no answer: the first ones of an operation. */
  readonly drop?: readonly { readonly operation: string; readonly count: number }[];
}

/** Why there is nothing to serve. */
export class MockProblem extends Error {}

export interface LoadedApi extends MockApi {
  readonly entry: string;
  /** What was read for it, by address. */
  readonly texts: ReadonlyMap<string, string>;
  /** Loads it again, from other addresses. */
  readonly assemble: (entry: string, from: Host) => Promise<unknown>;
}

export type Source = Pick<ApiConfig, "id" | "entry" | "format" | "status" | "sunset">;

/** Or why this kind of API can't be mocked. */
export async function loadApi(source: Source, from: Host, command: Pick<MockCommand, "seed" | "invalidStatus" | "strict"> & Pick<MockOptions, "drops">, cwd: string): Promise<LoadedApi | string> {
  const texts = new Map<string, string>();
  const host: Host = {
    ...from,
    async readText(uri) {
      const text = await from.readText(uri);
      texts.set(uri, text);
      return text;
    },
  };
  const { id, entry } = source;
  if (entry === undefined) return `${id} is not an OpenAPI description, and only those can be mocked`;
  const file = displayPath(entry, cwd);
  let content: string;
  try {
    content = await host.readText(entry);
  } catch (err) {
    throw new MockProblem(`${file}: ${err instanceof HostError && err.code === "not-found" ? "file not found" : "can't be read"}`);
  }
  const pack = source.format !== undefined ? packs.find((p) => p.id === source.format) : packs.map((p) => ({ p, score: p.detect(entry, content) })).filter((x) => x.score > 0.5).sort((a, b) => b.score - a.score)[0]?.p;
  if (pack?.mock === undefined) return `${id} is not an OpenAPI description, and only those can be mocked`;
  const graph = await pack.assemble(entry, host);
  const wrong = graph.diagnostics.find((d) => (d.severity ?? "error") === "error");
  if (wrong !== undefined) {
    throw new MockProblem(`${displayPath(wrong.uri, cwd)}: ${wrong.message} (apiward check shows where)`);
  }
  const version = pack.version(graph);
  if (version === undefined) throw new MockProblem(`${file}: doesn't say which version of OpenAPI it uses`);
  if (!pack.supports(version)) throw new MockProblem(`${file}: ${pack.misspelledVersion?.(graph, version)?.message ?? `OpenAPI ${version} is not supported yet`}`);
  return {
    id,
    entry,
    texts,
    assemble: async (uri, other) => pack.assemble(uri, other),
    mock: pack.mock(graph, version, { seed: command.seed, invalidStatus: command.invalidStatus, ...(command.strict === true ? { strict: true } : {}), ...(command.drops !== undefined ? { drops: command.drops } : {}) }),
    deprecated: source.status !== "active",
    ...(source.sunset !== undefined ? { sunset: source.sunset } : {}),
  };
}
