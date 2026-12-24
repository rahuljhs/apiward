import { fromValue } from "../model.ts";
import { compileSchema, type CompileOptions, type SchemaError, type ValidateOptions } from "./compile.ts";

export { compileSchema, isUnchecked, patternProblem } from "./compile.ts";
export type { CompileOptions, CompiledSchema, Dialect, Effort, SchemaError, ValidateOptions } from "./compile.ts";
export { Schemas, type Generated, type GenerateOptions, type SchemaAt, type SchemaSource, type Shape } from "./generate.ts";
export { FORMATS } from "./formats.ts";

/** Convenience for plain JS values (tests, generated data): compile and validate in one call. */
export function validateValue(schema: unknown, value: unknown, options: CompileOptions, validateOptions?: ValidateOptions): SchemaError[] {
  return compileSchema(schema, options).validate(fromValue(value), validateOptions);
}
