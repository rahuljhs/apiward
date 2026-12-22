import { get, isString, type Document } from "@apiward/engine";
import { familyOf, type Family } from "./types.ts";

/** The whole version for one without its last number. */
const PATCHES = new Map([["3.0", "3.0.4"], ["3.1", "3.1.1"], ["3.2", "3.2.0"]]);

/** The version as the document has it, right or wrong. */
export function writtenVersion(doc: Document | undefined): string | undefined {
  if (doc === undefined) return undefined;
  const openapi = get(doc.root, "openapi");
  if (isString(openapi)) return openapi.value;
  // Without quotes, 3.0 is a number, and that is 3
  const number = openapi?.kind === "scalar" && typeof openapi.value === "number" ? doc.text.slice(openapi.range.start, openapi.range.end) : undefined;
  if (number !== undefined && /^3\.\d+$/.test(number)) return number;
  const swagger = get(doc.root, "swagger");
  if (isString(swagger)) return swagger.value;
  if (swagger?.kind === "scalar" && swagger.value === 2) return "2.0"; // no quotes in YAML: required-fields says so
  return undefined;
}

/** The whole version, for one without its last number. */
export const wholeVersion = (version: string): string | undefined => PATCHES.get(version);

/** What is meant by a version, also without its last number. */
export const meantFamily = (version: string): Family | undefined => familyOf(wholeVersion(version) ?? version);
