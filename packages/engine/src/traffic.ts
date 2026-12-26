/** Compares recorded requests and answers with the contract (FR-MOCK-9, FR-MOCK-10). A format pack knows what one of them breaks; this collects it as issues. */
import type { ApiUsage } from "./diff/observed.ts";
import type { ApiGraph } from "./format.ts";
import { compareIssues, fingerprint, type Issue } from "./issue.ts";
import { at, decodePointer, encodePointer, getEntry, positionAt, type Node, type PointerSegment } from "./model.ts";
import { severityFor, type RuleMeta, type SeveritySetting } from "./rules.ts";
import { visible } from "./visible.ts";

/** A request with its answer. */
export interface Exchange {
  /** Where it was recorded, such as "entry 12". */
  readonly at: string;
  /** When it was sent, in ISO 8601 and UTC, if the recording says it. */
  readonly time?: string;
  readonly method: string;
  /** Such as "https://api.example.com"; undefined if only the path is known. */
  readonly origin?: string;
  /** As it was sent, without the query. */
  readonly path: string;
  /** Without the `?`. */
  readonly query: string;
  /** Names in small letters. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Undefined if it isn't known, and "" if there was none. */
  readonly body?: string;
  readonly status: number;
  readonly answerHeaders: Readonly<Record<string, string | undefined>>;
  /** Undefined if it isn't known, and "" if there was none. */
  readonly answerBody?: string;
}

export interface TrafficPlace {
  readonly uri: string;
  readonly pointer: readonly PointerSegment[];
  /** Report on the name, which is the last part of the pointer, and not on what it stands for. */
  readonly name?: true;
}

export type TrafficRule = "operation-documented" | "status-documented" | "media-type-documented" | "header-documented" | "header-valid" | "body-valid" | "wrong-request-refused" | "not-covered";

/** Messages have no text from the values that were sent, as that can be secret. */
export interface Deviation {
  readonly rule: TrafficRule;
  readonly place: TrafficPlace;
  /** The same for each request that shows the same problem. */
  readonly message: string;
  /** What can differ. */
  readonly detail?: string;
}

export interface TrafficOperation {
  readonly label: string;
  readonly place: TrafficPlace;
  /** By the status in the contract, such as "200", "4XX" or "default". */
  readonly answers: readonly { readonly name: string; readonly place: TrafficPlace }[];
}

export interface Compared {
  /** What the request asked for. A GraphQL query can ask for several, or for none that can be told. */
  readonly operations: readonly TrafficOperation[];
  /** The documented answer that this was. */
  readonly answer?: string;
  /** What the path has for its parameters, as it was sent. */
  readonly values?: ReadonlyMap<string, string>;
  /** The request was wrong, and the API said so. */
  readonly refused: boolean;
  readonly deviations: readonly Deviation[];
  /** What wasn't looked into. */
  readonly unchecked: readonly string[];
  /** The answer has errors in it, whatever its status is. Only for formats that have such errors. */
  readonly failed?: boolean;
  /** Nothing of it could be compared. `unchecked` says why. */
  readonly skipped?: boolean;
  /** Why it shows nothing about any operation, though nothing is wrong with it: such as an answer that only has errors. */
  readonly empty?: string;
  /** Nothing in the request is only in this contract, so it could be for another API. */
  readonly unsure?: boolean;
}

/** Without an operation for a request. */
export interface Unmatched {
  /** The path as the contract has it, if it has the path at all. */
  readonly path?: string;
  /** What to say about it if it was the API that was asked, and not another one. Without it, that the operation isn't documented. */
  readonly unknown?: Compared;
}

/** Operations with the same servers: a path can have others than the rest of the API. */
export interface TrafficSite {
  /** The paths of the servers: "" or "/v1". */
  readonly bases: readonly string[];
  /** The addresses of the servers that have a host, such as "https://api.example.com". */
  readonly origins: readonly string[];
  /**
   * How well a request fits the address of the API, by its path below the server; 0 if it isn't for the API at all.
   * Only the API that it fits best gets it. Without this, each API can get what is below its servers.
   * 1 is only a guess. `named`: the user said where the API is.
   */
  takes?(exchange: Exchange, path: string, named: boolean): number;
  /** Whether the contract has the operation at this very path, and not at one with a parameter that fits. */
  names?(exchange: Exchange, path: string): boolean;
  /** `path`: below the server. */
  compare(exchange: Exchange, path: string): Compared | Unmatched;
}

export interface ApiTraffic {
  readonly operations: readonly TrafficOperation[];
  readonly sites: readonly TrafficSite[];
  /** Where all paths are. */
  readonly paths: TrafficPlace;
  /** What can't be compared, whatever is sent, such as a pattern that can't be read. */
  readonly problems: readonly { readonly uri: string; readonly message: string }[];
  /** Nothing says where the API is called, so this is a guess. Two such APIs can't be told apart. */
  readonly guessed?: string;
  /** Counts what the recorded requests and answers use. Missing for a format that can't tell. */
  usage?(): ApiUsage;
}

export interface TrafficOptions {
  /** Where the API is called, if the description can't say it: a path or a full address. */
  readonly endpoint?: string;
}

const DOCS = "https://github.com/rahuljhs/apiward/blob/main/docs/verify.md#what-it-reports";
const rule = (name: TrafficRule, severity: RuleMeta["severity"], why: string, howToFix: string): RuleMeta => ({ id: `traffic/${name}`, category: "compliance", severity, why, howToFix, docs: DOCS });
const EITHER = "Correct the API, or the contract if the API is right.";

export const TRAFFIC_RULES: Readonly<Record<TrafficRule, RuleMeta>> = {
  "operation-documented": rule("operation-documented", "warn", "Clients and agents that only have the contract can't know this operation, and nobody checks changes to it.", "Describe the operation, or remove it from the API."),
  "status-documented": rule("status-documented", "error", "A client that is made from the contract has no case for this answer.", EITHER),
  "media-type-documented": rule("media-type-documented", "error", "A client reads the answer as the media type in the contract, and fails.", EITHER),
  "header-documented": rule("header-documented", "info", "Clients that only have the contract can't know that the header is there. Usual headers of HTTP and of gateways aren't reported.", "Describe the header if clients should use it."),
  "header-valid": rule("header-valid", "error", "Clients rely on the headers in the contract, such as the one for the next page.", EITHER),
  "body-valid": rule("body-valid", "error", "Generated clients and agents take the answer to be as the schema says. They fail, or go on with wrong data.", EITHER),
  "wrong-request-refused": rule("wrong-request-refused", "error", "A client gets no sign that what it sent was wrong or was ignored. When the API becomes strict one day, that client breaks.", "Let the API refuse such requests, or correct the contract if they are fine."),
  "not-covered": rule("not-covered", "info", "Nothing is known about what no request asked for.", "Add a test that calls it, if it matters."),
};

export interface TrafficSummary {
  /** Those for this API. */
  readonly requests: number;
  readonly operations: { readonly covered: number; readonly all: number };
  /** Without `default`. */
  readonly answers: { readonly covered: number; readonly all: number };
  /** Wrong requests that got an error, as they should. */
  readonly refused: number;
  /** Answers with errors in them, for GraphQL. Left out if there were none. */
  readonly failed?: number;
  /** Problems after the first thousands at one place. */
  readonly notListed: number;
  /** What wasn't looked into, and how often. */
  readonly unchecked: Readonly<Record<string, number>>;
}

interface Collected {
  readonly deviation: Deviation;
  readonly first: string;
  count: number;
}

/** At one place. A schema with free names can give a problem for each of them. */
const MOST_ALIKE = 2000;

/** For one API. */
export class TrafficCheck {
  readonly traffic: ApiTraffic;
  private readonly graph: ApiGraph;
  private readonly found = new Map<string, Collected>();
  private readonly alike = new Map<string, number>();
  private readonly covered = new Map<string, Set<string>>();
  private readonly unchecked = new Map<string, number>();
  /** Told about each problem when it is seen for the first time. */
  onNew: ((deviation: Deviation) => void) | undefined;
  /** Counts what the requests use, if somebody wants to know. */
  usage: Pick<ApiUsage, "add"> | undefined;
  /** Parts of the paths in the contract. */
  private words: ReadonlySet<string> | undefined;
  private notListed = 0;
  private requests = 0;
  private refused = 0;
  private failed = 0;
  /** Requests for operations of the contract, of which something was compared. */
  matched = 0;
  /** The same, with those for operations that only the API has. */
  compared = 0;
  /** Requests that show nothing about any operation, by the reason. */
  readonly empty = new Map<string, number>();

  constructor(graph: ApiGraph, traffic: ApiTraffic) {
    this.graph = graph;
    this.traffic = traffic;
  }

  /** What `compare` of a site said about a request. It isn't asked again: the time for all requests together is limited. */
  add(result: Compared, exchange: Exchange): void {
    if (result.skipped !== true && result.empty === undefined) this.matched++;
    this.usage?.add(result, exchange);
    this.count(result, exchange);
  }

  private count(result: Compared, exchange: Exchange): void {
    this.requests++;
    if (result.empty !== undefined) this.empty.set(result.empty, (this.empty.get(result.empty) ?? 0) + 1);
    else if (result.skipped !== true) this.compared++;
    if (result.refused) this.refused++;
    if (result.failed === true) this.failed++;
    for (const { label } of result.operations) {
      const answers = this.covered.get(label) ?? new Set();
      this.covered.set(label, answers);
      if (result.answer !== undefined) answers.add(result.answer);
    }
    for (const what of result.unchecked.map(visible)) this.unchecked.set(what, (this.unchecked.get(what) ?? 0) + 1);
    for (const d of result.deviations) this.collect(d, exchange);
  }

  /** A request that the contract doesn't have. False unless it succeeded: an error can come from a gateway that knows as little about it. */
  addUnknown(result: Unmatched, exchange: Exchange, path: string): boolean {
    if (exchange.status < 200 || exchange.status > 299) return false;
    if (result.unknown !== undefined) {
      if (result.unknown.deviations.length === 0) return false;
      this.count(result.unknown, exchange);
      return true;
    }
    this.requests++;
    this.compared++;
    // The rest can be about a person. The first part is the name of a collection
    this.words ??= new Set(this.traffic.operations.flatMap((o) => o.label.split(/[ /]/)));
    const { words } = this;
    const place = result.path ?? path.split("/").map((s, i) => (s === "" || words.has(s) || (i === 1 && /^[a-z][a-z_-]{0,29}$/i.test(s)) ? s : "{…}")).join("/");
    this.collect({ rule: "operation-documented", place: this.traffic.paths, message: `The API has ${exchange.method} ${place}, and the contract doesn't`, detail: `; it answered ${exchange.status}` }, exchange);
    return true;
  }

  private collect(as: Deviation, exchange: Exchange): void {
    const d: Deviation = { ...as, message: visible(as.message), ...(as.detail !== undefined ? { detail: visible(as.detail) } : {}) };
    const group = JSON.stringify([d.rule, d.place.uri, d.place.pointer]);
    const key = JSON.stringify([group, d.message]);
    const same = this.found.get(key);
    if (same !== undefined) return void same.count++;
    const alike = this.alike.get(group) ?? 0;
    if (alike >= MOST_ALIKE) return void this.notListed++;
    this.alike.set(group, alike + 1);
    this.found.set(key, { deviation: d, first: exchange.at, count: 1 });
    this.onNew?.(d);
  }

  summary(): TrafficSummary {
    const { operations } = this.traffic;
    const wanted = (o: TrafficOperation) => o.answers.filter((a) => a.name !== "default");
    return {
      requests: this.requests,
      operations: { covered: this.covered.size, all: operations.length },
      answers: { covered: operations.reduce((n, o) => n + wanted(o).filter((a) => this.covered.get(o.label)?.has(a.name)).length, 0), all: operations.reduce((n, o) => n + wanted(o).length, 0) },
      refused: this.refused,
      ...(this.failed > 0 ? { failed: this.failed } : {}),
      notListed: this.notListed,
      unchecked: Object.fromEntries([...this.unchecked].sort((a, b) => b[1] - a[1])),
    };
  }

  issues(options: { readonly api: string; readonly format: string; readonly root?: string; readonly context: string; readonly overrides?: ReadonlyMap<string, SeveritySetting> }): Issue[] {
    const all: { readonly d: Deviation; readonly more: string }[] = [...this.found.values()].map(({ deviation: d, first, count }) => ({ d, more: `${d.detail ?? ""} (${count === 1 ? first : `${count.toLocaleString("en-US")} times, first in ${first}`})` }));
    for (const o of this.traffic.operations) {
      const seen = this.covered.get(o.label);
      // With errors in answers, there can have been requests for it
      if (seen === undefined) all.push({ d: { rule: "not-covered", place: o.place, message: `No request for ${o.label}${this.failed > 0 ? " got data" : ""}` }, more: "" });
      else for (const a of o.answers) if (a.name !== "default" && !seen.has(a.name)) all.push({ d: { rule: "not-covered", place: a.place, message: `No answer ${a.name} from ${o.label}` }, more: "" });
    }
    return all
      .flatMap(({ d, more }): Issue[] => {
        const meta = TRAFFIC_RULES[d.rule];
        const severity = severityFor(options.overrides?.get(meta.id) ?? meta.severity, options.context);
        if (severity === "off") return [];
        const { uri, pointer, range } = this.locate(d.place);
        const relative = options.root !== undefined && uri.startsWith(options.root) ? uri.slice(options.root.length) : uri;
        return [
          {
            ruleId: meta.id,
            severity,
            category: meta.category,
            message: d.message + more,
            why: meta.why,
            ...(meta.howToFix !== undefined ? { howToFix: meta.howToFix } : {}),
            docs: meta.docs,
            api: options.api,
            format: options.format,
            location: { uri, pointer, range },
            fingerprint: fingerprint([meta.id, options.api, relative, pointer, d.message]),
          },
        ];
      })
      .sort(compareIssues);
  }

  /** The closest place that the files have: a keyword is reported where it is written. */
  private locate({ uri, pointer, name }: TrafficPlace): Issue["location"] {
    const doc = this.graph.documents.get(uri) ?? this.graph.entry;
    const start = { line: 1, column: 1 };
    if (doc === undefined) return { uri, pointer: "", range: { start, end: start } };
    let path = doc.uri === uri ? [...pointer] : [];
    let node: Node | undefined;
    while ((node = at(doc.root, path)) === undefined && path.length > 0) path = path.slice(0, -1);
    const last = path.at(-1);
    const key = name === true && path.length === pointer.length && typeof last === "string" ? getEntry(at(doc.root, path.slice(0, -1)), last)?.keyRange : undefined;
    const range = key ?? (node ?? doc.root).range;
    return { uri: doc.uri, pointer: encodePointer(path), range: { start: positionAt(doc, range.start), end: positionAt(doc, range.end) } };
  }
}

/** Such as "file:///a.yaml#/components/schemas/A/type". */
export function placeAt(address: string): TrafficPlace | undefined {
  const hash = address.indexOf("#");
  if (hash === -1) return undefined;
  let text = address.slice(hash + 1);
  try {
    text = decodeURIComponent(text);
  } catch {
    // A name with a % of its own
  }
  const pointer = decodePointer(text);
  return pointer === undefined ? undefined : { uri: address.slice(0, hash), pointer };
}
