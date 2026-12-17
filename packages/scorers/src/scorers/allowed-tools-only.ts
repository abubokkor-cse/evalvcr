// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/scorers/src/scorers/allowed-tools-only.ts
// language: TypeScript | runtime: Node >= 20 (ESM) | deterministic tool allowlist scorer

import { createScorer } from "evalvcr/scorer";
import type { Scorer, ScorerInput } from "evalvcr/types";

export interface AllowedToolsOnlyOptions {
  name?: string;
  requireAtLeastOne?: boolean;
  caseInsensitive?: boolean;
}

function readToolName(item: unknown): string | null {
  if (typeof item === "string") return item.length > 0 ? item : null;
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const rec = item as Record<string, unknown>;
  const fn = rec.function;
  const fnName = fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>).name : undefined;
  const raw = rec.name ?? rec.toolName ?? fnName;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function extractInvokedToolNames(ctx: ScorerInput): string[] {
  const src = ctx.output;
  const rec = src && typeof src === "object" && !Array.isArray(src) ? (src as Record<string, unknown>) : null;
  const list = Array.isArray(src) ? src : Array.isArray(rec?.toolCalls) ? rec.toolCalls : Array.isArray(rec?.tool_calls) ? rec.tool_calls : [];
  const names = list.map(readToolName).filter((n): n is string => n !== null);
  if (names.length === 0 && Array.isArray(rec?.content)) {
    for (const b of rec.content) {
      const name = b && typeof b === "object" && (b as Record<string, unknown>).type === "tool_use" ? readToolName(b) : null;
      if (name) names.push(name);
    }
  }
  if (names.length > 0 || !Array.isArray(ctx.traces)) return names;
  for (const span of ctx.traces) {
    if (!span || (span.kind !== "tool" && span.kind !== "mcp")) continue;
    const attrs = span.attributes as Record<string, unknown> | undefined;
    const raw = attrs?.toolName ?? attrs?.name ?? span.name;
    if (typeof raw === "string" && raw.length > 0) names.push(raw);
  }
  return names;
}

export function allowedToolsOnly(allowedTools: readonly string[], options: AllowedToolsOnlyOptions = {}): Scorer {
  const name = options.name ?? "allowedToolsOnly";
  const requireAtLeastOne = options.requireAtLeastOne === true;
  const normalize = (tool: string): string => (options.caseInsensitive === true ? tool.toLowerCase() : tool);
  const allowedList = Array.isArray(allowedTools) ? allowedTools.filter((t): t is string => typeof t === "string" && t.length > 0) : [];
  const allowedSet = new Set(allowedList.map(normalize));

  return createScorer({
    name,
    description: "Fails whenever an agent invokes any tool outside the configured allowlist",
    scorer(ctx) {
      const invokedTools = extractInvokedToolNames(ctx);
      if (invokedTools.length === 0) {
        return requireAtLeastOne
          ? { score: 0, passed: false, metadata: { allowedTools: allowedList, invokedTools, disallowedTools: [], totalCalls: 0, reason: "No tool calls invoked (requireAtLeastOne is enabled)" } }
          : { score: 1, passed: true, metadata: { allowedTools: allowedList, invokedTools, disallowedTools: [], totalCalls: 0 } };
      }
      const disallowedTools: string[] = [];
      let disallowedCallCount = 0;
      for (const tool of invokedTools) {
        if (!allowedSet.has(normalize(tool))) {
          disallowedCallCount += 1;
          if (!disallowedTools.includes(tool)) disallowedTools.push(tool);
        }
      }
      if (disallowedTools.length === 0) {
        return { score: 1, passed: true, metadata: { allowedTools: allowedList, invokedTools, disallowedTools, totalCalls: invokedTools.length } };
      }
      const reason = `Disallowed tool(s) invoked: ${disallowedTools.join(", ")}`;
      return { score: 0, passed: false, metadata: { allowedTools: allowedList, invokedTools, disallowedTools, disallowedCallCount, totalCalls: invokedTools.length, reason } };
    },
  });
}
