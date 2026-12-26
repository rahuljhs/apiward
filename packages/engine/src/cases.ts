/** Requests at the limits of a contract, to test an implementation with. They are made without sending anything. */
import type { MockRequest } from "./mock.ts";

/**
 * What the contract says about a request. `undefined`: OpenAPI allows it without saying what it does, such as a query
 * parameter that nobody described. Two implementations can answer it in different ways, and both keep the contract.
 */
export type Expected = "accepted" | "refused" | "undefined";

export interface ContractCase {
  /** What is special about it, such as "body/quantity/above-maximum". Unique in its operation. */
  readonly name: string;
  readonly about: string;
  readonly expect: Expected;
  /** The statuses of the contract that fit, such as "201" or "4XX". Empty if it has none for this. */
  readonly statuses: readonly string[];
  /** What has to be there, or must not, for these statuses. The contract alone can't say it. */
  readonly needs?: readonly string[];
  readonly request: Pick<MockRequest, "path" | "query" | "headers" | "body">;
}

export interface OperationCases {
  readonly cases: readonly ContractCase[];
  /** What there is no case for, and why. */
  readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

export interface ApiCases {
  readonly operations: readonly {
    readonly id?: string;
    readonly method: string;
    readonly path: string;
    /** Where it is, from the servers: "" or "/v1". Operations can have their own. */
    readonly base: string;
    make(): OperationCases;
  }[];
  /** What the cases can't take into account, such as references that lead nowhere. */
  readonly problems: readonly { readonly uri: string; readonly message: string }[];
}
