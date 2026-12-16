#!/usr/bin/env node
// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/core/src/cli.ts
// language: TypeScript | runtime: Node >= 20 (ESM) | evalvcr CLI entrypoint

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  diffCassettes,
  formatCassetteDiff,
  formatReportDiff,
  type CassetteDiffFormat,
} from "./diff.js";
import { initProject } from "./init.js";
import { diffReports, startMcpStdioServer } from "./mcp-server.js";
import { migrateEvalite } from "./migrate-evalite.js";
import { formatReport, type ReportFormat } from "./reporters/index.js";
import { EvalVCRInputError, runEvals, startEvalWatch } from "./runner.js";
import { validateCassetteV1, validateReportV1 } from "./schemas.js";
import { scrubCassette, scrubText } from "./scrub.js";
import { startServer } from "./server.js";
import type { CassetteV1, FailOnLevel, ReportV1, VCRMode } from "./types.js";
import { formatVerifyPretty, verifyArtifacts } from "./verify.js";
import { EVALVCR_VERSION } from "./version.js";

const VALID_FORMATS = new Set<ReportFormat>([
  "pretty",
  "json",
  "sarif",
  "markdown",
  "junit",
]);
const VALID_MODES = new Set<VCRMode>(["record", "replay", "auto", "strict"]);
const VALID_FAIL_ON = new Set<FailOnLevel>(["error", "warning", "off"]);

const HELP_TEXT = `evalvcr — Local-first AI-agent & MCP evaluation and deterministic VCR cassette CLI

Usage:
  evalvcr init [dir] [--ci] [--force] [--format pretty|json] [--json]
  evalvcr run [paths...] [options]
  evalvcr migrate-evalite [dir] [--dry-run | --write] [--native]
  evalvcr serve [--host 127.0.0.1] [--port 4310] [--dir .evalvcr]
  evalvcr mcp [--root <dir>]
  evalvcr inspect <file.json> [--format pretty|json] [--json] [--output <file>]
  evalvcr diff <baseline.json> <actual.json> [--format pretty|json|markdown] [--json] [--compact] [--ignore-response] [--output <file>]
  evalvcr scrub <cassette.json> [--write]
  evalvcr scrub <path...> [--check] [--format pretty|json]
  evalvcr verify [paths...] [--format pretty|json] [--json]
  evalvcr export <report.json> --format sarif|markdown|json|junit [--json] [--output <file>]

Options:
  --format <fmt>        Output format: pretty | json | sarif | markdown | junit
  --json                Alias for --format json
  --mode <mode>         VCR mode: record | replay | auto | strict (default: replay)
  --threshold <num>     Score threshold 0..1 (default: 0.7)
  --fail-on <level>     Finding failure level: error | warning | off (default: error)
  --cassette-dir <dir>  Cassette directory (default: .evalvcr/cassettes)
  --storage-dir <dir>   Storage directory (default: .evalvcr, or EVALVCR_STORAGE_DIR)
  --filter <pattern>    Run suites/cases whose name contains pattern (case-insensitive)
  --no-persist          Do not write the run to local storage
  --watch               Watch eval files and re-run on change
  --output <file>       Write formatted output to file
  --ci                  Also generate .github/workflows/evalvcr.yml (init)
  --force               Overwrite existing scaffolded files (init)
  --compact             Show only totals and regressed, newly failing, or drifted cases (diff)
  --ignore-response     Compare request envelopes & fingerprints only (diff)
  --write               Apply modifications in-place (migrate-evalite, scrub)
  --dry-run             Preview migration changes without writing (default)
  --root <dir>          Workspace root directory for MCP stdio server (default: cwd)
  -h, --help            Show help
  -v, --version         Show version

Exit codes:
  0  Passed / completed successfully
  1  Evaluation failed (threshold missed, cassette drift/miss, finding breach, or trial error)
  2  Invalid usage, missing path, malformed input, or unsupported runtime
`;

interface ParsedArgs {
  command?: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const ALL_BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "watch",
  "write",
  "dry-run",
  "native",
  "ci",
  "force",
  "ignore-response",
  "compact",
  "no-persist",
  "check",
]);

const ALL_VALUE_FLAGS = new Set([
  "format",
  "mode",
  "threshold",
  "fail-on",
  "cassette-dir",
  "storage-dir",
  "output",
  "host",
  "port",
  "dir",
  "filter",
  "root",
]);

const COMMAND_ALLOWED_FLAGS: Record<string, ReadonlySet<string>> = {
  init: new Set(["help", "version", "dir", "ci", "force", "format"]),
  run: new Set([
    "help",
    "version",
    "format",
    "mode",
    "threshold",
    "fail-on",
    "cassette-dir",
    "storage-dir",
    "watch",
    "output",
    "filter",
    "no-persist",
  ]),
  "migrate-evalite": new Set([
    "help",
    "version",
    "format",
    "dry-run",
    "write",
    "native",
  ]),
  serve: new Set([
    "help",
    "version",
    "host",
    "port",
    "dir",
    "cassette-dir",
    "storage-dir",
  ]),
  mcp: new Set(["help", "version", "root"]),
  inspect: new Set(["help", "version", "format", "output"]),
  diff: new Set(["help", "version", "format", "compact", "ignore-response", "output"]),
  scrub: new Set(["help", "version", "write", "format", "check"]),
  verify: new Set(["help", "version", "format"]),
  export: new Set(["help", "version", "format", "output"]),
};

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.set("help", true);
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      flags.set("version", true);
      continue;
    }
    if (arg === "--json") {
      flags.set("format", "json");
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (ALL_BOOLEAN_FLAGS.has(key)) {
          throw new EvalVCRInputError(
            `Option --${key} does not take a value`
          );
        }
        if (!ALL_VALUE_FLAGS.has(key)) {
          throw new EvalVCRInputError(`Unknown option: --${key}`);
        }
        flags.set(key, val);
        continue;
      }
      const key = arg.slice(2);
      if (ALL_BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      if (!ALL_VALUE_FLAGS.has(key)) {
        throw new EvalVCRInputError(`Unknown option: --${key}`);
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new EvalVCRInputError(`Missing value for --${key}`);
      }
      flags.set(key, next);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new EvalVCRInputError(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }

  const [command, ...rest] = positionals;
  if (command && Object.prototype.hasOwnProperty.call(COMMAND_ALLOWED_FLAGS, command)) {
    const allowed = COMMAND_ALLOWED_FLAGS[command];
    for (const key of flags.keys()) {
      if (!allowed.has(key)) {
        throw new EvalVCRInputError(`Unknown option: --${key}`);
      }
    }
  }
  return { command, positionals: rest, flags };
}

function getStringFlag(
  flags: Map<string, string | boolean>,
  key: string
): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function isSameTargetFile(sourcePath: string, outputPath: string): boolean {
  const srcResolved = resolveReal(sourcePath);
  const outResolved = resolveReal(outputPath);
  const samePath =
    process.platform === "win32"
      ? srcResolved.toLowerCase() === outResolved.toLowerCase()
      : srcResolved === outResolved;
  if (samePath) {
    return true;
  }
  try {
    if (existsSync(srcResolved) && existsSync(outResolved)) {
      const s1 = statSync(srcResolved);
      const s2 = statSync(outResolved);
      if (s1.ino !== 0 && s1.dev === s2.dev && s1.ino === s2.ino) {
        return true;
      }
    }
  } catch {
    // Fall back to path comparison when stat is unavailable.
  }
  return false;
}

function writeOutput(
  text: string,
  outputPath?: string,
  sourcePaths: readonly string[] = []
): void {
  if (outputPath !== undefined) {
    if (outputPath.trim().length === 0 || outputPath.includes("\0")) {
      throw new EvalVCRInputError(`Invalid output path: "${outputPath}"`);
    }
    for (const sourcePath of sourcePaths) {
      if (isSameTargetFile(sourcePath, outputPath)) {
        throw new EvalVCRInputError(
          `Refusing to overwrite input file "${sourcePath}" with --output "${outputPath}".`
        );
      }
    }
    const abs = resolve(outputPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
  }
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function readJsonFileStrict(rawPath: string): unknown {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) {
    throw new EvalVCRInputError(`File not found: ${rawPath}`);
  }
  if (statSync(abs).isDirectory()) {
    throw new EvalVCRInputError(`Expected a file but got directory: ${rawPath}`);
  }
  const content = readFileSync(abs, "utf8");
  try {
    return JSON.parse(content) as unknown;
  } catch (err) {
    throw new EvalVCRInputError(
      `Malformed JSON in "${rawPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function formatCassettePretty(cassette: CassetteV1): string {
  const lines = [
    `Cassette: ${cassette.name} (${cassette.schemaVersion})`,
    `Runtime: ${cassette.runtime.language} ${cassette.runtime.sdkVersion}`,
    `Scrubbing: enabled=${cassette.scrubbing.enabled}, redacted=${cassette.scrubbing.redactedCount}, rules=[${cassette.scrubbing.rulesApplied.join(", ")}]`,
    `Interactions (${cassette.interactions.length}):`,
  ];
  for (const ix of cassette.interactions) {
    lines.push(
      `  #${ix.seq} [${ix.kind}] ${ix.provider} -> ${ix.request.target} (${ix.durationMs}ms) fp=${ix.fingerprint.slice(0, 12)}...`
    );
  }
  return lines.join("\n");
}

async function handleRun(
  positionals: string[],
  flags: Map<string, string | boolean>
): Promise<number> {
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (!VALID_FORMATS.has(fmtRaw as ReportFormat)) {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}". Expected pretty|json|sarif|markdown|junit.`
    );
  }
  const format = fmtRaw as ReportFormat;

  const modeRaw = getStringFlag(flags, "mode") ?? "replay";
  if (!VALID_MODES.has(modeRaw as VCRMode)) {
    throw new EvalVCRInputError(
      `Invalid --mode "${modeRaw}". Expected record|replay|auto|strict.`
    );
  }
  const mode = modeRaw as VCRMode;

  const failOnRaw = getStringFlag(flags, "fail-on") ?? "error";
  if (!VALID_FAIL_ON.has(failOnRaw as FailOnLevel)) {
    throw new EvalVCRInputError(
      `Invalid --fail-on "${failOnRaw}". Expected error|warning|off.`
    );
  }
  const failOn = failOnRaw as FailOnLevel;

  const thresholdStr = getStringFlag(flags, "threshold");
  let threshold: number | undefined;
  if (thresholdStr !== undefined) {
    if (thresholdStr.trim().length === 0) {
      throw new EvalVCRInputError(
        `Invalid --threshold "${thresholdStr}". Expected a number between 0 and 1.`
      );
    }
    threshold = Number(thresholdStr);
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new EvalVCRInputError(
        `Invalid --threshold "${thresholdStr}". Expected a number between 0 and 1.`
      );
    }
  }

  const cassetteDir = getStringFlag(flags, "cassette-dir");
  const storageDir =
    getStringFlag(flags, "storage-dir") ??
    process.env.EVALVCR_STORAGE_DIR ??
    ".evalvcr";
  const outputPath = getStringFlag(flags, "output");
  const filter = getStringFlag(flags, "filter");
  const isWatch = flags.get("watch") === true;
  const persist = flags.get("no-persist") !== true;
  const runOptions = {
    mode,
    modeExplicit: flags.has("mode"),
    ...(threshold !== undefined ? { threshold } : {}),
    failOn,
    ...(cassetteDir !== undefined ? { cassetteDir } : {}),
    cassetteDirExplicit: flags.has("cassette-dir"),
    storageDir,
    persist,
    noPersist: !persist,
    ...(filter !== undefined && filter.length > 0 ? { filter } : {}),
  };

  if (isWatch) {
    let lastCode = 0;
    const handle = startEvalWatch({
      paths: positionals.length > 0 ? positionals : ["."],
      ...runOptions,
      onReport(report) {
        lastCode = report.exitCode;
        writeOutput(formatReport(report, format, { color: outputPath ? false : undefined }), outputPath);
      },
      onError(err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`evalvcr: ${msg}\n`);
        lastCode = 2;
      },
    });
    await handle.done;
    return lastCode;
  }

  const report = await runEvals({
    ...(positionals.length > 0 ? { paths: positionals } : {}),
    ...runOptions,
  });

  writeOutput(formatReport(report, format, { color: outputPath ? false : undefined }), outputPath);
  return report.exitCode;
}

function handleInit(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (fmtRaw !== "pretty" && fmtRaw !== "json") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for init. Expected pretty|json.`
    );
  }
  const dir = positionals[0] ?? getStringFlag(flags, "dir") ?? ".";
  const result = initProject({
    dir,
    ci: flags.get("ci") === true,
    force: flags.get("force") === true,
  });

  if (fmtRaw === "json") {
    writeOutput(JSON.stringify(result, null, 2));
    return 0;
  }

  const lines = [`Initialized evalvcr in ${result.rootDir}`];
  for (const file of result.created) {
    lines.push(`  created  ${file}`);
  }
  for (const file of result.updated) {
    lines.push(`  updated  ${file}`);
  }
  for (const file of result.skipped) {
    lines.push(`  skipped  ${file} (already exists)`);
  }
  lines.push("", "Next steps:");
  for (const step of result.nextSteps) {
    lines.push(`  ${step}`);
  }
  writeOutput(lines.join("\n"));
  return 0;
}

function handleMigrateEvalite(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  const dir = positionals[0] ?? ".";
  const write = flags.get("write") === true && flags.get("dry-run") !== true;
  const native = flags.get("native") === true;
  const fmtRaw = getStringFlag(flags, "format");
  if (fmtRaw !== undefined && fmtRaw !== "json" && fmtRaw !== "pretty") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for migrate-evalite. Expected pretty|json.`
    );
  }
  const result = migrateEvalite(dir, { write, native });

  if (getStringFlag(flags, "format") === "json") {
    writeOutput(JSON.stringify(result, null, 2));
    return 0;
  }

  const lines = [
    `evalvcr migrate-evalite (${write ? "write" : "dry-run"}): scanned ${result.filesScanned} file(s), ${result.filesChanged} file(s) ${write ? "updated" : "to update"}.`,
  ];
  for (const f of result.files) {
    lines.push(`- ${f.file}: ${f.changes.join("; ")}`);
    if (f.diff) {
      lines.push(f.diff);
    }
  }
  writeOutput(lines.join("\n"));
  return 0;
}

async function handleServe(flags: Map<string, string | boolean>): Promise<number> {
  const host = getStringFlag(flags, "host") ?? "127.0.0.1";
  const portStr = getStringFlag(flags, "port") ?? "4310";
  if (portStr.trim().length === 0) {
    throw new EvalVCRInputError(
      `Invalid --port "${portStr}". Expected integer 0..65535.`
    );
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new EvalVCRInputError(
      `Invalid --port "${portStr}". Expected integer 0..65535.`
    );
  }
  const dir = getStringFlag(flags, "dir") ?? ".evalvcr";
  const storageDir =
    getStringFlag(flags, "storage-dir") ??
    process.env.EVALVCR_STORAGE_DIR ??
    dir;
  const handle = await startServer({
    host,
    port,
    storageDir,
    cassetteDir: getStringFlag(flags, "cassette-dir") ?? join(dir, "cassettes"),
  });
  process.stdout.write(`evalvcr web UI listening at ${handle.url}\n`);

  await new Promise<void>((resolveWait) => {
    const shutdown = async () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      await handle.close();
      resolveWait();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

  return 0;
}

async function handleMcp(
  positionals: string[],
  flags: Map<string, string | boolean>
): Promise<number> {
  if (positionals.length > 0) {
    throw new EvalVCRInputError(
      "Unexpected argument for mcp. Usage: evalvcr mcp [--root <dir>]"
    );
  }
  const rootFlag = getStringFlag(flags, "root");
  let rootDir = process.cwd();
  if (rootFlag !== undefined) {
    if (rootFlag.trim().length === 0 || rootFlag.includes("\0")) {
      throw new EvalVCRInputError(`Invalid --root path: "${rootFlag}"`);
    }
    const absRoot = resolve(rootFlag);
    if (!existsSync(absRoot)) {
      throw new EvalVCRInputError(`Root directory not found: ${rootFlag}`);
    }
    if (!statSync(absRoot).isDirectory()) {
      throw new EvalVCRInputError(
        `Expected a directory for --root but got: ${rootFlag}`
      );
    }
    rootDir = absRoot;
  }

  const handle = startMcpStdioServer({ rootDir });
  const shutdown = () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    handle.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await handle.done;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }

  return 0;
}

function handleInspect(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  const target = positionals[0];
  if (!target) {
    throw new EvalVCRInputError(
      "Missing file argument. Usage: evalvcr inspect <file.json>"
    );
  }
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (fmtRaw !== "pretty" && fmtRaw !== "json") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for inspect. Expected pretty|json.`
    );
  }

  const outputPath = getStringFlag(flags, "output");
  const parsed = readJsonFileStrict(target);
  const cassetteCheck = validateCassetteV1(parsed);
  if (cassetteCheck.valid) {
    const output =
      fmtRaw === "json"
        ? JSON.stringify(cassetteCheck.data, null, 2)
        : formatCassettePretty(cassetteCheck.data);
    writeOutput(output, outputPath, [target]);
    return 0;
  }

  const reportCheck = validateReportV1(parsed);
  if (reportCheck.valid) {
    const output = formatReport(reportCheck.data, fmtRaw, {
      color: outputPath !== undefined ? false : undefined,
    });
    writeOutput(output, outputPath, [target]);
    return 0;
  }

  throw new EvalVCRInputError(
    `File "${target}" is neither a valid evalvcr Cassette v1 nor Report v1 JSON.`
  );
}

function handleDiff(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  if (positionals.length !== 2) {
    throw new EvalVCRInputError(
      "Expected 2 cassette paths. Usage: evalvcr diff <baseline.json> <actual.json>"
    );
  }
  const [baselinePath, actualPath] = positionals;
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (fmtRaw !== "pretty" && fmtRaw !== "json" && fmtRaw !== "markdown") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for diff. Expected pretty|json|markdown.`
    );
  }
  const compact = flags.get("compact") === true;
  const baselineParsed = readJsonFileStrict(baselinePath);
  const actualParsed = readJsonFileStrict(actualPath);

  const baselineCassette = validateCassetteV1(baselineParsed);
  const actualCassette = validateCassetteV1(actualParsed);
  if (baselineCassette.valid && actualCassette.valid) {
    const diffReport = diffCassettes(baselineCassette.data, actualCassette.data, {
      ignoreResponse: flags.get("ignore-response") === true,
    });
    const rendered = formatCassetteDiff(diffReport, fmtRaw as CassetteDiffFormat, {
      compact,
    });
    writeOutput(rendered, getStringFlag(flags, "output"), [baselinePath, actualPath]);
    return diffReport.hasDrift ? 1 : 0;
  }

  const baselineReport = validateReportV1(baselineParsed);
  const actualReport = validateReportV1(actualParsed);
  if (baselineReport.valid && actualReport.valid) {
    const reportDiff = diffReports(baselineReport.data, actualReport.data);
    const rendered = formatReportDiff(reportDiff, fmtRaw as CassetteDiffFormat, {
      compact,
    });
    writeOutput(rendered, getStringFlag(flags, "output"), [baselinePath, actualPath]);
    return reportDiff.hasRegression ? 1 : 0;
  }

  if (!baselineCassette.valid && actualCassette.valid) {
    throw new EvalVCRInputError(
      `Invalid baseline Cassette v1 "${baselinePath}": ${baselineCassette.errors.join("; ")}`
    );
  }
  if (baselineCassette.valid && !actualCassette.valid) {
    throw new EvalVCRInputError(
      `Invalid actual Cassette v1 "${actualPath}": ${actualCassette.errors.join("; ")}`
    );
  }
  if (!baselineCassette.valid && !baselineReport.valid) {
    throw new EvalVCRInputError(
      `Invalid baseline Cassette v1 or Report v1 "${baselinePath}": ${baselineCassette.errors.join("; ")}`
    );
  }
  throw new EvalVCRInputError(
    `Invalid actual Cassette v1 or Report v1 "${actualPath}": ${actualCassette.errors.join("; ")}`
  );
}

function collectCassetteFiles(rawPath: string): string[] {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) {
    throw new EvalVCRInputError(`Path not found: ${rawPath}`);
  }
  const st = statSync(abs);
  if (st.isFile()) {
    return [abs];
  }
  if (!st.isDirectory()) {
    throw new EvalVCRInputError(`Unsupported path type: ${rawPath}`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const skipDirs = new Set([
    "node_modules",
    ".git",
    "dist",
    ".venv",
    "venv",
    "__pycache__",
    "build",
    "coverage",
  ]);
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          walk(join(dir, entry.name));
        }
      } else if (entry.isFile() && entry.name.endsWith(".evalvcr.json")) {
        const full = join(dir, entry.name);
        const real = resolveReal(full);
        if (!seen.has(real)) {
          seen.add(real);
          out.push(full);
        }
      }
    }
  };
  walk(abs);
  return out;
}

function handleScrub(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  if (positionals.length === 0) {
    throw new EvalVCRInputError(
      "Missing cassette path. Usage: evalvcr scrub <cassette.json> [--write] | evalvcr scrub <path...> [--check]"
    );
  }
  const check = flags.get("check") === true;
  const write = flags.get("write") === true;
  if (check && write) {
    throw new EvalVCRInputError("Cannot combine --check with --write.");
  }
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (fmtRaw !== "pretty" && fmtRaw !== "json") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for scrub. Expected pretty|json.`
    );
  }

  if (!check && positionals.length === 1) {
    const target = positionals[0];
    const absTarget = resolve(target);
    let targetIsFile = false;
    try {
      targetIsFile = statSync(absTarget).isFile();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new EvalVCRInputError(`Path not found: ${target}`);
      }
      throw new EvalVCRInputError(
        `Cannot read path "${target}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (targetIsFile) {
      const parsed = readJsonFileStrict(target);
      const validated = validateCassetteV1(parsed);
      if (!validated.valid) {
        throw new EvalVCRInputError(
          `Invalid Cassette v1 file "${target}": ${validated.errors.join("; ")}`
        );
      }
      const scrubbed = scrubCassette(validated.data);
      const serialized = `${JSON.stringify(scrubbed, null, 2)}\n`;
      if (write) {
        writeFileSync(resolve(target), serialized, "utf8");
      }
      writeOutput(serialized);
      return 0;
    }
  }

  const seenInput = new Set<string>();
  const files = positionals
    .flatMap((p) => collectCassetteFiles(p))
    .filter((f) => {
      const real = resolveReal(f);
      if (seenInput.has(real)) return false;
      seenInput.add(real);
      return true;
    });
  const dirty: string[] = [];
  const results: Array<{ file: string; changed: boolean; redactedCount: number }> = [];
  const pendingWrites: Array<{ file: string; serialized: string }> = [];
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch (err) {
      throw new EvalVCRInputError(
        `Malformed JSON in "${file}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
    const validated = validateCassetteV1(parsed);
    if (!validated.valid) {
      throw new EvalVCRInputError(
        `Invalid Cassette v1 file "${file}": ${validated.errors.join("; ")}`
      );
    }
    const original = `${JSON.stringify(validated.data, null, 2)}\n`;
    const scrubbed = scrubCassette(validated.data);
    const serialized = `${JSON.stringify(scrubbed, null, 2)}\n`;
    const changed = serialized !== original;
    if (changed) {
      dirty.push(relative(process.cwd(), file).replace(/\\/g, "/") || file);
    }
    results.push({
      file,
      changed,
      redactedCount: scrubbed.scrubbing.redactedCount,
    });
    if (!check && write && changed) {
      pendingWrites.push({ file, serialized });
    }
  }
  for (const item of pendingWrites) {
    writeFileSync(item.file, item.serialized, "utf8");
  }

  if (check) {
    if (fmtRaw === "json") {
      writeOutput(JSON.stringify({ changed: dirty, files: results }, null, 2));
    } else if (dirty.length === 0) {
      writeOutput(`evalvcr scrub --check: ${files.length} cassette(s) already scrubbed.`);
    } else {
      const lines = [
        `evalvcr scrub --check: ${dirty.length} cassette(s) still contain redactions:`,
        ...dirty.map((f) => `  ${f}`),
      ];
      writeOutput(lines.join("\n"));
    }
    return dirty.length === 0 ? 0 : 1;
  }

  if (fmtRaw === "json") {
    writeOutput(JSON.stringify({ files: results }, null, 2));
  } else {
    writeOutput(
      results
        .map((r) => `${r.changed ? "changed" : "clean"}  ${r.file}`)
        .join("\n")
    );
  }
  return 0;
}

function handleVerify(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  const fmtRaw = getStringFlag(flags, "format") ?? "pretty";
  if (fmtRaw !== "pretty" && fmtRaw !== "json") {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for verify. Expected pretty|json.`
    );
  }
  const summary = verifyArtifacts(positionals);
  const out =
    fmtRaw === "json"
      ? `${JSON.stringify(summary, null, 2)}\n`
      : formatVerifyPretty(summary);
  process.stdout.write(out);
  return summary.ok ? 0 : 1;
}

function handleExport(
  positionals: string[],
  flags: Map<string, string | boolean>
): number {
  const target = positionals[0];
  if (!target) {
    throw new EvalVCRInputError(
      "Missing report file argument. Usage: evalvcr export <report.json> --format sarif|markdown|json|junit"
    );
  }
  const fmtRaw = getStringFlag(flags, "format") ?? "sarif";
  if (
    fmtRaw !== "sarif" &&
    fmtRaw !== "markdown" &&
    fmtRaw !== "json" &&
    fmtRaw !== "junit"
  ) {
    throw new EvalVCRInputError(
      `Invalid --format "${fmtRaw}" for export. Expected sarif|markdown|json|junit.`
    );
  }
  const parsed = readJsonFileStrict(target);
  const validated = validateReportV1(parsed);
  if (!validated.valid) {
    throw new EvalVCRInputError(
      `Invalid Report v1 file "${target}": ${validated.errors.join("; ")}`
    );
  }
  const report: ReportV1 = validated.data;
  const out = formatReport(report, fmtRaw, {
    color: getStringFlag(flags, "output") ? false : undefined,
  });
  writeOutput(out, getStringFlag(flags, "output"), [target]);
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    const { command, positionals, flags } = parseCliArgs(argv);

    if (flags.get("version") === true) {
      process.stdout.write(`evalvcr ${EVALVCR_VERSION}\n`);
      return 0;
    }

    if (flags.get("help") === true || !command) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }

    switch (command) {
      case "init":
        return handleInit(positionals, flags);
      case "run":
        return await handleRun(positionals, flags);
      case "migrate-evalite":
        return handleMigrateEvalite(positionals, flags);
      case "serve":
        return await handleServe(flags);
      case "mcp":
        return await handleMcp(positionals, flags);
      case "inspect":
        return handleInspect(positionals, flags);
      case "diff":
        return handleDiff(positionals, flags);
      case "scrub":
        return handleScrub(positionals, flags);
      case "verify":
        return handleVerify(positionals, flags);
      case "export":
        return handleExport(positionals, flags);
      default:
        throw new EvalVCRInputError(
          `Unknown command "${command}". Run "evalvcr --help" for usage.`
        );
    }
  } catch (err) {
    if (err instanceof EvalVCRInputError) {
      process.stderr.write(`evalvcr: ${scrubText(err.message)}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`evalvcr: ${scrubText(msg)}\n`);
    return 2;
  }
}

function resolveReal(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

const isMainEntry =
  process.argv[1] !== undefined &&
  resolveReal(process.argv[1]) === resolveReal(fileURLToPath(import.meta.url));

if (isMainEntry) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
