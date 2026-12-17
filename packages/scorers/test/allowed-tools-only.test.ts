// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/scorers/test/allowed-tools-only.test.ts
// language: TypeScript | runtime: Node >= 20 (ESM) | unit tests for allowedToolsOnly scorer

import { describe, expect, it } from "vitest";
import { allowedToolsOnly } from "../src/index.js";

describe("allowedToolsOnly scorer", () => {
  it("passes when all invoked tools are in the allowlist across output shapes", async () => {
    const scorer = allowedToolsOnly(["lookup_order", "send_reply"]);
    expect(scorer.name).toBe("allowedToolsOnly");

    const res1 = await scorer.score({
      input: "check order",
      output: { toolCalls: [{ name: "lookup_order" }, { toolName: "send_reply" }] },
    });
    expect(res1.score).toBe(1);
    expect(res1.passed).toBe(true);
    expect(res1.metadata).toMatchObject({
      allowedTools: ["lookup_order", "send_reply"],
      invokedTools: ["lookup_order", "send_reply"],
      disallowedTools: [],
      totalCalls: 2,
    });

    const resOpenAi = await scorer.score({
      input: "openai shape",
      output: { tool_calls: [{ function: { name: "lookup_order" } }] },
    });
    expect(resOpenAi.score).toBe(1);

    const resAnthropic = await scorer.score({
      input: "anthropic shape",
      output: {
        content: [
          { type: "text", text: "checking" },
          { type: "tool_use", name: "lookup_order", input: {} },
        ],
      },
    });
    expect(resAnthropic.score).toBe(1);

    const resArray = await scorer.score({
      input: "string array",
      output: ["lookup_order", "send_reply"],
    });
    expect(resArray.score).toBe(1);

    const resTraces = await scorer.score({
      input: "traces fallback",
      output: { text: "done" },
      traces: [
        { spanId: "1", name: "llm", kind: "llm", startMs: 0, durationMs: 5, status: "ok" },
        { spanId: "2", name: "lookup_order", kind: "tool", startMs: 5, durationMs: 5, status: "ok" },
        { spanId: "3", name: "mcp_call", kind: "mcp", startMs: 10, durationMs: 5, status: "ok", attributes: { toolName: "send_reply" } },
      ],
    });
    expect(resTraces.score).toBe(1);
    expect(resTraces.metadata?.invokedTools).toEqual(["lookup_order", "send_reply"]);
  });

  it("handles empty tool calls according to requireAtLeastOne", async () => {
    const defaultScorer = allowedToolsOnly(["lookup_order"]);
    const ok = await defaultScorer.score({ input: "hi", output: { text: "no tools" } });
    expect(ok.score).toBe(1);
    expect(ok.passed).toBe(true);
    expect(ok.metadata?.totalCalls).toBe(0);

    const requiredScorer = allowedToolsOnly(["lookup_order"], {
      name: "mustCallAllowed",
      requireAtLeastOne: true,
    });
    expect(requiredScorer.name).toBe("mustCallAllowed");
    const fail = await requiredScorer.score({ input: "hi", output: { toolCalls: [] } });
    expect(fail.score).toBe(0);
    expect(fail.passed).toBe(false);
    expect(fail.metadata?.reason).toContain("No tool calls invoked");
  });

  it("enforces case sensitivity by default and supports caseInsensitive option", async () => {
    const strict = allowedToolsOnly(["lookup_order"]);
    const resStrict = await strict.score({
      input: "q",
      output: { toolCalls: [{ name: "Lookup_Order" }] },
    });
    expect(resStrict.score).toBe(0);
    expect(resStrict.passed).toBe(false);
    expect(resStrict.metadata?.disallowedTools).toEqual(["Lookup_Order"]);
    expect(resStrict.metadata?.reason).toBe("Disallowed tool(s) invoked: Lookup_Order");

    const relaxed = allowedToolsOnly(["lookup_order"], { caseInsensitive: true });
    const resRelaxed = await relaxed.score({
      input: "q",
      output: { toolCalls: [{ name: "Lookup_Order" }] },
    });
    expect(resRelaxed.score).toBe(1);
    expect(resRelaxed.passed).toBe(true);
  });

  it("deduplicates repeated disallowed calls in metadata and reason while counting total disallowed calls", async () => {
    const scorer = allowedToolsOnly(["search"]);
    const res = await scorer.score({
      input: "q",
      output: {
        toolCalls: [
          { name: "search" },
          { name: "delete_db" },
          { name: "shell_exec" },
          { name: "delete_db" },
        ],
      },
    });
    expect(res.score).toBe(0);
    expect(res.passed).toBe(false);
    expect(res.metadata).toMatchObject({
      disallowedTools: ["delete_db", "shell_exec"],
      disallowedCallCount: 3,
      totalCalls: 4,
      reason: "Disallowed tool(s) invoked: delete_db, shell_exec",
    });
  });

  it("handles malformed inputs and malformed allowlist entries gracefully", async () => {
    const scorer = allowedToolsOnly(
      ["search", "", 123 as unknown as string, null as unknown as string]
    );
    const nullOut = await scorer.score({ input: "q", output: null });
    expect(nullOut.score).toBe(1);

    const badItems = await scorer.score({
      input: "q",
      output: {
        toolCalls: [
          null,
          42,
          "",
          [],
          {},
          { function: "not-an-object" },
          { function: { name: "" } },
          { name: "search" },
        ],
      },
    });
    expect(badItems.score).toBe(1);
    expect(badItems.metadata?.invokedTools).toEqual(["search"]);

    const badAllowlist = allowedToolsOnly(null as unknown as readonly string[]);
    const res = await badAllowlist.score({ input: "q", output: ["any_tool"] });
    expect(res.score).toBe(0);
    expect(res.metadata?.disallowedTools).toEqual(["any_tool"]);
  });
});
