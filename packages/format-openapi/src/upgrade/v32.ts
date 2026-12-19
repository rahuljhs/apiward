import { isString, type ObjectNode, type PlanEntry } from "@apiward/engine";
import { made, type Conversion, type Conversions } from "./convert.ts";

/** OpenAPI 3.1 → 3.2: everything that is valid in 3.1 means the same in 3.2. */

const BASE_3_1 = "https://spec.openapis.org/oas/3.1/dialect/base";
const BASE_3_2 = "https://spec.openapis.org/oas/3.2/dialect/2025-09-17";

const dialect = (field: string) => (node: ObjectNode, c: Conversion): readonly PlanEntry[] =>
  node.entries.map((e) => (e.key === field && isString(e.value) && e.value.value === BASE_3_1 ? { key: e.key, value: made(BASE_3_2), source: e } : c.entry(e)));

export const TO_3_2: Conversions = {
  Root: (node, c) => dialect("jsonSchemaDialect")(node, c).map((e) => (e.key === "openapi" ? { ...e, value: made("3.2.0") } : e)),
  Schema: dialect("$schema"),
};
