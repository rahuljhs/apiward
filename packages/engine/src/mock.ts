/** Mocks of an API (ADR 0008). A format pack knows which operation a request is for and what it answers; `@apiward/mock` serves that over HTTP. */
export interface MockOptions {
  /** The same seed always gives the same answers. */
  readonly seed: number;
  /** The status for a request that breaks the contract. */
  readonly invalidStatus: number;
}

export interface MockRequest {
  /** As it was sent: `/pets/a%20b`, without the query. */
  readonly path: string;
  /** Without the `?`. */
  readonly query: string;
  /** Names in small letters. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

/** Something that breaks the contract. Messages have no text from the values of a request, as that can be secret. */
export interface MockIssue {
  readonly ruleId: string;
  readonly severity: "error";
  readonly message: string;
  /** Such as "query" or "body". */
  readonly in: string;
  /** Of the parameter or header. */
  readonly name?: string;
  /** Where in the value, as a JSON pointer. */
  readonly pointer?: string;
}

export interface MockAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Why it isn't what the request asked for. */
  readonly reason?: string;
  readonly issues?: readonly MockIssue[];
}

export interface MockOperation {
  readonly label: string;
  answer(request: MockRequest): MockAnswer;
}

export interface ApiMock {
  readonly operations: number;
  /** Where the API is, from its servers: "" or "/v1". */
  readonly bases: readonly string[];
  /** What doesn't work, such as a reference that leads nowhere. */
  readonly problems: readonly { readonly uri: string; readonly message: string }[];
  /** The operation for a request, or the methods that this path has. Undefined when the path isn't in the API. */
  find(method: string, path: string): MockOperation | { readonly allow: readonly string[] } | undefined;
}
