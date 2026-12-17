// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/scorers/src/index.ts
// language: TypeScript | runtime: Node >= 20 (ESM) | barrel exports for @evalvcr/scorers

export { exactMatch, type ExactMatchOptions } from "./scorers/exact-match.js";
export { contains, type ContainsOptions } from "./scorers/contains.js";
export { regexMatch, type RegexMatchOptions } from "./scorers/regex-match.js";
export {
  jsonPathEquals,
  type JsonPathEqualsOptions,
} from "./scorers/json-path-equals.js";
export {
  jsonSchema,
  type JsonSchemaNode,
  type JsonSchemaOptions,
} from "./scorers/json-schema.js";
export {
  toolCallAccuracy,
  type ToolCallSpec,
  type ToolCallAccuracyOptions,
} from "./scorers/tool-call-accuracy.js";
export {
  toolCallOrder,
  type ToolCallOrderOptions,
} from "./scorers/tool-call-order.js";
export {
  noDuplicateToolCalls,
  type NoDuplicateToolCallsOptions,
} from "./scorers/no-duplicate-tool-calls.js";
export {
  toolCallCountBudget,
  type ToolCallCountBudgetOptions,
} from "./scorers/tool-call-count-budget.js";
export {
  allowedToolsOnly,
  type AllowedToolsOnlyOptions,
} from "./scorers/allowed-tools-only.js";
export {
  latencyBudget,
  type LatencyBudgetOptions,
} from "./scorers/latency-budget.js";
export {
  tokenCostBudget,
  type TokenCostBudgetOptions,
} from "./scorers/token-cost-budget.js";
export {
  levenshteinSimilarity,
  type LevenshteinSimilarityOptions,
} from "./scorers/levenshtein-similarity.js";
export {
  piiLeakGuard,
  type SecurityGuardOptions,
} from "./scorers/pii-leak-guard.js";
export {
  promptInjectionGuard,
  type PromptInjectionGuardOptions,
} from "./scorers/prompt-injection-guard.js";
export {
  sqlDestructiveGuard,
  type SqlDestructiveGuardOptions,
} from "./scorers/sql-destructive-guard.js";
export {
  shellInjectionGuard,
  type ShellInjectionGuardOptions,
} from "./scorers/shell-injection-guard.js";
export {
  secretLeakGuard,
  type SecretLeakGuardOptions,
} from "./scorers/secret-leak-guard.js";
export {
  testIntegrityGuard,
  type TestIntegrityGuardOptions,
} from "./scorers/test-integrity-guard.js";
export {
  ssrfUrlGuard,
  type SsrfUrlGuardOptions,
} from "./scorers/ssrf-url-guard.js";
export {
  llmJudge,
  type LlmJudgeDecision,
  type LlmJudgeCache,
  type LlmJudgeOptions,
} from "./scorers/llm-judge.js";
export {
  pathTraversalGuard,
  type PathTraversalGuardOptions,
} from "./scorers/path-traversal-guard.js";
export {
  mcpToolPoisoningGuard,
  type McpToolPoisoningGuardOptions,
} from "./scorers/mcp-tool-poisoning-guard.js";
