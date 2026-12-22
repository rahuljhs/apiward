/** `apiward mock`: APIs that answer as their descriptions say. */
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { HostError, type ApiConfig, type Host } from "@apiward/engine";
import { createMockServer, isLocal, type MockApi } from "@apiward/mock";
import { ConfigProblem, displayPath, readConfig } from "../project.ts";
import { host as disk, packs, VERSION } from "../runner.ts";
import { Inputs, nextChange } from "../watch.ts";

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

type Source = Pick<ApiConfig, "id" | "entry" | "format" | "status" | "sunset">;

const say = (line: string) => void process.stdout.write(`${line}\n`);
const warn = (line: string) => void process.stderr.write(`apiward: ${line}\n`);

/** Runs until the process is told to stop. */
export async function mock(command: MockCommand): Promise<number> {
  const cwd = process.cwd();
  const stop = new AbortController();
  const { server, use } = createMockServer({ localOnly: isLocal(command.host.includes(":") ? `[${command.host}]` : command.host), maxBody: command.maxBody, log: say, error: (text) => warn(`internal error: ${text}`) });
  let address = "";
  let shown = "";

  const load = async (inputs: Inputs) => {
    const { apis, notes } = await loadApis(command, inputs, cwd);
    const mounts = use(apis);
    return () => {
      const lines = [
        ...notes.map((n) => `apiward: ${n}`),
        ...mounts.map(({ api, base }) => `  ${api.id}: ${address}${base} (${api.mock.operations.length} operation${api.mock.operations.length === 1 ? "" : "s"}${api.deprecated ? ", deprecated" : ""})`),
      ].join("\n");
      if (lines !== shown) say(lines);
      shown = lines;
    };
  };

  const follow = async (inputs: Inputs) => {
    for (;;) {
      const changed = await nextChange(inputs, stop.signal);
      const before = inputs.now();
      inputs = new Inputs();
      const what = changed.map((p) => displayPath(pathToFileURL(p).href, cwd)).slice(0, 3).join(", ");
      try {
        const show = await load(inputs);
        say(`Loaded again: ${what} changed`);
        show();
      } catch (err) {
        if (stop.signal.aborted) return;
        warn(`${what} changed and has a mistake, so the mock stays as it was:\n${explain(err, cwd)}`);
        inputs.include(before); // it stopped early: what it used last time still matters
      }
    }
  };

  const inputs = new Inputs();
  const show = await load(inputs).catch((err: unknown) => {
    throw err instanceof MockProblem || err instanceof ConfigProblem ? err : new MockProblem(explain(err, cwd));
  });
  const stopped = new Promise<void>((done) => {
    for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => done());
  });
  await new Promise<void>((done, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(new MockProblem(err.code === "EADDRINUSE" ? `port ${command.port} is in use; choose another one with --port` : `can't listen on ${command.host}:${command.port} (${err.code ?? err.message})`)),
    );
    server.listen(command.port, command.host, done);
  });
  const at = server.address() as AddressInfo;
  address = `http://${at.family === "IPv6" ? `[${at.address}]` : at.address}:${at.port}`;
  say(`Apiward ${VERSION} mocks on ${address}`);
  show();
  follow(inputs).catch((err: unknown) => void (stop.signal.aborted || warn(`changes are no longer picked up: ${String(err)}`)));

  await stopped;
  say("Stopping");
  stop.abort();
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeIdleConnections();
  const limit = setTimeout(() => server.closeAllConnections(), 1000);
  await closed;
  clearTimeout(limit);
  return 0;
}

function explain(err: unknown, cwd: string): string {
  if (err instanceof ConfigProblem) return err.errors.map((e) => `  ${displayPath(e.uri, cwd)}${e.start ? `:${e.start.line}:${e.start.column}` : ""}: ${e.message}`).join("\n");
  return `  ${err instanceof Error ? err.message : String(err)}`;
}

async function loadApis(command: MockCommand, inputs: Inputs, cwd: string): Promise<{ readonly apis: MockApi[]; readonly notes: string[] }> {
  const host = inputs.noting(disk);
  const notes: string[] = [];
  if (command.config !== undefined) inputs.addFile(pathToFileURL(command.config).href);
  // Files alone need no config, so a mistake in one is no problem for them
  const files = command.names.map((name) => ({ name, path: resolve(cwd, name) }));
  const config = command.config === undefined || (files.length > 0 && files.every((f) => /[./\\]/.test(f.name) && existsSync(f.path))) ? undefined : await readConfig(command.config);
  let sources: Source[];
  if (files.length === 0) {
    if (config === undefined) throw new MockProblem("no .apiward.yaml found; name a file, such as: apiward mock openapi.yaml");
    sources = config.apis.filter((a) => a.status !== "retired");
  } else {
    sources = files.map(({ name, path }) => {
      const known = config?.apis.find((a) => a.id === name);
      if (known !== undefined) return known;
      inputs.addFile(pathToFileURL(path).href);
      if (!existsSync(path)) throw new MockProblem(`there is no file ${name}${config === undefined ? "" : `, and no API with that name in ${displayPath(config.uri, cwd)}, which has ${config.apis.map((a) => a.id).join(", ") || "none"}`}`);
      const id = relative(cwd, path).split(sep).join("/").replace(/\.(?:json|ya?ml)$/i, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+/, "");
      return { id: id || "api", entry: pathToFileURL(path).href, status: "active" };
    });
  }
  const apis: MockApi[] = [];
  const ids = new Set<string>();
  for (const named of sources) {
    let source = named;
    for (let i = 2; ids.has(source.id); i++) source = { ...named, id: `${named.id}-${i}` };
    ids.add(source.id);
    const api = await loadApi(source, host, command, cwd);
    if (typeof api !== "string") apis.push(api);
    else if (files.length > 0) throw new MockProblem(api);
    else notes.push(`${api}, so it is left out`);
  }
  for (const { id, mock } of apis) {
    notes.push(...mock.problems.slice(0, 10).map((p) => `${displayPath(p.uri, cwd)}: ${p.message}`));
    if (mock.problems.length > 10) notes.push(`${id} has ${mock.problems.length - 10} more such problems; apiward check shows them`);
  }
  if (apis.length === 0) throw new MockProblem(["there is no API to mock", ...notes].join("\n  "));
  return { apis, notes };
}

/** Or why this kind of API can't be mocked. */
async function loadApi(source: Source, host: Host, command: MockCommand, cwd: string): Promise<MockApi | string> {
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
