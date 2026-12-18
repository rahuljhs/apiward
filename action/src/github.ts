/** The few GitHub REST calls the Action makes, with fetch (no SDK). */

export interface GitHubOptions {
  readonly token: string;
  /** "owner/repo" */
  readonly repository: string;
  /** https://api.github.com, or a GitHub Enterprise Server API URL. */
  readonly apiUrl: string;
  readonly graphqlUrl: string;
}

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Comment {
  readonly id: number;
  readonly body?: string;
  readonly html_url: string;
  readonly user: { readonly login: string } | null;
}

export class GitHub {
  readonly #options: GitHubOptions;
  constructor(options: GitHubOptions) {
    this.#options = options;
  }

  async #request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.#options.token}`,
        "user-agent": "apiward-action",
        "x-github-api-version": "2022-11-28",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new GitHubError(res.status, `${method} ${new URL(url).pathname}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  }

  #repo(path: string): string {
    return `${this.#options.apiUrl}/repos/${this.#options.repository}${path}`;
  }

  async mergeBase(base: string, head: string): Promise<string> {
    const r = await this.#request<{ merge_base_commit: { sha: string } }>("GET", this.#repo(`/compare/${base}...${head}?per_page=1`));
    return r.merge_base_commit.sha;
  }

  /** Who the token posts as, so another user's comment is never edited. */
  async #login(): Promise<string> {
    try {
      const r = await this.#request<{ data?: { viewer?: { login?: string } } }>("POST", this.#options.graphqlUrl, { query: "{ viewer { login } }" });
      return r.data?.viewer?.login ?? "github-actions[bot]";
    } catch {
      return "github-actions[bot]";
    }
  }

  /**
   * Update our comment (found by its marker), or add one if `create`.
   * Returns its URL, or undefined when there was nothing to do.
   */
  async upsertComment(pr: number, marker: string, body: string, create: boolean): Promise<string | undefined> {
    const text = `${marker}\n${body}`;
    const login = await this.#login();
    for (let page = 1; ; page++) {
      const list = await this.#request<Comment[]>("GET", this.#repo(`/issues/${pr}/comments?per_page=100&page=${page}`));
      const mine = list.find((c) => c.user?.login === login && c.body?.startsWith(marker));
      if (mine !== undefined) {
        return (await this.#request<Comment>("PATCH", this.#repo(`/issues/comments/${mine.id}`), { body: text })).html_url;
      }
      if (list.length < 100) break;
    }
    if (!create) return undefined;
    return (await this.#request<Comment>("POST", this.#repo(`/issues/${pr}/comments`), { body: text })).html_url;
  }
}
