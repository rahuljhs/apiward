import {
  compileSchema,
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
import { complianceMeta } from "./meta.ts";
import { readablePath } from "./schema-valid.ts";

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
      const dialect = family === "3.0" ? "oas3.0" : "2020-12";
      const docValues = new Map<string, unknown>();
      const validators = new Map<string, CompiledSchema>();

      const retrieve = (uri: string): unknown => {
        if (!docValues.has(uri)) {
          const doc = ctx.graph.documents.get(uri);
          docValues.set(uri, doc === undefined ? undefined : toValue(doc.root));
        }
        return docValues.get(uri);
      };

      /** Validator for the schema at (doc, pointer), with $refs resolved in document context. */
      const validatorAt = (doc: Document, pointer: readonly PointerSegment[]): CompiledSchema => {
        const key = `${doc.uri}#${encodePointer(pointer)}`;
        let v = validators.get(key);
        if (v === undefined) {
          v = compileSchema({ $ref: key }, { dialect, baseUri: "apiward:examples", retrieve });
          validators.set(key, v);
        }
        return v;
      };

      /** Where the schema of a MediaType/Parameter/Header lives (following a $ref). */
      const schemaLocation = (visit: Visit, owner: Node): { doc: Document; pointer: readonly PointerSegment[] } | undefined => {
        const schema = get(owner, "schema");
        if (schema === undefined) return undefined;
        const target = ctx.resolve(visit.doc, schema);
        if (target !== undefined) return { doc: target.doc, pointer: target.pointer };
        return { doc: visit.doc, pointer: [...visit.pointer, "schema"] };
      };

      const check = (
        schemaAt: { doc: Document; pointer: readonly PointerSegment[] },
        exampleDoc: Document,
        examplePointer: readonly PointerSegment[],
        example: Node,
        direction: Direction,
        label: string,
      ) => {
        const errors = validatorAt(schemaAt.doc, schemaAt.pointer).validate(example, direction ? { direction } : {});
        for (const err of errors.slice(0, 5)) {
          const where = err.instancePointer.length > 0 ? ` at ${readablePath(err.instancePointer)}` : "";
          ctx.reportAt(
            exampleDoc,
            [...examplePointer, ...err.instancePointer],
            err.instance,
            `${label} doesn't match its schema${where}: ${err.message}`,
          );
        }
      };

      /** Check `example` and every `examples.*.value` on a MediaType, Parameter or Header. */
      const checkOwner = (owner: Node, visit: Visit) => {
        const schemaAt = schemaLocation(visit, owner);
        if (schemaAt === undefined) return;
        const direction = directionOf(visit);
        // Non-JSON media types (forms, text, XML) may give examples as the serialized string.
        const mediaType = visit.type === "MediaType" ? visit.pointer[visit.pointer.length - 1] : undefined;
        const serialized = typeof mediaType === "string" && !/(^|[/+])json(;|$)|^\*\/\*$/i.test(mediaType.trim());
        const skip = (n: Node) => serialized && n.kind === "scalar" && typeof n.value === "string";
        const example = get(owner, "example");
        if (example !== undefined && !skip(example)) check(schemaAt, visit.doc, [...visit.pointer, "example"], example, direction, "Example");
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
          if (v !== undefined && !skip(v)) check(schemaAt, doc, [...pointer, "value"], v, direction, `Example "${key}"`);
        }
      };

      return {
        visit: {
          MediaType: checkOwner,
          Parameter: checkOwner,
          Header: checkOwner,
          Schema: (schema, visit) => {
            const here = { doc: visit.doc, pointer: visit.pointer };
            const example = get(schema, "example");
            if (example !== undefined) check(here, visit.doc, [...visit.pointer, "example"], example, undefined, "Schema example");
            const examples = get(schema, "examples");
            if (family === "3.1" && examples?.kind === "array") {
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

