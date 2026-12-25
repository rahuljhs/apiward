/** `apiward mock --uploads`: a service that takes descriptions and serves mocks of them. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import type { MockAnswer } from "@apiward/engine";
import { createAnswerServer, isLocal, problem, readBytes, type MockHead } from "@apiward/mock";
import { VERSION } from "../runner.ts";
import { DocsPage } from "../docs-page.ts";
import { onlyGet, openPage } from "./index.ts";
import { describeUploads, ROUTES, type Route, MOST_MOCKS } from "./description.ts";
import { listen, say, warn } from "./listen.ts";
import { MockProblem, type MockCommand } from "./load.ts";
import { LATER, NotStarted, NotUsable, Processes } from "./processes.ts";
import { isName, Store, type Stored } from "./store.ts";

export interface UploadsCommand extends Pick<MockCommand, "port" | "host" | "seed" | "invalidStatus" | "strict" | "maxBody" | "docs"> {
  readonly folder: string;
  readonly days: number;
  readonly timeoutMs: number;
  /** For uploading, listing and deleting. */
  readonly token?: string;
  /** For using the mocks. */
  readonly mockToken?: string;
}

const MOST_RUNNING = 8;
/** How many of the largest requests can be in memory at the same time. */
const MOST_HELD = 4;
/** Bytes of answers that clients have not read yet. */
const ANSWERS = 100 * 1024 * 1024;
const HOUR = 60 * 60 * 1000;

/** Runs until the process is told to stop. */
export async function uploads(command: UploadsCommand): Promise<number> {
  const local = isLocal(command.host.includes(":") ? `[${command.host}]` : command.host);
  if (!local && command.token === undefined) throw new MockProblem("other computers could upload to this mock: set APIWARD_TOKEN to a secret that uploads need");
  const page = command.docs === true ? openPage() : undefined;
  const internal = (text: string) => warn(`internal error: ${text}`);
  let store: Store;
  try {
    store = new Store(resolve(command.folder), command.days, warn);
  } catch (err) {
    throw new MockProblem(`${command.folder} can't be used for uploads: ${err instanceof Error ? err.message : String(err)}`);
  }
  const processes = new Processes({ seed: command.seed, invalidStatus: command.invalidStatus, ...(command.strict === true ? { strict: true } : {}), timeoutMs: command.timeoutMs, most: MOST_RUNNING, error: internal });
  const token = command.token === undefined ? undefined : digest(command.token);
  const mockToken = command.mockToken === undefined ? undefined : digest(command.mockToken);

  // Uploads have room of their own, so that who only uses the mocks can't keep them out
  const uploadRoom = new Room(command.maxBody * MOST_HELD);
  const requestRoom = new Room(command.maxBody * MOST_HELD);
  const answerRoom = new Room(ANSWERS);
  /** Reads the body, and keeps room for it until `use` is done. */
  const holding = async (req: IncomingMessage, room: Room, use: (body: Buffer) => Promise<MockAnswer>): Promise<MockAnswer> => {
    let mine = 0;
    try {
      const body = await readBytes(req, { most: command.maxBody, timeoutMs: command.timeoutMs, room: (bytes) => room.take(bytes) && ((mine += bytes), true) });
      return Buffer.isBuffer(body) ? await use(body) : body;
    } finally {
      room.give(mine);
    }
  };

  /** New mocks that aren't in the store yet. */
  let arriving = 0;
  // Changes of one mock happen one after the other
  const changes = new Map<string, Promise<unknown>>();
  const change = <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const mine = (changes.get(name) ?? Promise.resolve()).then(run, run);
    changes.set(name, mine);
    const done = () => void (changes.get(name) === mine && changes.delete(name));
    mine.then(done, done);
    return mine;
  };

  const remove = async (name: string) => {
    await store.remove(name);
    processes.use(name, undefined);
  };
  const clean = async () => {
    for (const { name } of store.expired()) {
      await change(name, async () => {
        // It may have been uploaded again in the meantime
        if (!store.expired().some((s) => s.name === name)) return;
        await remove(name);
        say(`Deleted ${name}: it wasn't uploaded again for ${command.days} days`);
      }).catch((err: unknown) => warn(`${name} is too old, but can't be deleted: ${err instanceof Error ? err.message : String(err)}`));
    }
  };

  const describe = (stored: Stored, { headers }: MockHead) => {
    const proto = headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return {
      name: stored.name,
      urls: stored.bases.map((base) => `${proto}://${headers["host"] ?? "localhost"}/m/${stored.name}${base}`),
      operations: stored.operations,
      problems: stored.problems,
      updated: stored.updated,
      expires: store.expires(stored).toISOString(),
    };
  };

  const upload = (name: string, body: Buffer, head: MockHead): Promise<MockAnswer> =>
    change(name, async () => {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(body); // without a byte order mark
      } catch {
        return problem(422, "DESCRIPTION_UNREADABLE", "The description can't be used", "it is not valid UTF-8");
      }
      if (text.trim() === "") return problem(400, "NOTHING_SENT", "Nothing was sent", "send the OpenAPI description as the body of the request");
      const known = store.get(name) !== undefined;
      // Others can be on their way at the same moment
      if (!known && store.size < MOST_MOCKS && store.size + arriving >= MOST_MOCKS) return problem(503, "BUSY", "Not possible at the moment", "other uploads could take the last places; try again soon", { "retry-after": "2" });
      if (!known && store.size >= MOST_MOCKS) return problem(507, "NO_ROOM", "There is no room", `this service has ${MOST_MOCKS} mocks, which is the most it can have; delete one first`);
      const running = processes.start(name, text);
      if (running === undefined) return problem(503, "BUSY", "Not possible at the moment", "all mocks are busy; try again soon", { "retry-after": "2" });
      if (!known) arriving++;
      try {
        const stored = await store.put(name, text, await running.loaded);
        processes.use(name, running);
        return json(known ? 200 : 201, describe(stored, head));
      } catch (err) {
        running.kill();
        if (err instanceof NotUsable) return problem(422, "DESCRIPTION_UNREADABLE", "The description can't be used", err.message);
        if (err instanceof NotStarted) return problem(503, "BUSY", "Not possible at the moment", err.message, { "retry-after": String(LATER) });
        throw err;
      } finally {
        if (!known) arriving--;
      }
    });

  const manage = async (req: IncomingMessage, head: MockHead): Promise<MockAnswer> => {
    if (token !== undefined && !same(/^Bearer +(\S+) *$/i.exec(head.headers["authorization"] ?? "")?.[1], token)) {
      return problem(401, "TOKEN_REQUIRED", "A token is needed", 'send "Authorization: Bearer <token>" with the token of this service', { "www-authenticate": "Bearer", connection: "close" });
    }
    const { method, path } = head;
    if (path === "/mocks" || path === "/mocks/") return takes("/mocks", method) ? json(200, store.list().map((s) => describe(s, head))) : wrongMethod(path, "/mocks");
    const name = path.slice("/mocks/".length);
    if (!isName(name)) return problem(400, "INVALID_NAME", "This can't be a name", "names have small letters, digits and dashes, and at most 63 of them");
    if (!takes("/mocks/{name}", method)) return wrongMethod(path, "/mocks/{name}");
    if (method === "PUT") return holding(req, uploadRoom, (body) => upload(name, body, head));
    const stored = store.get(name);
    if (stored === undefined) return problem(404, "NOT_FOUND", "Not found", `there is no mock ${name}`);
    if (method !== "DELETE") return json(200, describe(stored, head));
    await change(name, () => remove(name));
    return { status: 204, headers: {}, body: "" };
  };

  const use = async (req: IncomingMessage, head: MockHead, res: ServerResponse): Promise<MockAnswer> => {
    const [, name = "", rest = ""] = /^\/m\/([^/]*)(.*)$/s.exec(head.path) ?? [];
    const { "x-mock-token": given, ...headers } = head.headers;
    if (mockToken !== undefined && !same(given, mockToken)) return problem(401, "TOKEN_REQUIRED", "A token is needed", 'send "X-Mock-Token: <token>" with the token for the mocks of this service', { connection: "close" });
    const missing = () => problem(404, "NOT_FOUND", "Not found", isName(name) ? `there is no mock ${name}` : "there is no such mock");
    if (store.get(name) === undefined) return missing();
    return holding(req, requestRoom, async (body) => {
      const text = () => store.text(name);
      const to = { ...head, path: rest === "" ? "/" : rest, headers: mockToken === undefined ? head.headers : headers };
      try {
        const answer = await processes.answer(name, text, to, body.toString("utf8"));
        const size = Buffer.byteLength(answer.body);
        if (!answerRoom.take(size)) return busy();
        // Until the client has read it, which can't take forever
        const timer = setTimeout(() => res.destroy(), command.timeoutMs);
        const sent = () => {
          clearTimeout(timer);
          answerRoom.give(size);
        };
        if (res.destroyed) sent();
        else res.once("close", sent);
        // A page from a description must not act as a page of this service, which could change other mocks
        return { ...answer, headers: { ...answer.headers, "content-security-policy": "sandbox" } };
      } catch (err) {
        if (store.get(name) === undefined) return missing(); // deleted just now
        throw err;
      }
    });
  };

  /** Who can use the mocks can read what they are made of. */
  const show = async (documentation: DocsPage, head: MockHead): Promise<MockAnswer> => {
    const known = onlyGet(head) ?? documentation.file(head.path);
    if (known !== undefined) return known;
    if (mockToken !== undefined && !same(head.headers["x-mock-token"], mockToken)) return problem(401, "TOKEN_REQUIRED", "A token is needed", 'send "X-Mock-Token: <token>" with the token for the mocks of this service');
    if (head.path === "/docs/apis.json") {
      const mocks = store.list().map(({ name, bases }) => ({ name, src: `api/${name}`, mock: `../m/${name}${bases[0] ?? ""}` }));
      // No mock can have this name. With it, a page can upload too
      return documentation.list([...mocks, { name: "This service", src: "../openapi.json", server: ".." }]);
    }
    const name = /^\/docs\/api\/([^/]+)$/.exec(head.path)?.[1] ?? "";
    return store.get(name) === undefined ? problem(404, "NOT_FOUND", "Not found", "there is no such mock") : documentation.description(await store.text(name));
  };

  const server = createAnswerServer({ localOnly: local && token === undefined, maxBody: command.maxBody, log: say, error: internal, pages: (path) => path.startsWith("/m/") }, async (req, head, res) => {
    const { method, path } = head;
    if (path === "/health") return takes(path, method) ? json(200, { status: "ok", version: VERSION }) : wrongMethod(path, path);
    if (path === "/openapi.json") return takes(path, method) ? json(200, describeUploads(VERSION, token !== undefined)) : wrongMethod(path, path);
    if (page !== undefined && DocsPage.has(path)) return show(page, head);
    if (path.startsWith("/m/")) return use(req, head, res);
    if (path === "/mocks" || path.startsWith("/mocks/")) return manage(req, head);
    return problem(404, "NOT_FOUND", "Not found", "PUT /mocks/<name> takes an OpenAPI description, and its mock is at /m/<name>; /openapi.json describes this service");
  });

  await clean();
  const timer = setInterval(() => void clean().catch((err: unknown) => internal(String(err))), HOUR);
  try {
    const { address, stopped } = await listen(server, command);
    say(`  ${store.size} mock${store.size === 1 ? "" : "s"} in ${command.folder}; upload with: curl -T openapi.yaml ${token === undefined ? "" : '-H "Authorization: Bearer $APIWARD_TOKEN" '}${address}/mocks/<name>`);
    if (page !== undefined) say(`  Documentation: ${address}/docs/`);
    await stopped(() => undefined);
    return 0;
  } finally {
    clearInterval(timer);
    processes.close();
  }
}

/** How many bytes can be in memory at the same time. */
class Room {
  private left: number;
  constructor(bytes: number) {
    this.left = bytes;
  }
  take(bytes: number): boolean {
    if (bytes > this.left) return false;
    this.left -= bytes;
    return true;
  }
  give(bytes: number): void {
    this.left += bytes;
  }
}

const busy = () => problem(503, "BUSY", "Not possible at the moment", "there are too many requests; try again soon", { "retry-after": "2" });
const json = (status: number, value: unknown): MockAnswer => ({ status, headers: { "content-type": "application/json" }, body: `${JSON.stringify(value, null, 2)}\n` });
/** GET includes HEAD. */
const methodsOf = (route: Route): string[] => ROUTES[route].flatMap((m) => (m === "GET" ? ["GET", "HEAD"] : [m]));
const takes = (route: Route, method: string) => methodsOf(route).includes(method);
const wrongMethod = (path: string, route: Route) => {
  const allow = methodsOf(route).join(", ");
  return problem(405, "METHOD_NOT_ALLOWED", "Method not allowed", `${path} takes ${allow}`, { allow });
};
const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (given: string | undefined, secret: Buffer) => given !== undefined && timingSafeEqual(digest(given), secret);
