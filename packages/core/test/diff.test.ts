// packages/core/test/diff.test.ts
// language: TypeScript | runtime: Vitest | unit, CLI E2E & cross-language parity tests for `evalvcr diff`

import { spawnSync } from "node:child_process";
import { findPython } from "./python-bin.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  diffCassettes,
  formatCassetteDiff,
  formatReportDiff,
  type CassetteDiffReport,
} from "../src/diff.js";
import { diffReports } from "../src/mcp-server.js";
import { computeFingerprint } from "../src/schemas.js";
import type { CassetteInteractionV1, CassetteV1, ReportV1 } from "../src/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, "../dist/cli.js");
const pySrcPath = resolve(here, "../../../python/evalvcr/src");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "evalvcr-diff-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeInteraction(
  seq: number,
  overrides: Partial<CassetteInteractionV1> = {}
): CassetteInteractionV1 {
  const kind = overrides.kind ?? "llm.chat";
  const provider = overrides.provider ?? "openai";
  const request = overrides.request ?? {
    method: "POST",
    target: "/v1/chat/completions",
    body: {
      model: "gpt-4o-mini",
      temperature: 0,
      messages: [{ role: "user", content: "Check refund policy" }],
    },
    sdk: {
      adapter: "openai",
      model: "gpt-4o-mini",
      operation: "chat.completions.create",
    },
  };
  const response = overrides.response ?? {
    status: 200,
    sdk: {
      text: "Refunds are eligible within 30 days.",
      toolCalls: [{ name: "get_invoice", args: { invoiceId: "inv_901", amountUsd: 49 } }],
    },
  };
  return {
    seq,
    kind,
    provider,
    fingerprint: overrides.fingerprint ?? computeFingerprint(kind, provider, request),
    timestamp: overrides.timestamp ?? "2026-12-06T00:00:00.000Z",
    durationMs: overrides.durationMs ?? 12,
    request,
    response,
  };
}

function makeCassette(
  name: string,
  interactions: CassetteInteractionV1[],
  language: "typescript" | "python" = "typescript"
): CassetteV1 {
  return {
    schemaVersion: "evalvcr.cassette.v1",
    id: `cass-${name}`,
    name,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    runtime: {
      language,
      sdkVersion: "0.1.2",
    },
    scrubbing: {
      enabled: true,
      redactedCount: 0,
      rulesApplied: [],
    },
    interactions,
  };
}

describe("evalvcr diff engine", () => {
  it("reports clean match for semantically equivalent cassettes ignoring key order, -0, and MCP JSON-RPC id", () => {
    const baseIx = makeInteraction(0, {
      kind: "mcp.stdio",
      provider: "mcp-billing",
      request: {
        target: "tools/call:get_invoice",
        mcp: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { arguments: { a: 1, b: 0 }, name: "get_invoice" },
          transport: "stdio",
        },
      },
      response: {
        mcp: {
          jsonrpc: "2.0",
          id: 1,
          result: { amountUsd: 49, refundable: true },
        },
      },
    });
    const actualIx = makeInteraction(0, {
      kind: "mcp.stdio",
      provider: "mcp-billing",
      request: {
        target: "tools/call:get_invoice",
        mcp: {
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "get_invoice", arguments: { b: -0, a: 1 } },
          transport: "stdio",
        },
      },
      response: {
        mcp: {
          jsonrpc: "2.0",
          id: 99,
          result: { refundable: true, amountUsd: 49 },
        },
      },
    });

    const report = diffCassettes(
      makeCassette("base", [baseIx], "typescript"),
      makeCassette("actual", [actualIx], "python")
    );
    expect(report.schemaVersion).toBe("evalvcr.diff.v1");
    expect(report.hasDrift).toBe(false);
    expect(report.summary).toEqual({
      baselineInteractions: 1,
      actualInteractions: 1,
      matchedCount: 1,
      driftedCount: 0,
      missingCount: 0,
      extraCount: 0,
      totalDiffs: 0,
    });
    expect(formatCassetteDiff(report, "pretty")).toContain("evalvcr diff: CLEAN");
    expect(formatCassetteDiff(report, "markdown")).toContain("zero drift");
  });

  it("detects drifted request/response fields, missing/extra interactions, supports --ignore-response, and scrubs raw secrets", () => {
    const base0 = makeInteraction(0);
    const act0 = makeInteraction(0, {
      request: {
        ...base0.request,
        body: {
          model: "gpt-4o",
          temperature: 0.7,
          messages: [{ role: "user", content: "Check refund policy" }],
        },
        sdk: {
          adapter: "openai",
          model: "gpt-4o",
          operation: "chat.completions.create",
        },
      },
      response: {
        status: 200,
        sdk: {
          text: "Contact alice@example.com with sk-1234567890abcdefghijklmnop",
          toolCalls: [{ name: "get_invoice", args: { invoiceId: "inv_901", amountUsd: 490 } }],
        },
      },
    });
    const extra1 = makeInteraction(1, {
      kind: "http.fetch",
      provider: "fetch",
      request: { method: "POST", target: "https://api.example.com/audit", body: { ok: true } },
      response: { status: 201 },
    });

    const fullReport = diffCassettes(
      makeCassette("baseline", [base0]),
      makeCassette("actual", [act0, extra1])
    );
    expect(fullReport.hasDrift).toBe(true);
    expect(fullReport.summary.driftedCount).toBe(1);
    expect(fullReport.summary.extraCount).toBe(1);
    expect(fullReport.summary.missingCount).toBe(0);

    const driftPaths = fullReport.entries[0]?.diffs.map((d) => d.path) ?? [];
    expect(driftPaths).toContain("body.temperature");
    expect(driftPaths).toContain("sdk.model");
    expect(driftPaths).toContain("response.sdk.toolCalls[0].args.amountUsd");

    // Secrets & emails must be scrubbed in emitted diff values
    const serialized = formatCassetteDiff(fullReport, "json");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(serialized).toContain("[REDACTED:PII]");
    expect(serialized).toContain("[REDACTED:SECRET]");

    // --ignore-response skips response diffs when request envelope matches
    const sameReqDiffResp = makeInteraction(0, {
      request: base0.request,
      response: { status: 200, sdk: { text: "Different phrasing" } },
    });
    const reqOnly = diffCassettes(
      makeCassette("baseline", [base0]),
      makeCassette("actual", [sameReqDiffResp]),
      { ignoreResponse: true }
    );
    expect(reqOnly.hasDrift).toBe(false);
    expect(reqOnly.ignoreResponse).toBe(true);
    expect(formatCassetteDiff(reqOnly, "pretty")).toContain("--ignore-response");

    // Missing interaction when actual is shorter than baseline
    const missingReport = diffCassettes(
      makeCassette("baseline", [base0, extra1]),
      makeCassette("actual", [base0])
    );
    expect(missingReport.hasDrift).toBe(true);
    expect(missingReport.summary.matchedCount).toBe(1);
    expect(missingReport.summary.missingCount).toBe(1);
    expect(missingReport.entries[1]?.status).toBe("missing");
  });

  it("escapes backslashes, Markdown table delimiters, and newlines cleanly", () => {
    const base0 = makeInteraction(0, {
      response: { status: 200, sdk: { text: "a\\|b\n`code`" } },
    });
    const act0 = makeInteraction(0, {
      response: { status: 200, sdk: { text: "x|y\n`next`" } },
    });
    const md = formatCassetteDiff(
      diffCassettes(makeCassette("b", [base0]), makeCassette("a", [act0])),
      "markdown"
    );
    expect(md).toContain("## evalvcr Cassette Diff: DRIFT DETECTED");
    expect(md).toContain("\\\\");
    expect(md).toContain("\\|");
    const tableRows = md
      .split("\n")
      .filter((line) => line.startsWith("| 0 |"));
    expect(tableRows).toHaveLength(1);
  });

  it("handles repeated PEM markers in linear time without backtracking", () => {
    const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const hostile = `${marker.repeat(2000)}PRIVATE KEY-----`;
    const base0 = makeInteraction(0, {
      response: { status: 200, sdk: { text: hostile } },
    });
    const start = Date.now();
    const report = diffCassettes(makeCassette("b", [base0]), makeCassette("a", [base0]));
    expect(report.hasDrift).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("evalvcr diff CLI & TS/Python parity", () => {
  it("exits 0 on clean match, 1 on drift, writes --output markdown, and exits 2 without stack traces on invalid inputs", () => {
    const dir = makeTempDir();
    const basePath = join(dir, "baseline.evalvcr.json");
    const samePath = join(dir, "same.evalvcr.json");
    const driftPath = join(dir, "drifted.evalvcr.json");
    const outMdPath = join(dir, "diff.md");
    const badJsonPath = join(dir, "bad.json");
    const wrongSchemaPath = join(dir, "wrong.json");

    const baseIx = makeInteraction(0);
    const driftedIx = makeInteraction(0, {
      request: {
        ...baseIx.request,
        body: {
          model: "gpt-4o",
          temperature: 0.5,
          messages: [{ role: "user", content: "Check refund policy" }],
        },
        sdk: { adapter: "openai", model: "gpt-4o", operation: "chat.completions.create" },
      },
    });

    writeFileSync(basePath, JSON.stringify(makeCassette("base", [baseIx]), null, 2));
    writeFileSync(samePath, JSON.stringify(makeCassette("same", [baseIx], "python"), null, 2));
    writeFileSync(driftPath, JSON.stringify(makeCassette("drift", [driftedIx], "python"), null, 2));
    writeFileSync(badJsonPath, "{not valid json");
    writeFileSync(wrongSchemaPath, JSON.stringify({ schemaVersion: "wrong" }));

    // Exit 0 on clean match
    const cleanProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, samePath, "--json"],
      { encoding: "utf8" }
    );
    expect(cleanProc.status, cleanProc.stderr).toBe(0);
    const cleanJson = JSON.parse(cleanProc.stdout) as CassetteDiffReport;
    expect(cleanJson.hasDrift).toBe(false);
    expect(cleanJson.summary.matchedCount).toBe(1);

    // Exit 1 on drift + --format markdown --output
    const driftProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, driftPath, "--format", "markdown", "--output", outMdPath],
      { encoding: "utf8" }
    );
    expect(driftProc.status, driftProc.stderr).toBe(1);
    const mdText = readFileSync(outMdPath, "utf8");
    expect(mdText).toContain("DRIFT DETECTED");
    expect(mdText).toContain("body.temperature");

    // Cross-language JSON parity with Python CLI when python is available
    const py = findPython();
    if (py) {
      const tsJsonProc = spawnSync(
        process.execPath,
        [cliPath, "diff", basePath, driftPath, "--json"],
        { encoding: "utf8" }
      );
      const pyEnv = {
        ...process.env,
        PYTHONPATH: process.env.PYTHONPATH
          ? `${pySrcPath}${process.platform === "win32" ? ";" : ":"}${process.env.PYTHONPATH}`
          : pySrcPath,
        PYTHONIOENCODING: "utf-8",
      };
      const pyJsonProc = spawnSync(
        py,
        ["-m", "evalvcr", "diff", basePath, driftPath, "--json"],
        { encoding: "utf8", env: pyEnv }
      );
      expect(tsJsonProc.status).toBe(1);
      expect(pyJsonProc.status, pyJsonProc.stderr).toBe(1);
      expect(JSON.parse(pyJsonProc.stdout)).toEqual(JSON.parse(tsJsonProc.stdout));
    }

    // Exit 2 on missing file, malformed JSON, invalid schema, missing args, directory path
    for (const badArgs of [
      ["diff", basePath],
      ["diff", join(dir, "nope.json"), basePath],
      ["diff", badJsonPath, basePath],
      ["diff", basePath, wrongSchemaPath],
      ["diff", dir, basePath],
    ]) {
      const errProc = spawnSync(process.execPath, [cliPath, ...badArgs], {
        encoding: "utf8",
      });
      expect(errProc.status).toBe(2);
      expect(errProc.stderr).toContain("evalvcr:");
      expect(errProc.stderr).not.toMatch(/^\s+at\s+/m);
    }
  }, 15_000);
});


it("scrubs metadata and targets for every diff status and format", () => {
  const secret = "sk-" + "a".repeat(48);
  const one = makeInteraction(0, {request: {target: `https://example.test/${secret}`}});
  const two = makeInteraction(1, {request: {target: `https://example.test/${secret}?x=1`}});
  const baseline = makeCassette(secret, [one, one, one]);
  const actual = makeCassette(secret, [one, two, one, one]);
  for (const pair of [[baseline, actual], [actual, baseline]] as const) {
    const report = diffCassettes(...pair);
    for (const format of ["json", "pretty", "markdown"] as const) {
      expect(formatCassetteDiff(report, format)).not.toContain(secret);
    }
  }
});

it.each(["mcp.stdio", "mcp.http"] as const)("summarizes %s tools/list changes across runtimes", (kind) => {
  const cassette = (tools: unknown[]) => makeCassette("tools", [makeInteraction(0, {
    kind,
    provider: "mcp-demo",
    request: { target: "tools/list", mcp: {
      jsonrpc: "2.0", method: "tools/list", transport: kind === "mcp.http" ? "streamable-http" : "stdio",
    } },
    response: { mcp: { jsonrpc: "2.0", result: { tools } } },
  })]);
  const base = cassette([{ name: "old" }, { name: "edit", inputSchema: { type: "object" } },
    { name: "stable", inputSchema: { type: "object", properties: {} } }]);
  const actual = cassette([{ name: "stable", inputSchema: { properties: {}, type: "object" } },
    { name: "new" }, { name: "Zebra" }, { name: "\ue000" }, { name: "\u{10000}" },
    { name: "safe\nline\u001b\u0085" }, { name: "edit", inputSchema: { type: "string" } }]);
  const report = diffCassettes(base, actual);
  for (const fmt of ["pretty", "markdown"] as const) {
    const output = formatCassetteDiff(report, fmt);
    expect(output).not.toContain("safe\nline");
    expect(output).toContain("\u{10000}, \ue000; removed: old; inputSchema changed: edit");
  }
  expect(report.entries[0]?.toolSummary).toContain("safe\\nline\\u001b\\u0085");
  expect(diffCassettes(base, actual, { ignoreResponse: true }).hasDrift).toBe(false);
  const py = findPython();
  if (py) {
    const dir = makeTempDir();
    const paths = [base, actual].map((data, i) => {
      const path = join(dir, i + ".json");
      writeFileSync(path, JSON.stringify(data));
      return path;
    });
    const result = spawnSync(py, ["-m", "evalvcr", "diff", ...paths, "--json"], {
      encoding: "utf8", env: { ...process.env, PYTHONPATH: pySrcPath },
    });
    expect(result.status, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual(report);
  }
});

function makeReport(
  runId: string,
  cases: Array<{ name: string; score: number; passed: boolean }>
): ReportV1 {
  const casesPassed = cases.filter((c) => c.passed).length;
  const casesFailed = cases.length - casesPassed;
  const avgScore =
    cases.length === 0
      ? 0
      : cases.reduce((acc, c) => acc + c.score, 0) / cases.length;
  const passRate = cases.length === 0 ? 0 : casesPassed / cases.length;
  const status = casesFailed > 0 ? "failed" : "passed";
  return {
    schemaVersion: "evalvcr.report.v1",
    runId,
    createdAt: "2026-01-01T00:00:00.000Z",
    durationMs: 12,
    mode: "replay",
    runtime: { language: "typescript", version: "0.4.1" },
    threshold: 0.7,
    status,
    exitCode: status === "passed" ? 0 : 1,
    summary: {
      suitesTotal: 1,
      suitesPassed: casesFailed === 0 ? 1 : 0,
      casesTotal: cases.length,
      casesPassed,
      casesFailed,
      trialsTotal: cases.length,
      averageScore: avgScore,
      passRate,
      totalDurationMs: 12,
      totalTokens: 100,
      totalCostUsd: 0.001,
      findingsCount: 0,
      findingsBySeverity: { error: 0, warning: 0, info: 0 },
    },
    suites: [
      {
        name: "support-suite",
        passed: casesFailed === 0,
        averageScore: avgScore,
        durationMs: 12,
        cases: cases.map((c) => ({
          name: c.name,
          input: c.name,
          passed: c.passed,
          averageScore: c.score,
          passRate: c.passed ? 1 : 0,
          trials: [
            {
              trialIndex: 0,
              passed: c.passed,
              score: c.score,
              durationMs: 4,
              scores: [
                {
                  name: "exact",
                  score: c.score,
                  passed: c.passed,
                },
              ],
              findings: [],
            },
          ],
          findings: [],
        })),
      },
    ],
    findings: [],
  };
}

describe("evalvcr diff --compact", () => {
  it("documents --compact in `evalvcr diff --help`", () => {
    const proc = spawnSync(process.execPath, [cliPath, "diff", "--help"], {
      encoding: "utf8",
    });
    expect(proc.status, proc.stderr).toBe(0);
    expect(proc.stdout).toContain("--compact");
  });

  it("prints a concise summary for identical and regressed Report v1 files with correct exit codes", () => {
    const dir = makeTempDir();
    const basePath = join(dir, "baseline-report.json");
    const samePath = join(dir, "same-report.json");
    const regressedPath = join(dir, "regressed-report.json");

    const baseline = makeReport("run-base", [
      { name: "stable-case", score: 1.0, passed: true },
      { name: "improved-case", score: 0.5, passed: false },
      { name: "regressed-case", score: 0.95, passed: true },
    ]);
    const regressed = makeReport("run-curr", [
      { name: "stable-case", score: 1.0, passed: true },
      { name: "improved-case", score: 0.9, passed: true },
      { name: "regressed-case", score: 0.2, passed: false },
      { name: "new-failing-case", score: 0.1, passed: false },
    ]);

    writeFileSync(basePath, JSON.stringify(baseline, null, 2));
    writeFileSync(samePath, JSON.stringify(baseline, null, 2));
    writeFileSync(regressedPath, JSON.stringify(regressed, null, 2));

    // Identical reports with --compact -> exit 0
    const cleanProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, samePath, "--compact"],
      { encoding: "utf8" }
    );
    expect(cleanProc.status, cleanProc.stderr).toBe(0);
    expect(cleanProc.stdout).toContain("evalvcr diff: CLEAN");
    expect(cleanProc.stdout).toContain("No regressions or newly failing cases.");
    expect(cleanProc.stdout).not.toContain("stable-case");

    // Regressed reports with --compact -> exit 1, omits improved/unchanged cases
    const compactProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, regressedPath, "--compact"],
      { encoding: "utf8" }
    );
    expect(compactProc.status, compactProc.stderr).toBe(1);
    expect(compactProc.stdout).toContain("evalvcr diff: REGRESSION DETECTED");
    expect(compactProc.stdout).toContain("regressed=1");
    expect(compactProc.stdout).toContain("[REGRESSED] support-suite / regressed-case");
    expect(compactProc.stdout).toContain("[NEW FAIL]  support-suite / new-failing-case");
    expect(compactProc.stdout).not.toContain("improved-case");
    expect(compactProc.stdout).not.toContain("stable-case");

    // Non-compact default includes improved cases too
    const fullProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, regressedPath],
      { encoding: "utf8" }
    );
    expect(fullProc.status, fullProc.stderr).toBe(1);
    expect(fullProc.stdout).toContain("[IMPROVED]  support-suite / improved-case");

    // Markdown & JSON compact formats
    const mdProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, regressedPath, "--compact", "--format", "markdown"],
      { encoding: "utf8" }
    );
    expect(mdProc.status, mdProc.stderr).toBe(1);
    expect(mdProc.stdout).toContain("REGRESSED");
    expect(mdProc.stdout).toContain("regressed-case");
    expect(mdProc.stdout).not.toContain("improved-case");

    const jsonProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, regressedPath, "--compact", "--json"],
      { encoding: "utf8" }
    );
    expect(jsonProc.status, jsonProc.stderr).toBe(1);
    const parsed = JSON.parse(jsonProc.stdout) as {
      hasRegression: boolean;
      regressions: unknown[];
      newlyFailingCases: unknown[];
      improvements?: unknown[];
    };
    expect(parsed.hasRegression).toBe(true);
    expect(parsed.regressions).toHaveLength(1);
    expect(parsed.newlyFailingCases).toHaveLength(1);
    expect(parsed.improvements).toBeUndefined();

    // Mismatched artifact types -> exit 2
    const cassettePath = join(dir, "cassette.evalvcr.json");
    writeFileSync(
      cassettePath,
      JSON.stringify(makeCassette("c", [makeInteraction(0)]), null, 2)
    );
    const mismatchProc = spawnSync(
      process.execPath,
      [cliPath, "diff", basePath, cassettePath, "--compact"],
      { encoding: "utf8" }
    );
    expect(mismatchProc.status).toBe(2);
    expect(mismatchProc.stderr).toContain("evalvcr:");
  }, 15_000);

  it("omits matched interactions for Cassette v1 files with --compact", () => {
    const base0 = makeInteraction(0);
    const base1 = makeInteraction(1);
    const drifted1 = makeInteraction(1, {
      response: { status: 500, sdk: { text: "boom" } },
    });

    const cleanReport = diffCassettes(
      makeCassette("base", [base0, base1]),
      makeCassette("same", [base0, base1])
    );
    const cleanCompact = formatCassetteDiff(cleanReport, "pretty", { compact: true });
    expect(cleanCompact).toContain("evalvcr diff: CLEAN");
    expect(cleanCompact).not.toContain("[MATCH]");
    expect(cleanCompact).toContain("No drifted, missing, or extra interactions.");

    const driftedReport = diffCassettes(
      makeCassette("base", [base0, base1]),
      makeCassette("curr", [base0, drifted1])
    );
    const driftedCompactPretty = formatCassetteDiff(driftedReport, "pretty", {
      compact: true,
    });
    expect(driftedCompactPretty).toContain("evalvcr diff: DRIFT DETECTED");
    expect(driftedCompactPretty).not.toContain("[MATCH]");
    expect(driftedCompactPretty).toContain("#1 [DRIFTED]");

    const driftedCompactJson = JSON.parse(
      formatCassetteDiff(driftedReport, "json", { compact: true })
    ) as CassetteDiffReport;
    expect(driftedCompactJson.entries).toHaveLength(1);
    expect(driftedCompactJson.entries[0]?.seq).toBe(1);
  });

  it("scrubs secrets in formatted Report v1 diffs", () => {
    const secret = "sk-" + "z".repeat(48);
    const base = makeReport(`run-${secret}`, [
      { name: `case-${secret}`, score: 1.0, passed: true },
    ]);
    const curr = makeReport(`run-${secret}`, [
      { name: `case-${secret}`, score: 0.1, passed: false },
    ]);
    const diff = diffReports(base, curr);
    for (const fmt of ["pretty", "markdown", "json"] as const) {
      expect(formatReportDiff(diff, fmt, { compact: true })).not.toContain(secret);
    }
  });
});
