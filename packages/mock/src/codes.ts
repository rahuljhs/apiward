/** Every reason for an answer that comes from the service, and not from an API that it mocks. A name never changes its meaning. */
export const MOCK_CODES = {
  NOTHING_SENT: "The request has no body",
  INVALID_NAME: "This can't be the name of a mock",
  TOKEN_REQUIRED: "There is no token, or not the right one",
  LOCAL_ONLY: "Without a token, the service only answers to localhost",
  NOT_FOUND: "There is nothing at this path, or no mock with this name",
  METHOD_NOT_ALLOWED: "The path takes other methods, which are in `Allow`",
  REQUEST_TIMEOUT: "The body of the request didn't arrive in time",
  TOO_LARGE: "The request is larger than the service takes, or its answer needs more memory than a mock has",
  UNSUPPORTED_ENCODING: "The request is compressed",
  DESCRIPTION_UNREADABLE: "The text isn't an OpenAPI description that can be used, or reading it takes too much time or memory",
  INTERNAL_ERROR: "Something went wrong in the service. Its log has the details",
  BUSY: "Not possible at the moment, mostly because there are too many requests. Wait as long as `Retry-After` says",
  TIMEOUT: "The answer of a mock took longer than the service allows",
  NO_ROOM: "The service has as many mocks as it can have. Delete one first",
} as const;
export type MockCode = keyof typeof MOCK_CODES;
