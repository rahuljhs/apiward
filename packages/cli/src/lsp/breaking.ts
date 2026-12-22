import { diffApis, newErrors, placeOf, type ApiConfig, type ApiGraph, type Change, type ChangeWaiver, type FormatPack, type Place } from "@apiward/engine";
import { apisAtBase, findPrevious, GitRevisionHost, loadGraph, removedApis, type ApiDiff } from "../diff.ts";
import type { Base } from "../base.ts";

/** Breaking changes in the editor (FR-BC): each API against the base revision, marked where the edit is. */

interface Before {
  readonly graph: ApiGraph;
  readonly lineage: "same-version" | "successor";
}

interface Config {
  readonly uri: string;
  readonly root: string;
  readonly apis: readonly ApiConfig[];
}

/** The project as it was at the base. Each API is read once. */
export class Baseline {
  readonly base: Base;
  private readonly config: Config;
  private readonly host: GitRevisionHost;
  private before: Promise<readonly ApiConfig[]> | undefined;
  private readonly graphs = new Map<string, Promise<Before | undefined>>();

  constructor(base: Base, config: Config, cwd: string) {
    this.base = base;
    this.config = config;
    this.host = new GitRevisionHost(base.sha, cwd);
  }

  private get apis(): Promise<readonly ApiConfig[]> {
    return (this.before ??= apisAtBase(this.config, this.host));
  }

  private async load(api: ApiConfig, pack: FormatPack): Promise<Before | undefined> {
    const previous = await findPrevious(this.config, await this.apis, api, this.host);
    if (previous === undefined) return undefined;
    return { graph: await loadGraph(pack, this.host, previous.source.entry, previous.files), lineage: previous.lineage };
  }

  /** Changes that fail, and risky ones, with the place in the current files to show them at. */
  async changes(apiId: string, after: ApiGraph, pack: FormatPack, today: string, waivers: readonly ChangeWaiver[]): Promise<{ change: Change; place: Place }[]> {
    const api = this.config.apis.find((a) => a.id === apiId);
    if (api === undefined || pack.diff === undefined) return [];
    let loading = this.graphs.get(apiId);
    if (loading === undefined) this.graphs.set(apiId, (loading = this.load(api, pack)));
    const before = await loading;
    if (before === undefined) return [];
    // In a file that is being typed in, everything after a syntax error can look removed
    if (newErrors(before.graph, after)) return [];
    const acknowledgements = waivers.filter((w) => w.api === undefined || w.api === apiId);
    const { changes, toolErrors } = diffApis(before.graph, after, pack, { lineage: before.lineage, today, acknowledgements });
    // Without this, an API that can't be compared looks like one without changes
    if (toolErrors.length > 0) throw new Error(toolErrors.join("; "));
    const out: { change: Change; place: Place }[] = [];
    for (const change of changes) {
      if (!change.fails && !(change.class === "risky" && change.acknowledged === undefined && before.lineage === "same-version")) continue;
      const place = placeOf(change, before.graph, after);
      if (place !== undefined) out.push({ change, place });
    }
    return out;
  }

  async removed(today: string, waivers: readonly ChangeWaiver[]): Promise<ApiDiff[]> {
    return removedApis(this.config, await this.apis, this.host, () => true, today, waivers);
  }
}
