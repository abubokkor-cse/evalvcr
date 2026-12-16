// Copyright (c) 2026 evalvcr contributors
// SPDX-License-Identifier: MIT
// packages/core/test/jcs-scrub-property.test.ts
// language: TypeScript | runtime: Vitest | zero-dependency seeded property tests for canonicalJson & scrubValue

import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/schemas.js";
import { REDACTED_PII, REDACTED_SECRET, scrubValue } from "../src/scrub.js";

const DEFAULT_SEED = 0x20261216;
const ITERATIONS = 250;

const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const B64URL = `${ALNUM}-_`;

const UNICODE_SAMPLES = [
  "ascii",
  "cafe\u0301",
  "caf\u00e9",
  "日本語テスト",
  "rocket-\ud83d\ude80-astral",
  "\u{10000}-linear-b",
  "\ue000-pua",
  "rtl-\u200f-zwj-\u200d",
  'quote"backslash\\newline\ntab\tctrl\u0007',
  "Zebra",
  "alpha",
  "",
];

/** Deterministic 32-bit PRNG (Mulberry32) with zero external dependencies. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function randChars(rng: () => number, alphabet: string, len: number): string {
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += alphabet[Math.floor(rng() * alphabet.length)]!;
  }
  return out;
}

function generateUnicodeKey(rng: () => number): string {
  const base = pick(rng, UNICODE_SAMPLES);
  const suffix = randChars(rng, ALNUM, randInt(rng, 1, 6));
  return `${base}_${suffix}`;
}

function generateNestedValue(rng: () => number, depth: number): unknown {
  if (depth <= 0) {
    const kind = randInt(rng, 0, 5);
    switch (kind) {
      case 0:
        return null;
      case 1:
        return rng() < 0.5;
      case 2:
        return randInt(rng, -10000, 10000);
      case 3:
        return rng() < 0.15 ? -0 : Math.round((rng() * 200 - 100) * 1000) / 1000;
      case 4:
        return pick(rng, UNICODE_SAMPLES);
      default:
        return `${pick(rng, UNICODE_SAMPLES)}:${randChars(rng, ALNUM, 8)}`;
    }
  }

  const branch = randInt(rng, 0, 5);
  if (branch <= 1) {
    const len = randInt(rng, 0, 5);
    return Array.from({ length: len }, () => generateNestedValue(rng, depth - 1));
  }
  if (branch <= 3) {
    const keyCount = randInt(rng, 1, 6);
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < keyCount; i += 1) {
      obj[generateUnicodeKey(rng)] = generateNestedValue(rng, depth - 1);
    }
    return obj;
  }
  return generateNestedValue(rng, 0);
}

function generateNestedObject(rng: () => number, maxDepth = 5): Record<string, unknown> {
  const keyCount = randInt(rng, 2, 7);
  const obj: Record<string, unknown> = {};
  for (let i = 0; i < keyCount; i += 1) {
    obj[generateUnicodeKey(rng)] = generateNestedValue(rng, randInt(rng, 1, maxDepth));
  }
  return obj;
}

function deepShuffleKeys(value: unknown, rng: () => number): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepShuffleKeys(item, rng));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    for (let i = entries.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = entries[i]!;
      entries[i] = entries[j]!;
      entries[j] = tmp;
    }
    const shuffled: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      shuffled[k] = deepShuffleKeys(v, rng);
    }
    return shuffled;
  }
  return value;
}

interface SyntheticTokens {
  skToken: string;
  ghpToken: string;
  jwtToken: string;
  email: string;
}

function generateSyntheticTokens(rng: () => number): SyntheticTokens {
  const skToken = `sk-${randChars(rng, ALNUM, 32)}`;
  const ghpToken = `ghp_${randChars(rng, ALNUM, 36)}`;
  const jwtHeader = `eyJ${randChars(rng, B64URL, 16)}`;
  const jwtPayload = `eyJ${randChars(rng, B64URL, 24)}`;
  const jwtSig = randChars(rng, B64URL, 32);
  const jwtToken = `${jwtHeader}.${jwtPayload}.${jwtSig}`;
  const email = `user.${randChars(rng, ALNUM.toLowerCase(), 8)}@example-test.org`;
  return { skToken, ghpToken, jwtToken, email };
}

function injectTokensIntoPayload(
  base: Record<string, unknown>,
  tokens: SyntheticTokens,
  rng: () => number
): Record<string, unknown> {
  const copy = structuredClone(base);
  copy[`note_${randChars(rng, ALNUM, 4)}`] =
    `prefix ${tokens.skToken} mid ${tokens.email} suffix`;
  copy[`nested_${randChars(rng, ALNUM, 4)}`] = {
    unicode: pick(rng, UNICODE_SAMPLES),
    list: [
      `token=${tokens.ghpToken}`,
      {
        deep: {
          authHeader: `Bearer ${tokens.jwtToken}`,
          contact: `mail ${tokens.email} now`,
        },
      },
    ],
  };
  return copy;
}

describe("deterministic seeded JCS canonicalJson & 7-step scrubber property tests", () => {
  it("preserves canonicalJson equality under arbitrary deep object key permutations and Unicode edge cases", () => {
    const rng = createRng(DEFAULT_SEED);

    // Explicit RFC 8785 UTF-16 code unit ordering check (astral U+10000 surrogate 0xD800 < U+E000)
    const unicodeA = { "\ue000": 1, "\u{10000}": 2, "caf\u00e9": 3, "cafe\u0301": 4 };
    const unicodeB = { "cafe\u0301": 4, "caf\u00e9": 3, "\u{10000}": 2, "\ue000": 1 };
    expect(canonicalJson(unicodeA)).toBe(canonicalJson(unicodeB));
    expect(canonicalJson(unicodeA).indexOf("\u{10000}")).toBeLessThan(
      canonicalJson(unicodeA).indexOf("\ue000")
    );

    for (let i = 0; i < ITERATIONS; i += 1) {
      const obj = generateNestedObject(rng, 5);
      const shuffled = deepShuffleKeys(obj, rng);

      const canonicalOriginal = canonicalJson(obj);
      const canonicalShuffled = canonicalJson(shuffled);

      expect(canonicalShuffled).toBe(canonicalOriginal);
      expect(canonicalJson(JSON.parse(canonicalOriginal))).toBe(canonicalOriginal);
    }
  });

  it("enforces scrubValue idempotency, immutability, and zero secret/PII leakage across 250 randomized nested inputs", () => {
    const rng = createRng(DEFAULT_SEED ^ 0x5f3759df);

    for (let i = 0; i < ITERATIONS; i += 1) {
      const base = generateNestedObject(rng, 4);
      const tokens = generateSyntheticTokens(rng);
      const payload = injectTokensIntoPayload(base, tokens, rng);
      const beforeSnapshot = JSON.stringify(payload);

      const scrubbedOnce = scrubValue(payload);
      const scrubbedTwice = scrubValue(scrubbedOnce);

      // Original input is never mutated
      expect(JSON.stringify(payload)).toBe(beforeSnapshot);

      // Strict idempotency on value structure and JCS canonical form
      expect(scrubbedTwice).toEqual(scrubbedOnce);
      expect(canonicalJson(scrubbedTwice)).toBe(canonicalJson(scrubbedOnce));

      // Zero leakage of injected synthetic secrets or PII
      const serialized = JSON.stringify(scrubbedOnce);
      expect(serialized).not.toContain(tokens.skToken);
      expect(serialized).not.toContain(tokens.ghpToken);
      expect(serialized).not.toContain(tokens.jwtToken);
      expect(serialized).not.toContain(tokens.email);
      expect(serialized).toContain(REDACTED_SECRET);
      expect(serialized).toContain(REDACTED_PII);
    }
  });
});
