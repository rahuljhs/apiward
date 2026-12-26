// A next version of a description, for the benchmark of `diff`: the same one for the same input.
// The mix is like that between two real versions of GitHub's and Stripe's descriptions (scripts/diff-corpus.ts):
// a few hundred changes, most of them additions, and some in schemas that many operations share.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const METHODS = ["get", "put", "post", "delete", "patch"];
const isObj = (value: Json | undefined): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

/** Counts from an offset, so that the changes are spread out and rarely meet in one place. */
const every = (step: number, offset: number, i: number) => i % step === offset;

/** An OpenAPI 3 description with changes. The one that is given stays as it is. */
export function changed(description: unknown): unknown {
  const api = structuredClone(description) as Obj;
  const paths = api["paths"] as Obj;
  const operations = Object.entries(paths).flatMap(([path, item]) => (isObj(item) ? METHODS.flatMap((method) => (isObj(item[method]) ? [{ path, item, method, operation: item[method] }] : [])) : []));
  operations.forEach(({ path, item, method, operation }, i) => {
    if (every(12, 1, i)) paths[`${path}/bench-${method}`] = { [method]: { ...structuredClone(operation), operationId: `bench-added-${i}` } };
    if (every(25, 2, i) && isObj(operation["responses"])) operation["responses"]["418"] = { description: "Added by the benchmark" };
    if (every(60, 3, i) || every(200, 4, i)) {
      const parameters = Array.isArray(operation["parameters"]) ? operation["parameters"] : [];
      operation["parameters"] = [...parameters, { name: "bench_added", in: "query", required: every(200, 4, i), schema: { type: "string" } }];
    }
    if (every(60, 5, i)) {
      delete item[method];
      if (!METHODS.some((m) => m in item)) delete paths[path];
    }
  });

  const components = api["components"];
  const schemas = isObj(components) && isObj(components["schemas"]) ? Object.values(components["schemas"]) : [];
  schemas.filter(isObj).filter((s) => isObj(s["properties"])).forEach((schema, i) => {
    const properties = schema["properties"] as Obj;
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    const names = Object.keys(properties);
    if (every(8, 1, i)) properties["bench_added"] = { type: "string", description: "Added by the benchmark" };
    if (every(70, 2, i)) {
      const optional = names.find((name) => !required.includes(name));
      if (optional !== undefined) delete properties[optional];
    }
    if (every(100, 3, i)) {
      const text = names.map((name) => properties[name]).find((p) => isObj(p) && p["type"] === "string" && p["enum"] === undefined);
      if (isObj(text)) text["type"] = "integer";
    }
    if (every(6, 4, i)) {
      const choice = names.map((name) => properties[name]).find((p) => isObj(p) && p["type"] === "string" && Array.isArray(p["enum"]));
      if (isObj(choice)) (choice["enum"] as Json[]).push("bench_added");
    }
  });
  return api;
}
