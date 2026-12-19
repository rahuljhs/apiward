/** An answer that isn't a result, as "problem details" (RFC 9457). */
export class RequestProblem extends Error {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, detail: string, headers: Readonly<Record<string, string>> = {}) {
    super(detail);
    this.status = status;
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
  422: "The API description can't be used",
  500: "Something went wrong in the service",
  503: "Not possible at the moment",
  504: "It took too long",
};

export function problemBody(status: number, detail: string): string {
  return `${JSON.stringify({ title: TITLES[status] ?? "Problem", status, detail }, null, 2)}\n`;
}
