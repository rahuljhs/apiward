import type { Category } from "../issue.ts";
import { at, toValue, type Document, type Node, type PointerSegment } from "../model.ts";
import type { Rule, RuleContext, RuleMeta, RuleVisitors, SeveritySetting } from "../rules.ts";
import { Effort } from "../schema/index.ts";
import { SELECT_STEPS } from "../schema/match.ts";
import { givenWarnings, parseGiven, passesFilters, resolveLocated, rootsOf, selectPath, type Given } from "./select.ts";
import type { Located } from "./types.ts";

/**
 * Tier 3 rules (docs/design/rules.md §3): JavaScript/TypeScript modules that run in a
 * sandbox the host provides (`Tier3Runner`); the engine never runs their code.
 *
 * A module's default export:
 *
 *   export default {
 *     id: "acme/id-readonly", category: "design", severity: "warn",
 *     why: "…", docs: "…", formats: ["openapi"],
 *     given: { type: "Schema" },            // or a JSONPath, as in Tier 1
 *     check(value, ctx) {                   // value: plain JSON of the selected node
 *       if (value.properties?.id && !value.properties.id.readOnly)
 *         ctx.report({ message: "`id` must be readOnly", at: ctx.pointer("properties", "id") });
 *     },
 *   };
 *
 * `ctx`: report({ message, at? }), pointer(...segments), resolve(ref), api, version,
 * format, type, context, options. Use `import type` for any typings: the module must
 * be a single self-contained file (the sandbox can read nothing else).
 *
 * How it runs: during the engine's walk, a collector rule records the targets
 * (`given`); afterwards `flush` sends the documents and targets to the runner
 * once per API and turns findings into issues.
 */

export interface Tier3Definition {
  readonly id: string;
  readonly category?: string;
  readonly severity?: SeveritySetting;
  readonly why?: string;
  readonly howToFix?: string;
  readonly docs?: string;
  readonly formats?: readonly string[];
  readonly versions?: readonly string[];
  readonly given: unknown;
}

export interface Tier3Module {
  /** URI of the module file. */
  readonly module: string;
  readonly definition: Tier3Definition;
  /** Rule options from config (`ctx.options`). */
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface Tier3Target {
  readonly rule: string;
  readonly doc: number;
  readonly pointer: readonly PointerSegment[];
  readonly type?: string;
  /** Set for key selections: the value passed to `check` is the key. */
  readonly key?: PointerSegment;
}

export interface Tier3Job {
  readonly api: RuleContext["api"];
  readonly context: string;
  readonly documents: readonly { readonly uri: string; readonly value: unknown }[];
  readonly targets: readonly Tier3Target[];
  readonly options: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface Tier3Finding {
  readonly rule: string;
  readonly doc: number;
  readonly pointer: readonly PointerSegment[];
  readonly message: string;
}

export interface Tier3RunResult {
  readonly findings: readonly Tier3Finding[];
  /** Rules that threw or timed out. */
  readonly crashes: readonly { readonly rule: string; readonly message: string }[];
}

/** Host-provided sandbox (NodeHost: a child process under Node's permission model). */
export interface Tier3Runner {
  /** Load modules and read their definitions (without running any check). */
  describe(modules: readonly string[]): Promise<{
    readonly modules: readonly Tier3Module[];
    readonly errors: readonly { readonly module: string; readonly message: string }[];
  }>;
  run(job: Tier3Job): Promise<Tier3RunResult>;
  close(): Promise<void>;
}

const CATEGORIES = ["compliance", "security", "design", "naming", "docs", "governance", "lifecycle"];
const SEVERITIES = ["error", "warn", "info", "hint", "off"];

/** Check a module's exported definition; returns a plain-language problem or undefined. */
export function validateTier3Definition(d: unknown): string | undefined {
  if (typeof d !== "object" || d === null) return "the default export must be a rule object with id, given and check";
  const o = d as Record<string, unknown>;
  if (typeof o["id"] !== "string" || !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(o["id"])) return 'needs "id" like "acme/rule-name"';
  if (/^(?:oas\d|swagger2|asyncapi\d|graphql|arazzo\d|proto|apiward|json|yaml|diff)/.test(o["id"])) return `the "${o["id"].split("/")[0]}/" namespace is reserved for built-in rules`;
  if (o["given"] === undefined) return 'needs "given"';
  const g = parseGiven(o["given"]);
  if (typeof g === "string") return g;
  if (o["category"] !== undefined && !CATEGORIES.includes(o["category"] as string)) return `category must be one of ${CATEGORIES.join(", ")}`;
  const s = o["severity"];
  if (s !== undefined && !(typeof s === "string" ? SEVERITIES.includes(s) : typeof s === "object" && s !== null && Object.values(s).every((x) => SEVERITIES.includes(x as string)))) {
    return "severity must be error, warn, info, hint or off (or one per context)";
  }
  return undefined;
}

/** What probably isn't meant in a definition that is valid. */
export function tier3Warnings(d: Tier3Definition): string[] {
  const given = parseGiven(d.given);
  return typeof given === "string" ? [] : givenWarnings(given).map((w) => `${d.id}: ${w}`);
}

export interface Tier3Set {
  /** Pass to `check` like any rules: they collect targets during the walk, then run them in the sandbox (endAsync). */
  readonly rules: readonly Rule[];
}

/**
 * Rules for Tier 3 modules. Each rule records its targets during the walk; the
 * first rule to reach `endAsync` sends every recorded target of that API to the
 * runner in one batch, and each rule reports its own findings through the
 * engine, so severities, overrides, waivers and baselines apply as usual.
 */
export function tier3Rules(modules: readonly Tier3Module[], runner: Tier3Runner): Tier3Set {
  const options: Record<string, Readonly<Record<string, unknown>>> = {};
  const batches = new WeakMap<RuleContext["graph"], Batch>();

  const batchFor = (ctx: RuleContext): Batch => {
    let b = batches.get(ctx.graph);
    if (b === undefined) {
      b = { docs: [], docIndex: new Map(), targets: [] };
      batches.set(ctx.graph, b);
    }
    return b;
  };

  const rules: Rule[] = [];
  for (const m of modules) {
    const d = m.definition;
    const given = parseGiven(d.given);
    if (typeof given === "string") throw new Error(`${d.id}: ${given}`); // validated by describe()
    const meta: RuleMeta = {
      id: d.id,
      category: (d.category ?? "design") as Category,
      severity: d.severity ?? "warn",
      why: d.why ?? "",
      ...(typeof d.howToFix === "string" ? { howToFix: d.howToFix } : {}),
      docs: d.docs ?? m.module,
      ...(d.formats ? { formats: d.formats } : {}),
      ...(d.versions ? { versions: d.versions } : {}),
    };
    options[d.id] = m.options ?? {};
    rules.push({ meta, source: m.module, create: (ctx) => collector(ctx, d.id, given) });
  }

  const collector = (ctx: RuleContext, id: string, given: Given): RuleVisitors => {
    const b = batchFor(ctx);
    const add = (loc0: Located, type?: string) => {
      const loc = loc0.key === undefined ? resolveLocated(ctx, loc0) : loc0;
      let idx = b.docIndex.get(loc.doc);
      if (idx === undefined) {
        idx = b.docs.length;
        b.docs.push(loc.doc);
        b.docIndex.set(loc.doc, idx);
      }
      b.targets.push({ rule: id, doc: idx, pointer: loc.pointer, ...(type ? { type } : {}), ...(loc.key !== undefined ? { key: loc.key } : {}) });
    };
    const endAsync = async () => {
      // Every file of the API: a rule can follow a reference into one in which nothing was selected
      const others = () => [...ctx.graph.documents.values()].filter((d) => !b.docIndex.has(d));
      b.result ??= b.targets.length === 0
        ? Promise.resolve({ findings: [], crashes: [] })
        : runner.run({
            api: ctx.api,
            context: ctx.context,
            documents: [...b.docs, ...others()].map((d) => ({ uri: d.uri, value: toValue(d.root) })),
            targets: b.targets,
            options,
          });
      const result = await b.result;
      for (const f of result.findings) {
        const doc = b.docs[f.doc];
        if (f.rule !== id || doc === undefined || typeof f.message !== "string") continue;
        let ptr = [...f.pointer];
        let node: Node | undefined;
        while ((node = at(doc.root, ptr)) === undefined && ptr.length > 0) ptr = ptr.slice(0, -1);
        ctx.reportAt(doc, ptr, node ?? doc.root, f.message);
      }
      const crash = result.crashes.find((c) => c.rule === id);
      if (crash !== undefined) throw new Error(crash.message);
    };
    if (given.kind === "type") {
      const steps = new Effort(SELECT_STEPS);
      return {
        visit: {
          [given.type]: (node: Node, visit: Parameters<typeof passesFilters>[2]) => {
            if (passesFilters(given.filters, node, visit, steps)) add({ doc: visit.doc, pointer: visit.pointer, node, anchor: { pointer: visit.pointer, node } }, visit.type);
          },
        },
        endAsync,
      };
    }
    return {
      visit: {},
      end: () => {
        for (const doc of rootsOf(ctx)) for (const q of given.queries) for (const loc of selectPath(ctx, doc, q, true)) add(loc);
      },
      endAsync,
    };
  };

  return { rules };
}

interface Batch {
  readonly docs: Document[];
  readonly docIndex: Map<Document, number>;
  readonly targets: Tier3Target[];
  result?: Promise<Tier3RunResult>;
}
