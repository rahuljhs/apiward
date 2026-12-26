/** Every reason for an answer that isn't a result. Programs decide by these, so a name never changes its meaning. */
export const CODES = {
  INVALID_REQUEST: "The request isn't valid JSON or UTF-8, or isn't an object",
  UNKNOWN_FIELD: "The request has a field that this operation doesn't take",
  MISSING_FIELD: "A field that is needed is missing",
  INVALID_FIELD: "A field has a value that can't be used",
  AMBIGUOUS_ENTRY: "Several files could be the description to use: name one in `entry`",
  UNKNOWN_RULESET: "The service has no rule set with this name",
  RULESET_NOT_ALLOWED: "The rule set can't be used for this API, or lacks rules that the request needs",
  TOKEN_REQUIRED: "There is no token, or not the right one",
  TOKEN_INVALID: "The access token can't be used, for example because it has expired",
  SCOPE_MISSING: "The access token lacks a scope",
  LOCAL_ONLY: "Without a token, the service only answers to localhost",
  NOT_FOUND: "There is nothing at this path",
  METHOD_NOT_ALLOWED: "The path takes another method, which is in `Allow`",
  TOO_LARGE: "The request is larger than the service takes, has too many items, or needs more memory than there is",
  UNSUPPORTED_CONTENT_TYPE: "Another `Content-Type` is needed",
  UNSUPPORTED_ENCODING: "The request is compressed",
  DESCRIPTION_UNREADABLE: "The text isn't an API description, or is nested too deeply",
  DESCRIPTION_NOT_SUPPORTED: "The operation can't be used for this kind of description",
  UPGRADE_NOT_POSSIBLE: "The description can't be changed to this version, or already has it",
  FORMATS_DIFFER: "`spec` and `base` are different kinds of descriptions",
  RULES_INVALID: "The rules in the request have a mistake",
  INTERNAL_ERROR: "Something went wrong in the service. Its log has the details",
  BUSY: "There are too many requests. Wait as long as `Retry-After` says",
  IDENTITY_PROVIDER_UNREACHABLE: "The token can't be checked at the moment. Wait as long as `Retry-After` says",
  TIMEOUT: "It took longer than the service allows",
  NOT_REACHED: "Only for an item of a batch: the batch was stopped before it. Send it again",
} as const;
export type Code = keyof typeof CODES;

/** An answer that isn't a result, as "problem details" (RFC 9457). */
export class RequestProblem extends Error {
  readonly status: number;
  readonly code: Code;
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, code: Code, detail: string, headers: Readonly<Record<string, string>> = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

const TITLES: Readonly<Record<number, string>> = {
  400: "The request can't be read",
  401: "A token is needed",
  403: "Not allowed",
  404: "Not found",
  405: "Method not allowed",
  413: "The request is too large",
  415: "Unsupported content type",
  422: "What was sent can't be used",
  500: "Something went wrong in the service",
  503: "Not possible at the moment",
  504: "It took too long",
};

export interface Problem {
  readonly status: number;
  readonly code: Code;
  readonly detail: string;
}

export const problemFields = ({ status, code, detail }: Problem) => ({ title: TITLES[status] ?? "Problem", status, code, detail });

export function problemBody(status: number, code: Code, detail: string): string {
  return `${JSON.stringify(problemFields({ status, code, detail }), null, 2)}\n`;
}

/** What a client is told about an error while it was checked. The log has the ones that shouldn't happen. */
export function problemOf(err: unknown): Problem {
  if (err instanceof RequestProblem) return { status: err.status, code: err.code, detail: err.message };
  process.stderr.write(`apiward: internal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  if (err instanceof RangeError) return { status: 422, code: "DESCRIPTION_UNREADABLE", detail: "the description is nested too deeply" };
  return { status: 500, code: "INTERNAL_ERROR", detail: "internal error; the log of the service has the details" };
}
