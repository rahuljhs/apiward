/** Makes a mock from a description, in this process. */
import { HostError, type ApiConfig, type Host } from "@apiward/engine";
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
  readonly maxBody: number;
}

/** Why there is nothing to serve. */
export class MockProblem extends Error {}

export type Source = Pick<ApiConfig, "id" | "entry" | "format" | "status" | "sunset">;

/** Or why this kind of API can't be mocked. */
export async function loadApi(source: Source, host: Host, command: Pick<MockCommand, "seed" | "invalidStatus">, cwd: string): Promise<MockApi | string> {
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
    mock: pack.mock(graph, version, { seed: command.seed, invalidStatus: command.invalidStatus }),
    deprecated: source.status !== "active",
    ...(source.sunset !== undefined ? { sunset: source.sunset } : {}),
  };
}
