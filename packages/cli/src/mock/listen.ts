/** Starting and stopping a mock server. */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { VERSION } from "../runner.ts";
import { MockProblem } from "./load.ts";

export const say = (line: string) => void process.stdout.write(`${line}\n`);
export const warn = (line: string) => void process.stderr.write(`apiward: ${line}\n`);

/** `stopped` waits until the process is told to stop, and closes the server. */
export async function listen(server: Server, { host, port }: { readonly host: string; readonly port: number }, { what = "mocks", tell = say }: { readonly what?: string; readonly tell?: (line: string) => void } = {}): Promise<{ readonly address: string; stopped(first: () => void): Promise<void> }> {
  const signal = new Promise<void>((done) => {
    for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => done());
  });
  await new Promise<void>((done, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(new MockProblem(err.code === "EADDRINUSE" ? `port ${port} is in use; choose another one with --port` : `can't listen on ${host}:${port} (${err.code ?? err.message})`)),
    );
    server.listen(port, host, done);
  });
  const at = server.address() as AddressInfo;
  const address = `http://${at.family === "IPv6" ? `[${at.address}]` : at.address}:${at.port}`;
  tell(`Apiward ${VERSION} ${what} on ${address}`);
  return {
    address,
    async stopped(first) {
      await signal;
      tell("Stopping");
      first();
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeIdleConnections();
      const limit = setTimeout(() => server.closeAllConnections(), 1000);
      await closed;
      clearTimeout(limit);
    },
  };
}
