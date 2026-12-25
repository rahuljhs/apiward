import {
  compileSchema,
  Effort,
  encodePointer,
  get,
  isObject,
  toValue,
  type CompiledSchema,
  type Document,
  type Node,
  type PointerSegment,
  type Rule,
  type Visit,
} from "@apiward/engine";
import type { Family } from "../types.ts";
import { referById, isOpenApiGraph } from "../assemble.ts";
import { complianceMeta } from "./meta.ts";
import { readablePath } from "./schema-valid.ts";
import { asThree, isJson, mediaTypeName } from "./util.ts";

/** For one example, and for all of them. Those of GitHub's API take 256,000 together. */
const MOST_STEPS = 5_000_000;
const ALL_STEPS = 50_000_000;

type Direction = "input" | "output" | undefined;

/**
 * FR-SC-3: `example` / `examples` values must match their schema.
 * The spec says examples SHOULD match, so this is a warning, not a locked rule.
 */
export function examplesValid(family: Family): Rule {
  return {
    meta: {
      ...complianceMeta(
        family,
        "examples-valid",
        "media-type-object",
        "Examples are what people copy into requests and mocks; an example that doesn't match its schema teaches consumers the wrong contract.",
      ),
      severity: "warn",
      locked: false,
    },
    create: (ctx) => {
      const dialect = family === "2.0" || family === "3.0" ? "oas3.0" : "2020-12"; // 2.0 differs only in what `asThree` changes
      const docValues = new Map<string, unknown>();
      const validators = new Map<string, CompiledSchema>();
      const steps = new Effort(ALL_STEPS);

      const documentAt = (uri: string) => ctx.graph.documents.get(uri) ?? (isOpenApiGraph(ctx.graph) ? ctx.graph.bySelf.get(uri) : undefined);
      const anchor = (uri: string, name: string) => {
        const doc = documentAt(uri);
        return doc && ctx.graph.resolve(doc, `#${name}`)?.pointer;
      };
      const refer = referById(ctx.graph);
      const retrieve = (uri: string): unknown => {
        if (!docValues.has(uri)) {
          const doc = documentAt(uri);
          docValues.set(uri, doc === undefined ? undefined : family === "2.0" ? asThree(toValue(doc.root)) : toValue(doc.root));
        }
        return docValues.get(uri);
      };

      /** Validator for the schema at (doc, pointer), with $refs resolved in document context. */
      const validatorAt = (doc: Document, pointer: readonly PointerSegment[]): CompiledSchema => {
        const key = `${doc.uri}#${encodePointer(pointer)}`;
        let v = validators.get(key);
        if (v === undefined) {
          v = compileSchema({ $ref: key }, { dialect, baseUri: "apiward:examples", retrieve, anchor, skipBadPatterns: true, ...(refer !== undefined ? { refer } : {}) });
          validators.set(key, v);
        }
        return v;
      };

      /** Where the schema of a MediaType/Parameter/Header lives (following a $ref). */
      const schemaLocation = (visit: Visit, owner: Node, key: "schema" | "itemSchema"): { doc: Document; pointer: readonly PointerSegment[] } | undefined => {
        const schema = get(owner, key);
        if (schema === undefined) return undefined;
        const target = ctx.resolve(visit.doc, schema);
        if (target !== undefined) return { doc: target.doc, pointer: target.pointer };
        return { doc: visit.doc, pointer: [...visit.pointer, key] };
      };

      const check = (
        schemaAt: { doc: Document; pointer: readonly PointerSegment[] },
        exampleDoc: Document,
        examplePointer: readonly PointerSegment[],
        example: Node,
        direction: Direction,
        label: string,
      ) => {
        const errors = steps.part(MOST_STEPS, (effort) => validatorAt(schemaAt.doc, schemaAt.pointer).validate(example, { effort, ...(direction ? { direction } : {}) }));
        for (const err of errors.slice(0, 5)) {
          if (err.unchecked === true) {
            ctx.reportAt(exampleDoc, examplePointer, example, `${label} can't be checked${errors.length > 1 ? " completely" : ""}: schemas that refer to each other in many ways take too many steps`);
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

      /** Check `example`, and `value` or `dataValue` of every entry in `examples`, on a MediaType, Parameter or Header. */
      const checkOwner = (owner: Node, visit: Visit) => {
        const schemaAt = schemaLocation(visit, owner, "schema");
        // 3.2: itemSchema describes each item of a stream, given in an example as an array
        const itemAt = family === "3.2" && visit.type === "MediaType" ? schemaLocation(visit, owner, "itemSchema") : undefined;
        if (schemaAt === undefined && itemAt === undefined) return;
        const direction = directionOf(visit);
        const checkValue = (doc: Document, pointer: readonly PointerSegment[], value: Node, label: string) => {
          if (schemaAt !== undefined) check(schemaAt, doc, pointer, value, direction, label);
          if (itemAt !== undefined && value.kind === "array") value.items.forEach((item, i) => check(itemAt, doc, [...pointer, i], item, direction, `${label}, item ${i + 1},`));
        };
        // Non-JSON media types (forms, text, XML) may give examples as the serialized string.
        const mediaType = visit.type === "MediaType" ? (mediaTypeName(visit) ?? "") : undefined; // "": a shared one, its media type isn't known here
        const serialized = mediaType !== undefined && !isJson(mediaType);
        const skip = (n: Node) => serialized && n.kind === "scalar" && typeof n.value === "string";
        const example = get(owner, "example");
        if (example !== undefined && !skip(example)) checkValue(visit.doc, [...visit.pointer, "example"], example, "Example");
        const examples = get(owner, "examples");
        if (!isObject(examples)) return;
        for (const { key, value } of examples.entries) {
          let doc = visit.doc;
          let pointer: readonly PointerSegment[] = [...visit.pointer, "examples", key];
          let exampleObject = value;
          const target = ctx.resolve(doc, value);
          if (target !== undefined) {
            doc = target.doc;
            pointer = target.pointer;
            exampleObject = target.node;
          }
          const v = get(exampleObject, "value");
          if (v !== undefined && !skip(v)) checkValue(doc, [...pointer, "value"], v, `Example "${key}"`);
          const data = family === "3.2" ? get(exampleObject, "dataValue") : undefined;
          if (data !== undefined) checkValue(doc, [...pointer, "dataValue"], data, `Example "${key}"`);
        }
      };

      return {
        visit: {
          MediaType: checkOwner,
          Parameter: checkOwner,
          Header: checkOwner,
          // 2.0: one example for each media type, next to the schema
          Response: (response, visit) => {
            const examples = get(response, "examples");
            const schemaAt = family === "2.0" ? schemaLocation(visit, response, "schema") : undefined;
            if (schemaAt === undefined || !isObject(examples)) return;
            const stray = examples.entries.find((e) => !e.key.includes("/") && !e.key.startsWith("x-"));
            if (stray !== undefined) {
              ctx.reportAt(visit.doc, [...visit.pointer, "examples"], examples, `"${stray.key}" is not a media type: "examples" has one example for each media type, such as "application/json"`, stray.key);
              return;
            }
            for (const { key, value } of examples.entries) {
              if (key.startsWith("x-") || (!isJson(key) && value.kind === "scalar" && typeof value.value === "string")) continue;
              check(schemaAt, visit.doc, [...visit.pointer, "examples", key], value, "output", `Example "${key}"`);
            }
          },
          Schema: (schema, visit) => {
            const here = { doc: visit.doc, pointer: visit.pointer };
            const example = get(schema, "example");
            if (example !== undefined) check(here, visit.doc, [...visit.pointer, "example"], example, undefined, "Schema example");
            const examples = get(schema, "examples");
            if (family !== "2.0" && family !== "3.0" && examples?.kind === "array") {
              examples.items.forEach((item, i) =>
                check(here, visit.doc, [...visit.pointer, "examples", i], item, undefined, `Schema example ${i + 1}`),
              );
            }
          },
        },
      };
    },
  };
}

/** Request side (parameters, request bodies) vs response side (responses, headers). */
function directionOf(visit: Visit): Direction {
  if (visit.type === "Parameter") return "input";
  if (visit.type === "Header") return "output";
  for (let i = visit.ancestors.length - 1; i >= 0; i--) {
    const t = visit.ancestors[i]?.type;
    if (t === "RequestBody") return "input";
    if (t === "Response") return "output";
  }
  return undefined;
}

