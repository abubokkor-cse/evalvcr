// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/core/src/diff.ts
// language: TypeScript | runtime: Node >= 20 (ESM) | deterministic Cassette v1 diff & formatters

import { diffValues } from "./cassette.js";
import type { ReportDiffV1 } from "./mcp-server.js";
import { buildFingerprintEnvelope, canonicalJson } from "./schemas.js";
import { scrubText, scrubValue } from "./scrub.js";
import type {
  CassetteInteractionResponseV1,
  CassetteInteractionV1,
  CassetteV1,
  DriftDiffItem,
} from "./types.js";

export type CassetteDiffStatus = "match" | "drifted" | "missing" | "extra";
export type CassetteDiffFormat = "pretty" | "json" | "markdown";

export interface CassetteDiffField {
  path: string;
  expected: unknown;
  actual: unknown;
}

export interface CassetteDiffEntry {
  seq: number;
  status: CassetteDiffStatus;
  expectedFingerprint?: string;
  actualFingerprint?: string;
  expectedKind?: string;
  actualKind?: string;
  expectedTarget?: string;
  actualTarget?: string;
  diffs: CassetteDiffField[];
  toolSummary?: string;
}

export interface CassetteDiffSummary {
  baselineInteractions: number;
  actualInteractions: number;
  matchedCount: number;
  driftedCount: number;
  missingCount: number;
  extraCount: number;
  totalDiffs: number;
}

export interface CassetteDiffMetadata {
  name: string;
  language: string;
  sdkVersion: string;
  interactions: number;
}

export interface CassetteDiffReport {
  schemaVersion: "evalvcr.diff.v1";
  hasDrift: boolean;
  ignoreResponse: boolean;
  baseline: CassetteDiffMetadata;
  actual: CassetteDiffMetadata;
  summary: CassetteDiffSummary;
  entries: CassetteDiffEntry[];
}

export interface DiffCassettesOptions {
  ignoreResponse?: boolean;
}

export interface FormatDiffOptions {
  compact?: boolean;
}

function buildComparableResponse(
  response: CassetteInteractionResponseV1
): Record<string, unknown> {
  const scrubbed = scrubValue(response);
  if (!scrubbed.mcp) {
    return scrubbed as unknown as Record<string, unknown>;
  }
  const { id: _ignoredId, ...mcpRest } = scrubbed.mcp;
  return {
    ...scrubbed,
    mcp: mcpRest,
  };
}

function normalizeDiffItems(items: DriftDiffItem[]): CassetteDiffField[] {
  return items.map((item) => ({
    path: item.path,
    expected: item.expected === undefined ? null : item.expected,
    actual: item.actual === undefined ? null : item.actual,
  }));
}

function toolSchemas(interaction: CassetteInteractionV1): Map<string, string> | undefined {
  if (
    (interaction.kind !== "mcp.http" && interaction.kind !== "mcp.stdio") ||
    interaction.request.mcp?.method !== "tools/list"
  ) return;
  const result = scrubValue(interaction.response.mcp?.result);
  if (!result || typeof result !== "object" || !("tools" in result) || !Array.isArray(result.tools)) return;
  const schemas = new Map<string, string>();
  for (const tool of result.tools) {
    if (!tool || typeof tool.name !== "string" || schemas.has(tool.name)) return;
    schemas.set(tool.name, canonicalJson(tool.inputSchema ?? null));
  }
  return schemas;
}

function displayToolName(name: string): string {
  // JSON escapes C0 controls. Also escape C1 controls and Unicode line separators.
  return JSON.stringify(name).slice(1, -1).replace(
    /[\u007f-\u009f\u2028\u2029]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")
  );
}

function summarizeTools(before: CassetteInteractionV1, after: CassetteInteractionV1): string | undefined {
  const left = toolSchemas(before);
  const right = toolSchemas(after);
  if (!left || !right) return;
  const groups: [string, string[]][] = [
    ["added", [...right.keys()].filter(name => !left.has(name))],
    ["removed", [...left.keys()].filter(name => !right.has(name))],
    ["inputSchema changed", [...left.keys()].filter(name => right.has(name) && left.get(name) !== right.get(name))],
  ];
  // Use the same ordinal order as Python for MCP names, independent of host locale.
  const compareNames = (a: string, b: string) => {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  };
  const changes = groups.filter(([, names]) => names.length)
    .map(([label, names]) => label + ": " + names.sort(compareNames).map(displayToolName).join(", "));
  if (changes.length) return "Tools " + changes.join("; ");
}

function comparePair(
  seq: number,
  expected: CassetteInteractionV1,
  actual: CassetteInteractionV1,
  ignoreResponse: boolean
): CassetteDiffEntry {
  const expectedEnv = buildFingerprintEnvelope(
    expected.kind,
    expected.provider,
    expected.request
  );
  const actualEnv = buildFingerprintEnvelope(
    actual.kind,
    actual.provider,
    actual.request
  );
  const envDiffs = normalizeDiffItems(diffValues(expectedEnv, actualEnv));
  const responseDiffs = ignoreResponse
    ? []
    : normalizeDiffItems(
        diffValues(
          buildComparableResponse(expected.response),
          buildComparableResponse(actual.response),
          "response"
        )
      );

  const fingerprintMismatch = expected.fingerprint !== actual.fingerprint;
  const combinedDiffs: CassetteDiffField[] = [...envDiffs, ...responseDiffs];

  if (fingerprintMismatch && envDiffs.length === 0) {
    combinedDiffs.unshift({
      path: "fingerprint",
      expected: expected.fingerprint,
      actual: actual.fingerprint,
    });
  }

  const toolSummary = responseDiffs.length ? summarizeTools(expected, actual) : undefined;
  const status: CassetteDiffStatus =
    fingerprintMismatch || combinedDiffs.length > 0 ? "drifted" : "match";

  return {
    seq,
    status,
    expectedFingerprint: expected.fingerprint,
    actualFingerprint: actual.fingerprint,
    expectedKind: expected.kind,
    actualKind: actual.kind,
    expectedTarget: expectedEnv.target as string,
    actualTarget: actualEnv.target as string,
    diffs: combinedDiffs,
    ...(toolSummary ? { toolSummary } : {}),
  };
}

export function diffCassettes(
  baseline: CassetteV1,
  actual: CassetteV1,
  options: DiffCassettesOptions = {}
): CassetteDiffReport {
  const ignoreResponse = options.ignoreResponse === true;
  const maxLen = Math.max(
    baseline.interactions.length,
    actual.interactions.length
  );

  const entries: CassetteDiffEntry[] = [];
  let matchedCount = 0;
  let driftedCount = 0;
  let missingCount = 0;
  let extraCount = 0;
  let totalDiffs = 0;

  for (let i = 0; i < maxLen; i += 1) {
    const exp = baseline.interactions[i];
    const act = actual.interactions[i];

    if (exp && !act) {
      missingCount += 1;
      const expectedEnv = buildFingerprintEnvelope(exp.kind, exp.provider, exp.request);
      const entry: CassetteDiffEntry = {
        seq: i,
        status: "missing",
        expectedFingerprint: exp.fingerprint,
        expectedKind: exp.kind,
        expectedTarget: expectedEnv.target as string,
        diffs: [
          {
            path: `interactions[${i}]`,
            expected: expectedEnv,
            actual: null,
          },
        ],
      };
      totalDiffs += entry.diffs.length;
      entries.push(entry);
      continue;
    }

    if (!exp && act) {
      extraCount += 1;
      const actualEnv = buildFingerprintEnvelope(act.kind, act.provider, act.request);
      const entry: CassetteDiffEntry = {
        seq: i,
        status: "extra",
        actualFingerprint: act.fingerprint,
        actualKind: act.kind,
        actualTarget: actualEnv.target as string,
        diffs: [
          {
            path: `interactions[${i}]`,
            expected: null,
            actual: actualEnv,
          },
        ],
      };
      totalDiffs += entry.diffs.length;
      entries.push(entry);
      continue;
    }

    if (exp && act) {
      const entry = comparePair(i, exp, act, ignoreResponse);
      if (entry.status === "match") {
        matchedCount += 1;
      } else {
        driftedCount += 1;
      }
      totalDiffs += entry.diffs.length;
      entries.push(entry);
    }
  }

  return {
    schemaVersion: "evalvcr.diff.v1",
    hasDrift: driftedCount > 0 || missingCount > 0 || extraCount > 0,
    ignoreResponse,
    baseline: {
      name: scrubText(baseline.name),
      language: baseline.runtime.language,
      sdkVersion: baseline.runtime.sdkVersion,
      interactions: baseline.interactions.length,
    },
    actual: {
      name: scrubText(actual.name),
      language: actual.runtime.language,
      sdkVersion: actual.runtime.sdkVersion,
      interactions: actual.interactions.length,
    },
    summary: {
      baselineInteractions: baseline.interactions.length,
      actualInteractions: actual.interactions.length,
      matchedCount,
      driftedCount,
      missingCount,
      extraCount,
      totalDiffs,
    },
    entries,
  };
}

function summarizeValue(value: unknown, maxLen = 140): string {
  const raw = JSON.stringify(value) ?? "null";
  if (raw.length <= maxLen) {
    return raw;
  }
  return `${raw.slice(0, maxLen - 3)}...`;
}

function escapeMarkdownCell(text: string): string {
  const escaped = text
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'");
  return `\`${escaped}\``;
}

function formatEntryHeader(entry: CassetteDiffEntry): string {
  const kind = entry.actualKind ?? entry.expectedKind ?? "unknown";
  const target = entry.actualTarget ?? entry.expectedTarget ?? "";
  return `#${entry.seq} [${entry.status.toUpperCase()}] ${kind} -> ${target}`;
}

export function formatCassetteDiffPretty(
  report: CassetteDiffReport,
  options: FormatDiffOptions = {}
): string {
  const compact = options.compact === true;
  const verdict = report.hasDrift ? "DRIFT DETECTED" : "CLEAN";
  const { summary } = report;
  const lines: string[] = [
    `evalvcr diff: ${verdict}`,
    `Baseline: ${report.baseline.name} (${report.baseline.language} ${report.baseline.sdkVersion}, ${report.baseline.interactions} interactions)`,
    `Actual:   ${report.actual.name} (${report.actual.language} ${report.actual.sdkVersion}, ${report.actual.interactions} interactions)`,
    `Summary:  matched=${summary.matchedCount} | drifted=${summary.driftedCount} | missing=${summary.missingCount} | extra=${summary.extraCount} | diffs=${summary.totalDiffs}`,
  ];

  if (report.ignoreResponse) {
    lines.push("Scope:    request envelopes & fingerprints only (--ignore-response)");
  }

  if (compact) {
    const changed = report.entries.filter((entry) => entry.status !== "match");
    if (changed.length === 0) {
      lines.push("  No drifted, missing, or extra interactions.");
      return `${lines.join("\n")}\n`;
    }
    for (const entry of changed) {
      const paths = entry.diffs.map((d) => d.path).slice(0, 5).join(", ");
      const more = entry.diffs.length > 5 ? `, +${entry.diffs.length - 5} more` : "";
      const pathDetail = paths ? ` (${paths}${more})` : "";
      lines.push(`  ${formatEntryHeader(entry)}${pathDetail}`);
      if (entry.toolSummary) lines.push(`    ${entry.toolSummary}`);
    }
    return `${lines.join("\n")}\n`;
  }

  for (const entry of report.entries) {
    if (entry.status === "match") {
      lines.push(`  [MATCH]   #${entry.seq} [${entry.expectedKind}] ${entry.expectedTarget}`);
      continue;
    }
    lines.push(`  ${formatEntryHeader(entry)}`);
    if (entry.toolSummary) lines.push(`    ${entry.toolSummary}`);
    if (
      entry.expectedFingerprint &&
      entry.actualFingerprint &&
      entry.expectedFingerprint !== entry.actualFingerprint
    ) {
      lines.push(
        `    fp: ${entry.expectedFingerprint.slice(0, 12)} -> ${entry.actualFingerprint.slice(0, 12)}`
      );
    }
    for (const diff of entry.diffs) {
      lines.push(`    path: ${diff.path}`);
      lines.push(`      - expected: ${summarizeValue(diff.expected)}`);
      lines.push(`      + actual:   ${summarizeValue(diff.actual)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatCassetteDiffMarkdown(
  report: CassetteDiffReport,
  options: FormatDiffOptions = {}
): string {
  const compact = options.compact === true;
  const badge = report.hasDrift ? "DRIFT DETECTED" : "CLEAN";
  const { summary } = report;
  const lines: string[] = [
    `## evalvcr Cassette Diff: ${badge}`,
    "",
    `- **Baseline:** \`${report.baseline.name}\` (${report.baseline.language} ${report.baseline.sdkVersion}, ${report.baseline.interactions} interactions)`,
    `- **Actual:** \`${report.actual.name}\` (${report.actual.language} ${report.actual.sdkVersion}, ${report.actual.interactions} interactions)`,
    `- **Summary:** ${summary.matchedCount} matched · ${summary.driftedCount} drifted · ${summary.missingCount} missing · ${summary.extraCount} extra (${summary.totalDiffs} field diff(s))`,
  ];

  if (report.ignoreResponse) {
    lines.push("- **Mode:** Request envelopes & fingerprints only (`--ignore-response`)");
  }

  const changedEntries = report.entries.filter((e) => e.status !== "match");
  if (changedEntries.length === 0) {
    lines.push("", "All recorded interactions match with zero drift.");
    return `${lines.join("\n")}\n`;
  }

  if (compact) {
    lines.push(
      "",
      "| Seq | Status | Kind | Target | Diffs |",
      "| ---: | :--- | :--- | :--- | :--- |"
    );
    for (const entry of changedEntries) {
      const kind = entry.actualKind ?? entry.expectedKind ?? "unknown";
      const target = entry.actualTarget ?? entry.expectedTarget ?? "";
      const summaryText =
        entry.toolSummary ??
        `${entry.diffs.length} diff(s): ${entry.diffs.map((d) => d.path).slice(0, 4).join(", ")}`;
      lines.push(
        `| ${entry.seq} | ${entry.status.toUpperCase()} | ${escapeMarkdownCell(kind)} | ${escapeMarkdownCell(target)} | ${escapeMarkdownCell(summaryText)} |`
      );
    }
    return `${lines.join("\n")}\n`;
  }

  lines.push(
    "",
    "| Seq | Status | Kind | Target | Field | Expected | Actual |",
    "| ---: | :--- | :--- | :--- | :--- | :--- | :--- |"
  );

  for (const entry of changedEntries) {
    const kind = entry.actualKind ?? entry.expectedKind ?? "unknown";
    const target = entry.actualTarget ?? entry.expectedTarget ?? "";
    if (entry.toolSummary) {
      lines.push(`| ${entry.seq} | ${entry.status.toUpperCase()} | ${escapeMarkdownCell(kind)} | ${escapeMarkdownCell(target)} | ${escapeMarkdownCell(entry.toolSummary)} | | |`);
    }
    for (const diff of entry.diffs) {
      lines.push(
        `| ${entry.seq} | ${entry.status.toUpperCase()} | ${escapeMarkdownCell(kind)} | ${escapeMarkdownCell(target)} | ${escapeMarkdownCell(diff.path)} | ${escapeMarkdownCell(summarizeValue(diff.expected, 96))} | ${escapeMarkdownCell(summarizeValue(diff.actual, 96))} |`
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatCassetteDiff(
  report: CassetteDiffReport,
  format: CassetteDiffFormat,
  options: FormatDiffOptions = {}
): string {
  if (format === "json") {
    const payload =
      options.compact === true
        ? {
            ...report,
            entries: report.entries.filter((entry) => entry.status !== "match"),
          }
        : report;
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  if (format === "markdown") {
    return formatCassetteDiffMarkdown(report, options);
  }
  return formatCassetteDiffPretty(report, options);
}

function formatSignedDelta(value: number, digits = 4): string {
  const fixed = Number.isInteger(value) ? String(value) : value.toFixed(digits);
  return value > 0 ? `+${fixed}` : fixed;
}

export function formatReportDiffPretty(
  report: ReportDiffV1,
  options: FormatDiffOptions = {}
): string {
  const compact = options.compact === true;
  const verdict = report.hasRegression ? "REGRESSION DETECTED" : "CLEAN";
  const { baseline, current, deltas, counts } = report;
  const lines: string[] = [
    `evalvcr diff: ${verdict}`,
    `Baseline: ${scrubText(baseline.runId)} (${baseline.status}, ${baseline.casesPassed}/${baseline.casesTotal} passed, avgScore=${baseline.averageScore.toFixed(4)}, passRate=${(baseline.passRate * 100).toFixed(1)}%, findings=${baseline.findingsCount})`,
    `Current:  ${scrubText(current.runId)} (${current.status}, ${current.casesPassed}/${current.casesTotal} passed, avgScore=${current.averageScore.toFixed(4)} [${formatSignedDelta(deltas.averageScore)}], passRate=${(current.passRate * 100).toFixed(1)}% [${formatSignedDelta(deltas.passRate * 100, 1)}%], findings=${current.findingsCount})`,
    `Summary:  regressed=${counts.regressedCases} | improved=${counts.improvedCases} | unchanged=${counts.unchangedCases} | added=${counts.addedCases} | removed=${counts.removedCases} | newFindings=${counts.newFindings} | resolvedFindings=${counts.resolvedFindings}`,
  ];

  const newlyFailingAdded = report.addedCases.filter((c) => !c.passed);

  if (compact) {
    if (
      report.regressions.length === 0 &&
      newlyFailingAdded.length === 0 &&
      report.newFindings.length === 0
    ) {
      lines.push("  No regressions or newly failing cases.");
      return `${lines.join("\n")}\n`;
    }
    for (const item of report.regressions) {
      const statusNote = item.statusChanged
        ? ` (${item.baselinePassed ? "PASS" : "FAIL"} -> ${item.currentPassed ? "PASS" : "FAIL"})`
        : "";
      lines.push(
        `  [REGRESSED] ${scrubText(item.suite)} / ${scrubText(item.caseName)}: ${item.baselineScore.toFixed(4)} -> ${item.currentScore.toFixed(4)} (${formatSignedDelta(item.scoreDelta)})${statusNote}`
      );
    }
    for (const item of newlyFailingAdded) {
      lines.push(
        `  [NEW FAIL]  ${scrubText(item.suite)} / ${scrubText(item.caseName)}: score=${item.score.toFixed(4)}`
      );
    }
    for (const finding of report.newFindings) {
      lines.push(
        `  [FINDING]   [${finding.severity.toUpperCase()}] ${scrubText(finding.ruleId)}: ${scrubText(finding.message)}`
      );
    }
    return `${lines.join("\n")}\n`;
  }

  for (const item of report.regressions) {
    lines.push(
      `  [REGRESSED] ${scrubText(item.suite)} / ${scrubText(item.caseName)}: ${item.baselineScore.toFixed(4)} -> ${item.currentScore.toFixed(4)} (${formatSignedDelta(item.scoreDelta)}) [${item.baselinePassed ? "PASS" : "FAIL"} -> ${item.currentPassed ? "PASS" : "FAIL"}]`
    );
  }
  for (const item of report.improvements) {
    lines.push(
      `  [IMPROVED]  ${scrubText(item.suite)} / ${scrubText(item.caseName)}: ${item.baselineScore.toFixed(4)} -> ${item.currentScore.toFixed(4)} (${formatSignedDelta(item.scoreDelta)}) [${item.baselinePassed ? "PASS" : "FAIL"} -> ${item.currentPassed ? "PASS" : "FAIL"}]`
    );
  }
  for (const item of report.addedCases) {
    lines.push(
      `  [ADDED]     ${scrubText(item.suite)} / ${scrubText(item.caseName)}: score=${item.score.toFixed(4)} [${item.passed ? "PASS" : "FAIL"}]`
    );
  }
  for (const item of report.removedCases) {
    lines.push(
      `  [REMOVED]   ${scrubText(item.suite)} / ${scrubText(item.caseName)}: score=${item.score.toFixed(4)} [${item.passed ? "PASS" : "FAIL"}]`
    );
  }
  for (const finding of report.newFindings) {
    lines.push(
      `  [NEW FINDING] [${finding.severity.toUpperCase()}] ${scrubText(finding.ruleId)}: ${scrubText(finding.message)}`
    );
  }
  for (const finding of report.resolvedFindings) {
    lines.push(
      `  [RESOLVED]  [${finding.severity.toUpperCase()}] ${scrubText(finding.ruleId)}: ${scrubText(finding.message)}`
    );
  }
  if (
    report.regressions.length === 0 &&
    report.improvements.length === 0 &&
    report.addedCases.length === 0 &&
    report.removedCases.length === 0 &&
    report.newFindings.length === 0 &&
    report.resolvedFindings.length === 0
  ) {
    lines.push("  All cases and findings match with zero changes.");
  }

  return `${lines.join("\n")}\n`;
}

export function formatReportDiffMarkdown(
  report: ReportDiffV1,
  options: FormatDiffOptions = {}
): string {
  const compact = options.compact === true;
  const badge = report.hasRegression ? "REGRESSION DETECTED" : "CLEAN";
  const { baseline, current, counts } = report;
  const lines: string[] = [
    `## evalvcr Report Diff: ${badge}`,
    "",
    `- **Baseline:** \`${scrubText(baseline.runId)}\` (${baseline.casesPassed}/${baseline.casesTotal} passed, avgScore=${baseline.averageScore.toFixed(4)})`,
    `- **Current:** \`${scrubText(current.runId)}\` (${current.casesPassed}/${current.casesTotal} passed, avgScore=${current.averageScore.toFixed(4)})`,
    `- **Summary:** ${counts.regressedCases} regressed · ${counts.improvedCases} improved · ${counts.unchangedCases} unchanged · ${counts.addedCases} added · ${counts.removedCases} removed · ${counts.newFindings} new finding(s)`,
  ];

  const newlyFailingAdded = report.addedCases.filter((c) => !c.passed);
  const rows: string[] = [];

  for (const item of report.regressions) {
    rows.push(
      `| REGRESSED | ${escapeMarkdownCell(scrubText(item.suite))} | ${escapeMarkdownCell(scrubText(item.caseName))} | ${item.baselineScore.toFixed(4)} -> ${item.currentScore.toFixed(4)} (${formatSignedDelta(item.scoreDelta)}) |`
    );
  }
  if (compact) {
    for (const item of newlyFailingAdded) {
      rows.push(
        `| NEW FAIL | ${escapeMarkdownCell(scrubText(item.suite))} | ${escapeMarkdownCell(scrubText(item.caseName))} | ${item.score.toFixed(4)} |`
      );
    }
  } else {
    for (const item of report.improvements) {
      rows.push(
        `| IMPROVED | ${escapeMarkdownCell(scrubText(item.suite))} | ${escapeMarkdownCell(scrubText(item.caseName))} | ${item.baselineScore.toFixed(4)} -> ${item.currentScore.toFixed(4)} (${formatSignedDelta(item.scoreDelta)}) |`
      );
    }
    for (const item of report.addedCases) {
      rows.push(
        `| ADDED | ${escapeMarkdownCell(scrubText(item.suite))} | ${escapeMarkdownCell(scrubText(item.caseName))} | ${item.score.toFixed(4)} (${item.passed ? "PASS" : "FAIL"}) |`
      );
    }
    for (const item of report.removedCases) {
      rows.push(
        `| REMOVED | ${escapeMarkdownCell(scrubText(item.suite))} | ${escapeMarkdownCell(scrubText(item.caseName))} | ${item.score.toFixed(4)} (${item.passed ? "PASS" : "FAIL"}) |`
      );
    }
  }

  if (rows.length === 0 && report.newFindings.length === 0) {
    lines.push(
      "",
      compact
        ? "No regressions or newly failing cases."
        : "All cases and findings match with zero changes."
    );
    return `${lines.join("\n")}\n`;
  }

  if (rows.length > 0) {
    lines.push(
      "",
      "| Status | Suite | Case | Score |",
      "| :--- | :--- | :--- | :--- |",
      ...rows
    );
  }
  if (report.newFindings.length > 0) {
    lines.push("", "### New Findings", "");
    for (const finding of report.newFindings) {
      lines.push(
        `- **[${finding.severity.toUpperCase()}]** \`${scrubText(finding.ruleId)}\`: ${scrubText(finding.message)}`
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

export function formatReportDiff(
  report: ReportDiffV1,
  format: CassetteDiffFormat,
  options: FormatDiffOptions = {}
): string {
  if (format === "json") {
    const payload =
      options.compact === true
        ? {
            schemaVersion: report.schemaVersion,
            hasRegression: report.hasRegression,
            baseline: report.baseline,
            current: report.current,
            deltas: report.deltas,
            counts: report.counts,
            regressions: report.regressions,
            newlyFailingCases: report.addedCases.filter((c) => !c.passed),
            newFindings: report.newFindings,
          }
        : report;
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  if (format === "markdown") {
    return formatReportDiffMarkdown(report, options);
  }
  return formatReportDiffPretty(report, options);
}
