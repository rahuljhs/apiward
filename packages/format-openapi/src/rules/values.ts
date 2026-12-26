/** Checks values that a description gives, such as examples and defaults, against their schemas. */
import {
  schemaCompiler,
  Effort,
  encodePointer,
  get,
  toValue,
  type ApiGraph,
  type CompiledSchema,
  type Document,
  type Node,
  type PointerSegment,
  type RuleContext,
  type SchemaError,
  type Visit,
} from "@apiward/engine";
import { isOpenApiGraph, referById } from "../assemble.ts";
import type { Family } from "../types.ts";
import { readablePath } from "./schema-valid.ts";
import { asThree } from "./util.ts";

/** For one value, and for all of them. The examples of GitHub's API take 256,000 together. */
const MOST_STEPS = 5_000_000;
const ALL_STEPS = 50_000_000;

type Direction = "input" | "output" | undefined;
/** What is sent leaves out `readOnly` properties, and an answer `writeOnly` ones. "either": a schema for both, or nobody knows. */
type Use = Direction | "either";

interface SchemaAt {
  readonly doc: Document;
  readonly pointer: readonly PointerSegment[];
}

interface ValueChecker {
  /** For the end of the rule. */
  readonly end: () => void;
  /** Where the schema of a MediaType/Parameter/Header lives (following a $ref). */
  schemaLocation(visit: Visit, owner: Node, key: "schema" | "itemSchema"): SchemaAt | undefined;
  /** Reports what doesn't match, `most` problems of it, without those that `ignored` accepts. `label` says what the value is, such as "Example". */
  check(schemaAt: SchemaAt, doc: Document, pointer: readonly PointerSegment[], value: Node, use: Use, label: string, most?: number, ignored?: (error: SchemaError) => boolean): void;
}

type ValidatorAt = (doc: Document, pointer: readonly PointerSegment[]) => CompiledSchema;

/** The whole description as values takes time and memory, so the rules for examples and defaults share it. All rules are made before the first of them ends. */
const shared = new WeakMap<ApiGraph, ValidatorAt>();

function validatorsOf(graph: ApiGraph, family: Family): ValidatorAt {
  const known = shared.get(graph);
  if (known !== undefined) return known;
  const made = makeValidators(graph, family);
  shared.set(graph, made);
  return made;
}

function makeValidators(graph: ApiGraph, family: Family): ValidatorAt {
  const dialect = family === "2.0" || family === "3.0" ? "oas3.0" : "2020-12"; // 2.0 differs only in what `asThree` changes
  const docValues = new Map<string, unknown>();
  const validators = new Map<string, CompiledSchema>();

  const documentAt = (uri: string) => graph.documents.get(uri) ?? (isOpenApiGraph(graph) ? graph.bySelf.get(uri) : undefined);
  const anchor = (uri: string, name: string) => {
    const doc = documentAt(uri);
    return doc && graph.resolve(doc, `#${name}`)?.pointer;
  };
  const refer = referById(graph);
  const retrieve = (uri: string): unknown => {
    if (!docValues.has(uri)) {
      const doc = documentAt(uri);
      docValues.set(uri, doc === undefined ? undefined : family === "2.0" ? asThree(toValue(doc.root)) : toValue(doc.root));
    }
    return docValues.get(uri);
  };

  const compile = schemaCompiler({ dialect, baseUri: "apiward:examples", retrieve, anchor, skipBadPatterns: true, ...(refer !== undefined ? { refer } : {}) });

  /** Validator for the schema at (doc, pointer), with $refs resolved in document context. */
  return (doc, pointer) => {
    const key = `${doc.uri}#${encodePointer(pointer)}`;
    let v = validators.get(key);
    if (v === undefined) {
      v = compile({ $ref: key });
      validators.set(key, v);
    }
    return v;
  };
}

export function valueChecker(ctx: RuleContext, family: Family): ValueChecker {
  const steps = new Effort(ALL_STEPS);
  const validatorAt = validatorsOf(ctx.graph, family);

  const schemaLocation: ValueChecker["schemaLocation"] = (visit, owner, key) => {
    const schema = get(owner, key);
    if (schema === undefined) return undefined;
    const target = ctx.resolve(visit.doc, schema);
    if (target !== undefined) return { doc: target.doc, pointer: target.pointer };
    return { doc: visit.doc, pointer: [...visit.pointer, key] };
  };

  const check: ValueChecker["check"] = (schemaAt, exampleDoc, examplePointer, example, use, label, most = 5, ignored = () => false) => {
    const errorsIn = (direction: Direction) => steps.part(MOST_STEPS, (effort) => validatorAt(schemaAt.doc, schemaAt.pointer).validate(example, { effort, ...(direction ? { direction } : {}) })).filter((e) => !ignored(e));
    const errors = errorsIn(use === "either" ? "input" : use);
    if (use === "either" && errors.length > 0 && errorsIn("output").length === 0) return;
    for (const err of errors.slice(0, most)) {
      if (err.unchecked === true) {
        ctx.reportAt(exampleDoc, examplePointer, example, `${label} ${err.message}`);
        continue;
      }
      const where = err.instancePointer.length > 0 ? ` at ${readablePath(err.instancePointer)}` : "";
      ctx.reportAt(
        exampleDoc,
        [...examplePointer, ...err.instancePointer],
        err.instance,
        `${label} doesn't match its schema${where}: ${err.message}`,
      );
    }
  };

  // The editor and the service keep an API for longer than a check takes
  return { schemaLocation, check, end: () => void shared.delete(ctx.graph) };
}

/** Request side (parameters, request bodies) vs response side (responses, headers). */
export function directionOf(visit: Visit): Direction {
  if (visit.type === "Parameter") return "input";
  if (visit.type === "Header") return "output";
  for (let i = visit.ancestors.length - 1; i >= 0; i--) {
    const t = visit.ancestors[i]?.type;
    if (t === "RequestBody") return "input";
    if (t === "Response") return "output";
  }
  return undefined;
}

