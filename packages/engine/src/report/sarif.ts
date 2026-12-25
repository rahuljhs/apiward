import type { CheckResult } from "../engine.ts";
import { adviceOf, type Advice, type Issue, type Severity } from "../issue.ts";

export interface SarifOptions {
  /** Tool version reported in the SARIF log. */
  readonly toolVersion: string;
  /** Project root URI (ending in "/"); artifact URIs are made relative to it. */
  readonly root?: string;
  /** What was left out, in sentences. */
  readonly notChecked?: readonly string[];
  /** What in the config does nothing or can't be used, in sentences. */
  readonly configWarnings?: readonly string[];
}

const level: Record<Severity, "error" | "warning" | "note"> = { error: "error", warn: "warning", info: "note", hint: "note" };

/** SARIF 2.1.0 log, for GitHub/GitLab code scanning (FR-OUT-3). */
export function formatSarif(result: CheckResult, options: SarifOptions): string {
  const rules = new Map<string, Issue>();
  // A rule for several formats has advice for each
  const advice = adviceOf(result.issues);
  for (const i of result.issues) if (!rules.has(i.ruleId)) rules.set(i.ruleId, i);
  const ruleIds = [...rules.keys()].sort();
  const ruleIndex = new Map(ruleIds.map((id, n) => [id, n]));

  const artifact = (uri: string) =>
    options.root !== undefined && uri.startsWith(options.root)
      ? { uri: uri.slice(options.root.length), uriBaseId: "%SRCROOT%" }
      : { uri };

  const notifications = (texts: readonly string[] = []) => texts.map((text) => ({ level: "warning", message: { text } }));
  const [left, config] = [notifications(options.notChecked), notifications(options.configWarnings)];
  const log = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "apiward",
            version: options.toolVersion,
            informationUri: "https://github.com/rahuljhs/apiward",
            rules: ruleIds.map((id) => {
              const i = rules.get(id) as Issue;
              const { why, howToFix } = advice.get(id) as Advice;
              return {
                id,
                ...(i.docs && { helpUri: i.docs }),
                shortDescription: { text: why || id },
                ...(howToFix !== undefined && { help: { text: `How to fix: ${howToFix}` } }),
                defaultConfiguration: { level: level[i.severity] },
                properties: { category: i.category },
              };
            }),
          },
        },
        ...(left.length + config.length > 0 && {
          invocations: [{ executionSuccessful: true, ...(left.length > 0 && { toolExecutionNotifications: left }), ...(config.length > 0 && { toolConfigurationNotifications: config }) }],
        }),
        ...(options.root !== undefined && { originalUriBaseIds: { "%SRCROOT%": { uri: options.root } } }),
        results: result.issues.map((i) => ({
          ruleId: i.ruleId,
          ruleIndex: ruleIndex.get(i.ruleId),
          level: level[i.severity],
          message: { text: i.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: artifact(i.location.uri),
                region: {
                  startLine: i.location.range.start.line,
                  startColumn: i.location.range.start.column,
                  endLine: i.location.range.end.line,
                  endColumn: i.location.range.end.column,
                },
              },
              ...(i.location.pointer && {
                logicalLocations: [{ fullyQualifiedName: `${i.api}#${i.location.pointer}`, kind: "member" }],
              }),
            },
          ],
          partialFingerprints: { "apiward/v1": i.fingerprint },
          // SARIF §3.35: accepted issues stay in the log but code scanning hides them.
          ...(i.suppressed && {
            suppressions: [
              {
                kind: "external",
                status: "accepted",
                justification:
                  i.suppressed.kind === "baseline"
                    ? "In the Apiward baseline (existing issue)"
                    : [i.suppressed.reason, i.suppressed.owner && `owner ${i.suppressed.owner}`, i.suppressed.expires && `until ${i.suppressed.expires}`]
                        .filter(Boolean)
                        .join("; "),
              },
            ],
          }),
        })),
      },
    ],
  };
  return JSON.stringify(log, null, 2) + "\n";
}
