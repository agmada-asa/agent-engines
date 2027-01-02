/** @file Arithmetic on token counts, for engines that build a turn's usage from several reports. */

import type { TokenUsage } from "./types.ts";

const COUNTS = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;

/** Two counts together. The context window is the later one's, when it has one. */
export function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a || !b) return b ?? a;
  const sum = { ...a, ...b };
  for (const key of COUNTS) sum[key] = a[key] + b[key];
  return sum;
}

/** What `now` adds to `before`. No count goes below zero. */
export function subtractUsage(now: TokenUsage, before: TokenUsage): TokenUsage {
  const rest = { ...now };
  for (const key of COUNTS) rest[key] = Math.max(0, now[key] - before[key]);
  return rest;
}
