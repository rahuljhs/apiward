/** Mocks of an API (ADR 0008). A format pack knows which operation a request is for and what it answers; `@apiward/mock` serves that over HTTP. */
export interface MockOptions {
  /** The same seed always gives the same answers. */
  readonly seed: number;
  /** The status for a request that breaks the contract. */
  readonly invalidStatus: number;
  /** Also refuse what the contract doesn't have, such as other query parameters. Otherwise it is in `warnings`. */
  readonly strict?: boolean;
  /** Asked for each valid request: whether it gets no answer. */
  readonly drops?: (operation: Pick<MockListing, "id" | "method" | "path">) => boolean;
}

export interface MockRequest {
  /** As it was sent: `/pets/a%20b`, without the query. */
  readonly path: string;
  /** Without the `?`. */
  readonly query: string;
  /** Names in small letters. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  /** What other tools have to send instead of `body`, which only the mock takes: a form with files, or one file, which has no name. */
  readonly parts?: readonly MockPart[];
  /** A value in the path that comes out as nothing, such as that of an empty list. Without it, this is another request. */
  readonly missing?: string;
}

export interface MockPart {
  readonly name: string;
  /** Without one, it is a file. */
  readonly value?: string;
}

/** Something that breaks the contract or, as a `warn`, that it doesn't have. Messages have no text from the values of a request, as that can be secret. */
export interface MockIssue {
  readonly ruleId: string;
  readonly severity: "error" | "warn";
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
  /** What the request has that isn't in the contract, and can be a typo. */
  readonly warnings?: readonly MockIssue[];
  /** What couldn't be checked, as the schema takes too long: of the request, or of this answer. It can be wrong. */
  readonly unchecked?: readonly string[];
  /** Where the data is from, or would be from if it had no mistake. `schema-examples`: made up, with examples and defaults that the schema has. */
  readonly source?: "example" | "schema-examples" | "generated";
  /** The mistake in the description because of which there is no answer, such as "file:///a.yaml#/paths/~1pets/get". */
  readonly mistake?: string;
  /** The connection is closed instead, as if the answer was lost on its way. */
  readonly dropped?: boolean;
}

export interface MockOperation {
  readonly label: string;
  answer(request: MockRequest): MockAnswer;
}

/** Something to fill in for a request. */
export interface MockField {
  /** Such as "query" or "path". */
  readonly in: string;
  readonly name: string;
  readonly required: boolean;
  /** A value that works, or nothing if it doesn't have to be sent. Lists have commas, and objects are JSON. */
  readonly value: string;
  readonly example?: string;
  readonly about?: string;
  /** It says who is asking. */
  readonly credential?: boolean;
}

export interface MockBody {
  readonly type: string;
  readonly value: string;
}

/** What a request to an operation can have, and what can be asked for. */
export interface MockForm {
  readonly fields: readonly MockField[];
  /** One for each media type. */
  readonly bodies: readonly MockBody[];
  readonly responses: readonly { readonly name: string; readonly code: number; readonly about?: string; readonly examples: readonly string[] }[];
}

export interface MockListing {
  /** Its `operationId`. */
  readonly id?: string;
  readonly method: string;
  readonly path: string;
  readonly about?: string;
  form(): MockForm;
  /** Without the path, it doesn't have to be made again for each of many parameters. */
  request(fields: readonly Pick<MockField, "in" | "name" | "value">[], body: MockBody | undefined, withPath?: boolean): MockRequest;
}

export interface ApiMock {
  readonly operations: readonly MockListing[];
  /** Where the API is, from its servers: "" or "/v1". */
  readonly bases: readonly string[];
  /** What doesn't work, such as a reference that leads nowhere. */
  readonly problems: readonly { readonly uri: string; readonly message: string }[];
  /** The operation for a request, or the methods that this path has. Undefined when the path isn't in the API. */
  find(method: string, path: string, meant?: MockListing): MockOperation | { readonly allow: readonly string[] } | undefined;
}
