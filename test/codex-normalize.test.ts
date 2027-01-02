/** @file Codex notification and server-request normalisation, from recorded shapes. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexNormalizer, classifyCodexError, codexRateLimits, codexRequest } from "../src/codex/normalize.ts";
import type { AgentRequest } from "../src/types.ts";

const T = "thread-1";

function normalizer(): CodexNormalizer {
  const n = new CodexNormalizer(T);
  n.normalize("turn/started", { threadId: T, turn: { id: "turn-1", items: [], status: "inProgress" } });
  return n;
}

test("text and reasoning deltas, and the final message", () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("item/agentMessage/delta", { threadId: T, turnId: "turn-1", itemId: "m1", delta: "Hel" }), [
    { threadId: T, turnId: "turn-1", type: "text.delta", itemId: "m1", delta: "Hel" },
  ]);
  assert.equal(n.normalize("item/reasoning/summaryTextDelta", { threadId: T, turnId: "turn-1", itemId: "r1", delta: "thinking", summaryIndex: 0 })[0].type, "reasoning.delta");
  const done = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "Hello" } });
  assert.deepEqual(done, [{ threadId: T, turnId: "turn-1", type: "text.done", itemId: "m1", text: "Hello" }]);
  const reasoning = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "reasoning", id: "r1", summary: ["a", "b"], content: [] } });
  assert.deepEqual(reasoning[0], { threadId: T, turnId: "turn-1", type: "reasoning.done", itemId: "r1", text: "a\n\nb" });
  const completed = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  assert.deepEqual(completed, [{ threadId: T, turnId: "turn-1", type: "turn.completed", status: "completed", text: "Hello", threadState: "reusable", prompt: "kept" }]);
});

test("ignores other threads", () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("item/agentMessage/delta", { threadId: "other", turnId: "x", itemId: "m", delta: "no" }), []);
});

test("tool calls: commands, MCP tools and web search", () => {
  const n = normalizer();
  const started = n.normalize("item/started", {
    threadId: T, turnId: "turn-1",
    item: { type: "commandExecution", id: "c1", command: "ls -la", cwd: "/tmp", status: "inProgress", aggregatedOutput: null, exitCode: null },
  });
  assert.deepEqual(started, [{ threadId: T, turnId: "turn-1", type: "tool.started", itemId: "c1", tool: { kind: "command", name: "shell", input: { command: "ls -la", cwd: "/tmp" } } }]);
  const finished = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    item: { type: "commandExecution", id: "c1", command: "ls -la", cwd: "/tmp", status: "completed", aggregatedOutput: "a\nb", exitCode: 1 },
  });
  assert.equal(finished[0].type, "tool.completed");
  assert.equal((finished[0] as any).output, "a\nb");
  assert.equal((finished[0] as any).isError, true);
  const mcp = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    item: { type: "mcpToolCall", id: "t1", server: "notes", tool: "search", arguments: { q: "x" }, status: "completed", result: { content: [{ type: "text", text: "found" }] }, error: null },
  });
  assert.deepEqual(mcp[0], {
    threadId: T, turnId: "turn-1", type: "tool.completed", itemId: "t1",
    tool: { kind: "mcp", name: "mcp__notes__search", server: "notes", input: { q: "x" } }, output: "found", isError: false,
  });
  const search = n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "webSearch", id: "w1", query: "weather" } });
  assert.equal((search[0] as any).tool.kind, "web-search");
});

test("a host tool's images and audio reach tool.completed as media", () => {
  const n = normalizer();
  const [event] = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    item: {
      type: "dynamicToolCall", id: "d1", tool: "chart", namespace: null, arguments: {}, status: "completed", success: true,
      contentItems: [{ type: "inputText", text: "Chart" }, { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }, { type: "inputAudio", audioUrl: "https://x.test/a.wav" }],
    },
  });
  assert.equal(event.type === "tool.completed" && event.output, "Chart");
  assert.deepEqual(event.type === "tool.completed" && event.media, [{ type: "image", url: "data:image/png;base64,AAAA" }, { type: "audio", url: "https://x.test/a.wav" }]);
});

test("file changes", () => {
  const n = normalizer();
  const events = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    // Codex sends a new file's whole text, and an update as hunks.
    item: { type: "fileChange", id: "f1", status: "completed", changes: [
      { path: "/tmp/a.txt", kind: { type: "add" }, diff: "hi\nthere\n" },
      { path: "/tmp/b.txt", kind: "update", diff: "" },
      { path: "/tmp/c.txt", kind: { type: "update", move_path: "/tmp/d.txt" }, diff: "@@ -1 +1 @@\n-a\n+b" },
    ] },
  });
  assert.deepEqual(events, [{
    threadId: T, turnId: "turn-1", type: "file.changed", itemId: "f1",
    changes: [
      { path: "/tmp/a.txt", kind: "add", diff: "@@ -0,0 +1,2 @@\n+hi\n+there" },
      { path: "/tmp/b.txt", kind: "update" },
      { path: "/tmp/c.txt", kind: "update", movedTo: "/tmp/d.txt", diff: "@@ -1 +1 @@\n-a\n+b" },
    ],
  }]);
  const deleted = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "fileChange", id: "f2", status: "completed", changes: [{ path: "/x", kind: { type: "delete" }, diff: "gone" }] } });
  assert.deepEqual((deleted[0] as any).changes, [{ path: "/x", kind: "delete", diff: "@@ -1,1 +0,0 @@\n-gone" }]);
});

test("collab subagents: spawn, their own events tagged, and their end", () => {
  const n = normalizer();
  const spawn = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    item: { type: "collabAgentToolCall", id: "s1", tool: "spawnAgent", status: "completed", senderThreadId: T, receiverThreadIds: ["child-1"], prompt: "Research X", model: "gpt-6-luna", reasoningEffort: "low", agentsStates: { "child-1": { status: "running", message: null } } },
  });
  assert.equal(spawn[0].type, "tool.completed");
  assert.deepEqual(spawn[1], { threadId: T, turnId: "turn-1", type: "subagent.started", subagentId: "child-1", prompt: "Research X", model: "gpt-6-luna" });
  assert.equal(n.owns("child-1"), true);
  const childText = n.normalize("item/agentMessage/delta", { threadId: "child-1", turnId: "child-turn", itemId: "cm", delta: "working" });
  assert.deepEqual(childText, [{ threadId: T, turnId: "turn-1", agentId: "child-1", type: "text.delta", itemId: "cm", delta: "working" }]);
  // A child's own turn lifecycle does not end the parent's turn.
  assert.deepEqual(n.normalize("turn/completed", { threadId: "child-1", turn: { id: "child-turn", status: "completed", items: [] } }), []);
  const wait = n.normalize("item/completed", {
    threadId: T, turnId: "turn-1",
    item: { type: "collabAgentToolCall", id: "w1", tool: "wait", status: "completed", senderThreadId: T, receiverThreadIds: ["child-1"], prompt: null, model: null, reasoningEffort: null, agentsStates: { "child-1": { status: "completed", message: "Done: X is Y" } } },
  });
  assert.deepEqual(wait[1], { threadId: T, turnId: "turn-1", type: "subagent.ended", subagentId: "child-1", status: "completed", summary: "Done: X is Y" });
  // subAgentActivity for the same agent does not duplicate.
  assert.deepEqual(n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "a", kind: "completed", agentThreadId: "child-1", agentPath: "", model: null, reasoningEffort: null } }), []);
  assert.deepEqual(n.subagentIds, ["child-1"]);
});

test("a subagent that ended and is sent more work starts and ends again", () => {
  const n = normalizer();
  const activity = (phase: "item/started" | "item/completed", kind: string) =>
    n.normalize(phase, { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: `${kind}-${phase}`, kind, agentThreadId: "child-3", agentPath: "/a", model: null, reasoningEffort: null } }).filter((event) => event.type.startsWith("subagent."));
  assert.equal(activity("item/started", "started").length, 1);
  // Sent more while it runs: still the same round.
  assert.deepEqual(activity("item/started", "interacted"), []);
  assert.equal(activity("item/completed", "completed").length, 1);
  // A queued message also reports interacted, but does not wake an idle agent.
  assert.deepEqual(activity("item/started", "interacted"), []);
  assert.deepEqual(n.normalize("turn/started", { threadId: "child-3", turn: { id: "child-turn-2" } }), [
    { threadId: T, turnId: "turn-1", type: "subagent.started", subagentId: "child-3" },
  ]);
  assert.deepEqual(activity("item/completed", "interacted"), []);
  assert.deepEqual(activity("item/completed", "completed").map((event) => event.type), ["subagent.ended"]);
  // The follow-up's activity can arrive after a very short child turn finishes.
  assert.deepEqual(activity("item/started", "interacted"), []);
  // Closing a finished one shows as interrupted, and isn't news.
  assert.deepEqual(activity("item/completed", "interrupted"), []);
});

test("a spawn call that finishes after its subagent doesn't start it again", () => {
  const n = normalizer();
  const spawned = { type: "collabAgentToolCall", id: "s2", tool: "spawnAgent", status: "completed", senderThreadId: T, receiverThreadIds: ["child-4"], prompt: "Quick", model: null, reasoningEffort: null, agentsStates: {} };
  n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "a", kind: "started", agentThreadId: "child-4", agentPath: "/a", model: null, reasoningEffort: null } });
  n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "b", kind: "completed", agentThreadId: "child-4", agentPath: "/a", model: null, reasoningEffort: null } });
  assert.deepEqual(n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: spawned }).map((event) => event.type), ["tool.completed"]);
  assert.deepEqual(n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "a", kind: "started", agentThreadId: "child-4", agentPath: "/a", model: null, reasoningEffort: null } }), []);
});

test("subAgentActivity starts and ends a subagent", () => {
  const n = normalizer();
  const started = n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "child-2", agentPath: "/root/lead/check_the_docs", model: "gpt-6-luna", reasoningEffort: null } });
  assert.deepEqual(started, [{ threadId: T, turnId: "turn-1", type: "subagent.started", subagentId: "child-2", description: "Check the docs", model: "gpt-6-luna" }]);
  const ended = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "a2", kind: "interrupted", agentThreadId: "child-2", agentPath: "/a", model: null, reasoningEffort: null } });
  assert.equal((ended[0] as any).status, "stopped");
});

test("usage, rate limits and a usage-limit failure with its reset time", () => {
  const n = new CodexNormalizer(T, { fresh: true });
  n.normalize("turn/started", { threadId: T, turn: { id: "turn-1", items: [], status: "inProgress" } });
  const counted = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5 };
  const usage = n.normalize("thread/tokenUsage/updated", { threadId: T, turnId: "turn-1", tokenUsage: { total: counted, last: counted, modelContextWindow: 400000 } });
  assert.deepEqual((usage[0] as any).usage, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120, contextWindow: 400000 });
  const limits = n.normalize("account/rateLimits/updated", {
    rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1792673294 }, secondary: { usedPercent: 13, windowDurationMins: 10080, resetsAt: 1793089658 }, rateLimitReachedType: "primary" },
  });
  assert.equal(limits.length, 2);
  assert.equal((limits[0] as any).limit.status, "rejected");
  assert.equal((limits[1] as any).limit.status, "ok");
  n.normalize("error", { threadId: T, turnId: "turn-1", willRetry: false, error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null } });
  const failed = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "failed", items: [], error: null } });
  assert.equal(failed[0].type, "turn.failed");
  const error = (failed[0] as any).error;
  assert.equal(error.kind, "usage-limit");
  assert.equal(error.resetsAt.getTime(), 1792673294 * 1000);
  assert.equal((failed[0] as any).usage.totalTokens, 120);
});

test("a usage-limit failure keeps its reset time after an update for another bucket or a sparse one", () => {
  const usageLimit = (n: CodexNormalizer) => {
    n.normalize("error", { threadId: T, turnId: "turn-1", willRetry: false, error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null } });
    return (n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "failed", items: [], error: null } })[0] as any).error;
  };
  const used = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1792673294 };
  // A model-specific bucket reports after the account's own bucket filled.
  const other = normalizer();
  other.normalize("account/rateLimits/updated", { rateLimits: { limitId: "codex", primary: used, secondary: null } });
  const events = other.normalize("account/rateLimits/updated", { rateLimits: { limitId: "codex_other", primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1792680000 }, secondary: null } });
  // Only the windows this update carried are announced.
  assert.deepEqual(events.map((event) => (event as any).limit.usedPercent), [3]);
  assert.equal(usageLimit(other).resetsAt?.getTime(), 1792673294 * 1000);
  // An update for the same bucket that carries only its weekly window.
  const sparse = normalizer();
  sparse.normalize("account/rateLimits/updated", { rateLimits: { primary: used, secondary: null } });
  sparse.normalize("account/rateLimits/updated", { rateLimits: { primary: null, secondary: { usedPercent: 14, windowDurationMins: 10080, resetsAt: 1793089658 } } });
  assert.equal(usageLimit(sparse).resetsAt?.getTime(), 1792673294 * 1000);
  // A newer report of the same window replaces the old one.
  const reset = normalizer();
  reset.normalize("account/rateLimits/updated", { rateLimits: { primary: used, secondary: null } });
  reset.normalize("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: 1792691294 }, secondary: null } });
  assert.equal(usageLimit(reset).resetsAt, undefined);
});

test("an interrupted turn completes with status interrupted", () => {
  const n = normalizer();
  const events = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "interrupted", items: [], error: null } });
  assert.deepEqual(events, [{ threadId: T, turnId: "turn-1", type: "turn.completed", status: "interrupted", text: "", threadState: "reusable", prompt: "kept" }]);
});

test("compaction, reroutes and resolved requests", () => {
  const n = normalizer();
  assert.equal(n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "contextCompaction", id: "c" } })[0].type, "compacted");
  assert.deepEqual(n.normalize("model/rerouted", { threadId: T, turnId: "turn-1", fromModel: "a", toModel: "b" })[0], { threadId: T, turnId: "turn-1", type: "model.rerouted", from: "a", to: "b" });
  assert.deepEqual(n.normalize("serverRequest/resolved", { threadId: T, requestId: 7 })[0], { threadId: T, turnId: "turn-1", type: "request.resolved", requestId: "7" });
});

test("classifyCodexError", () => {
  assert.deepEqual(classifyCodexError({ message: "busy", codexErrorInfo: "serverOverloaded" }, [{ status: "rejected", resetsAt: new Date("2026-10-22T13:00:00Z") }]), { kind: "rate-limit", message: "busy", retryable: true });
  // The model's servers failed, so the same message can work later although the kind doesn't say so.
  assert.deepEqual(classifyCodexError({ message: "oops", codexErrorInfo: "internalServerError" }), { kind: "other", message: "oops", retryable: true });
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "badRequest" }).retryable, false);
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "contextWindowExceeded" }).kind, "context-window");
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }).kind, "connection");
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "unauthorized" }).kind, "auth");
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "modelNotFound" }).kind, "model");
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "policyCapacityUnavailable" }).kind, "rate-limit");
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "flexUnavailable" }).kind, "rate-limit");
  assert.equal(classifyCodexError(null).kind, "other");
  assert.deepEqual(codexRateLimits(undefined), []);
});

test("classifyCodexError: Codex 0.177 spend caps, policy blocks and persistent deadlines", () => {
  const rejected = [{ status: "rejected" as const, resetsAt: new Date("2026-12-13T13:00:00Z") }];
  for (const info of ["apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded"]) {
    // A spend cap doesn't reset with the subscription window.
    assert.deepEqual(classifyCodexError({ message: "cap", codexErrorInfo: info }, rejected), { kind: "usage-limit", message: "cap", retryable: true });
  }
  for (const info of ["cyberPolicy", "bioPolicy", "misalignmentPolicyViolation", "inferenceHookDenied"]) {
    assert.equal(classifyCodexError({ message: "blocked", codexErrorInfo: info }).kind, "policy");
  }
  assert.deepEqual(
    classifyCodexError({ message: "Incomplete response returned, reason: reasoning_deadline_exceeded", codexErrorInfo: "other" }),
    { kind: "deadline", message: "Incomplete response returned, reason: reasoning_deadline_exceeded", retryable: false },
  );
  assert.equal(classifyCodexError({ message: "x", codexErrorInfo: "reasoningDeadlineExceeded" }).kind, "deadline");
  assert.equal(classifyCodexError({ message: "Incomplete response returned, reason: max_output_tokens", codexErrorInfo: null }).kind, "other");
});

test("a persistent turn's sleep is a builtin tool, and tool events carry Codex's item times", () => {
  const n = normalizer();
  const started = n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "sleep", id: "s1", durationMs: 600_000, startedAtMs: 1_765_600_000_000, completedAtMs: null } });
  assert.deepEqual(started, [{
    threadId: T, turnId: "turn-1", type: "tool.started", itemId: "s1",
    tool: { kind: "builtin", name: "sleep", input: { durationMs: 600_000 } }, startedAtMs: 1_765_600_000_000,
  }]);
  const done = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "sleep", id: "s1", durationMs: 600_000, startedAtMs: 1_765_600_000_000, completedAtMs: 1_765_600_600_000 } });
  assert.deepEqual(done, [{
    threadId: T, turnId: "turn-1", type: "tool.completed", itemId: "s1",
    tool: { kind: "builtin", name: "sleep", input: { durationMs: 600_000 } }, isError: false, startedAtMs: 1_765_600_000_000, completedAtMs: 1_765_600_600_000,
  }]);
  // Codex 0.177 always times the notification; the item's own times can be missing.
  const startedOnly = n.normalize("item/started", { threadId: T, turnId: "turn-1", startedAtMs: 1_000, item: { type: "commandExecution", id: "c2", command: "ls", cwd: "/", status: "inProgress", startedAtMs: null } });
  assert.equal(startedOnly[0]?.type === "tool.started" && startedOnly[0].startedAtMs, 1_000);
  const completedOnly = n.normalize("item/completed", { threadId: T, turnId: "turn-1", completedAtMs: 4_500, item: { type: "commandExecution", id: "c2", command: "ls", cwd: "/", status: "completed", exitCode: 0 } });
  assert.equal(completedOnly[0]?.type === "tool.completed" && completedOnly[0].startedAtMs, 1_000, "remembered from item/started");
  assert.equal(completedOnly[0]?.type === "tool.completed" && completedOnly[0].completedAtMs, 4_500);
  // Older Codex records no times, and the fields stay absent.
  const command = n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/", status: "completed", aggregatedOutput: "", exitCode: 0 } });
  assert.equal("startedAtMs" in command[0]!, false);
  assert.equal("completedAtMs" in command[0]!, false);
});

test("a turn that runs past a persistent deadline fails with kind deadline", () => {
  const n = normalizer();
  n.normalize("error", { threadId: T, turnId: "turn-1", willRetry: false, error: { message: "Incomplete response returned, reason: reasoning_deadline_exceeded", codexErrorInfo: "other", additionalDetails: null } });
  const [failed] = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "failed", items: [], error: null } });
  assert.equal(failed?.type, "turn.failed");
  assert.equal(failed?.type === "turn.failed" && failed.error.kind, "deadline");
});

test("approval requests map decisions to Codex's", async () => {
  const command = codexRequest(5, "item/commandExecution/requestApproval", { threadId: T, turnId: "turn-1", itemId: "c", command: "rm -rf build", cwd: "/repo", reason: "cleanup" })!;
  assert.equal(command.request.kind, "approval");
  assert.equal((command.request as any).action, "command");
  assert.equal((command.request as any).command, "rm -rf build");
  await (command.request as any).respond({ decision: "allow-session" });
  assert.deepEqual(await command.response, { decision: "acceptForSession" });

  const files = codexRequest(6, "item/fileChange/requestApproval", { threadId: T, turnId: "turn-1", itemId: "f" })!;
  files.cancel();
  assert.deepEqual(await files.response, { decision: "cancel" });

  const permissions = codexRequest(7, "item/permissions/requestApproval", { threadId: T, turnId: "turn-1", itemId: "p", cwd: "/repo", reason: null, permissions: { network: { enabled: true }, fileSystem: null } })!;
  await (permissions.request as any).respond({ decision: "allow" });
  assert.deepEqual(await permissions.response, { permissions: { network: { enabled: true } }, scope: "turn" });

  const legacy = codexRequest(8, "execCommandApproval", { command: ["ls"] })!;
  await (legacy.request as any).respond({ decision: "deny" });
  assert.deepEqual(await legacy.response, { decision: "denied" });
});

test("a command approval offers Codex's lasting rules, and allowing with one saves it", async () => {
  const params = {
    threadId: T, turnId: "turn-1", itemId: "c", command: "curl https://api.test", cwd: "/repo",
    networkApprovalContext: { host: "api.test", protocol: "https" },
    availableDecisions: [
      "accept",
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl"] } },
      { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.test", action: "allow" } } },
      "decline",
    ],
  };
  const prefix = codexRequest(20, "item/commandExecution/requestApproval", params)!;
  const request = prefix.request as Extract<AgentRequest, { kind: "approval" }>;
  assert.equal(request.title, "Reach api.test");
  assert.deepEqual(request.network, { host: "api.test", protocol: "https" });
  // Session-wide approval is not on offer here, so a UI can leave it out.
  assert.deepEqual(request.decisions, ["allow", "deny"]);
  assert.deepEqual(request.rules, [{ kind: "command-prefix", prefix: ["curl"] }, { kind: "network", host: "api.test", action: "allow" }]);
  await assert.rejects(request.respond({ decision: "allow", rule: { kind: "command-prefix", prefix: ["rm"] } }), /did not offer that rule/);
  await request.respond({ decision: "allow", rule: { kind: "command-prefix", prefix: ["curl"] } });
  assert.deepEqual(await prefix.response, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["curl"] } } });

  const host = codexRequest(21, "item/commandExecution/requestApproval", params)!;
  await (host.request as any).respond({ decision: "allow", rule: { kind: "network", host: "api.test", action: "allow" } });
  assert.deepEqual(await host.response, { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.test", action: "allow" } } } });

  // A rule goes with its own decision: a block with deny, the rest with allow.
  const blockParams = {
    ...params,
    availableDecisions: ["accept", { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.test", action: "deny" } } }, "decline"],
  };
  const block = codexRequest(25, "item/commandExecution/requestApproval", blockParams)!;
  const blockRequest = block.request as Extract<AgentRequest, { kind: "approval" }>;
  const blockRule = { kind: "network", host: "api.test", action: "deny" } as const;
  await assert.rejects(blockRequest.respond({ decision: "allow", rule: blockRule }), /goes with the decision "deny"/);
  await assert.rejects(request.respond({ decision: "allow-session", rule: { kind: "command-prefix", prefix: ["curl"] } }), /goes with the decision "allow"/);
  await blockRequest.respond({ decision: "deny", rule: blockRule });
  assert.deepEqual(await block.response, { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: "api.test", action: "deny" } } } });

  // A server that sends no decision list still has its proposals offered.
  const older = codexRequest(22, "item/commandExecution/requestApproval", {
    threadId: T, turnId: "turn-1", itemId: "c", command: "npm test",
    proposedExecpolicyAmendment: ["npm", "test"], proposedNetworkPolicyAmendments: [{ host: "registry.test", action: "deny" }],
  })!;
  const olderRequest = older.request as Extract<AgentRequest, { kind: "approval" }>;
  assert.equal(olderRequest.decisions, undefined);
  assert.deepEqual(olderRequest.rules, [{ kind: "command-prefix", prefix: ["npm", "test"] }, { kind: "network", host: "registry.test", action: "deny" }]);
});

test("a permissions approval can grant part of what was asked, with strict review", async () => {
  const params = { threadId: T, turnId: "turn-1", itemId: "p", cwd: "/repo", reason: null, permissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/repo/out"] } } };
  const partial = codexRequest(23, "item/permissions/requestApproval", params)!;
  await (partial.request as any).respond({ decision: "allow-session", grant: { network: true }, strictReview: true });
  assert.deepEqual(await partial.response, { permissions: { network: { enabled: true } }, scope: "session", strictAutoReview: true });

  const all = codexRequest(24, "item/permissions/requestApproval", params)!;
  await (all.request as any).respond({ decision: "allow" });
  assert.deepEqual(await all.response, { permissions: params.permissions, scope: "turn" });
});

test("question and elicitation requests", async () => {
  const question = codexRequest("q1", "item/tool/requestUserInput", {
    threadId: T, turnId: "turn-1", itemId: "i", isBlocking: true, autoResolutionMs: null,
    questions: [{ id: "colour", header: "Colour", question: "Which colour?", isOther: true, isSecret: false, options: [{ label: "Red", description: "" }, { label: "Blue", description: "Calm" }] }],
  })!;
  const request = question.request as any;
  assert.equal(request.kind, "question");
  assert.deepEqual(request.questions[0], { id: "colour", header: "Colour", question: "Which colour?", options: [{ label: "Red", description: "" }, { label: "Blue", description: "Calm" }], multiSelect: false, allowOther: true, secret: false });
  await request.respond({ colour: ["Blue"] });
  assert.deepEqual(await question.response, { answers: { colour: { answers: ["Blue"] } } });
  // Only the first answer counts.
  await request.respond({ colour: ["Red"] });

  const elicitation = codexRequest(9, "mcpServer/elicitation/request", { threadId: T, turnId: null, serverName: "github", mode: "url", _meta: null, message: "Sign in", url: "https://example.com", elicitationId: "e" })!;
  assert.equal((elicitation.request as any).mode, "url");
  await (elicitation.request as any).respond({ action: "accept" });
  assert.deepEqual(await elicitation.response, { action: "accept", content: null, _meta: null });

  assert.equal(codexRequest(10, "item/tool/call", {}), undefined);
});

test("agent messages carry their phase, and a progress note is not the turn's reply", () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "", phase: "commentary" } }), []);
  assert.deepEqual(n.normalize("item/agentMessage/delta", { threadId: T, turnId: "turn-1", itemId: "m1", delta: "Looking" }), [
    { threadId: T, turnId: "turn-1", type: "text.delta", itemId: "m1", delta: "Looking", phase: "commentary" },
  ]);
  assert.equal((n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "Looking", phase: "commentary" } })[0] as any).phase, "commentary");
  n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m2", text: "", phase: "final_answer" } });
  assert.equal((n.normalize("item/agentMessage/delta", { threadId: T, turnId: "turn-1", itemId: "m2", delta: "Done" })[0] as any).phase, "answer");
  n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m2", text: "Done", phase: "final_answer" } });
  // A note after the answer still leaves the answer as the turn's text.
  n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m3", text: "Tidying up", phase: "commentary" } });
  const completed = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  assert.equal((completed[0] as any).text, "Done");
  // Without phases, as older Codex sends them, text events leave it out.
  assert.equal("phase" in n.normalize("item/agentMessage/delta", { threadId: T, turnId: "turn-1", itemId: "m4", delta: "x" })[0], false);
});

test("a file-change approval carries the changes its item announced", async () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("item/started", {
    threadId: T, turnId: "turn-1",
    item: { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: "/tmp/a.txt", kind: { type: "update" }, diff: "-a\n+b" }] },
  }), []);
  const files = codexRequest(11, "item/fileChange/requestApproval", { threadId: T, turnId: "turn-1", itemId: "f1" }, { proposedChanges: n.proposedChanges("f1") })!;
  assert.deepEqual((files.request as any).changes, [{ path: "/tmp/a.txt", kind: "update", diff: "-a\n+b" }]);
  // A command approval never carries file changes.
  const command = codexRequest(12, "item/commandExecution/requestApproval", { threadId: T, turnId: "turn-1", itemId: "c", command: "ls" }, { proposedChanges: [] })!;
  assert.equal("changes" in command.request, false);
  n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "fileChange", id: "f1", status: "completed", changes: [] } });
  assert.equal(n.proposedChanges("f1"), undefined);
});

test("live command output and MCP tool progress", () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("item/commandExecution/outputDelta", { threadId: T, turnId: "turn-1", itemId: "c1", delta: "compiling…\n" }), [
    { threadId: T, turnId: "turn-1", type: "tool.output.delta", itemId: "c1", delta: "compiling…\n" },
  ]);
  assert.deepEqual(n.normalize("item/mcpToolCall/progress", { threadId: T, turnId: "turn-1", itemId: "t1", message: "Indexed 40 of 120" }), [
    { threadId: T, turnId: "turn-1", type: "tool.progress", itemId: "t1", message: "Indexed 40 of 120" },
  ]);
});

test("plan updates, a proposed plan and the turn diff, without changing the reply text", () => {
  const n = normalizer();
  const plan = n.normalize("turn/plan/updated", {
    threadId: T, turnId: "turn-1", explanation: "Two steps",
    plan: [{ step: "Read the code", status: "completed" }, { step: "Fix the bug", status: "inProgress" }, { step: "Run tests", status: "pending" }],
  });
  assert.deepEqual(plan, [{
    threadId: T, turnId: "turn-1", type: "plan.updated", explanation: "Two steps",
    steps: [{ step: "Read the code", status: "completed" }, { step: "Fix the bug", status: "in-progress" }, { step: "Run tests", status: "pending" }],
  }]);
  assert.equal("explanation" in n.normalize("turn/plan/updated", { threadId: T, turnId: "turn-1", explanation: null, plan: [] })[0], false);

  assert.deepEqual(n.normalize("item/plan/delta", { threadId: T, turnId: "turn-1", itemId: "p1", delta: "1. Read" }), [
    { threadId: T, turnId: "turn-1", type: "plan.proposal.delta", itemId: "p1", delta: "1. Read" },
  ]);
  assert.deepEqual(n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "plan", id: "p1", text: "1. Read\n2. Fix" } }), [
    { threadId: T, turnId: "turn-1", type: "plan.proposal.done", itemId: "p1", text: "1. Read\n2. Fix" },
  ]);

  const diff = "diff --git a/x b/x\n+new line\n";
  assert.deepEqual(n.normalize("turn/diff/updated", { threadId: T, turnId: "turn-1", diff }), [{ threadId: T, turnId: "turn-1", type: "diff.updated", diff }]);

  n.normalize("item/completed", { threadId: T, turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "Fixed it.", phase: "final_answer" } });
  const completed = n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  assert.equal((completed[0] as any).text, "Fixed it.");
});

test("thread status, retries and compaction become status events", () => {
  const n = normalizer();
  assert.deepEqual(n.normalize("thread/status/changed", { threadId: T, status: { type: "active", activeFlags: [] } }), [
    { threadId: T, turnId: "turn-1", type: "status", status: { state: "working" } },
  ]);
  assert.deepEqual(n.normalize("thread/status/changed", { threadId: T, status: { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput"] } })[0], {
    threadId: T, turnId: "turn-1", type: "status", status: { state: "waiting", waitingOn: ["approval", "input"] },
  });
  assert.deepEqual(n.normalize("thread/status/changed", { threadId: T, status: { type: "systemError" } }), []);

  // A retried error reports progress but is not the turn's outcome.
  assert.deepEqual(n.normalize("error", { threadId: T, turnId: "turn-1", willRetry: true, error: { message: "Reconnecting… 1/5", codexErrorInfo: null } }), [
    { threadId: T, turnId: "turn-1", type: "status", status: { state: "retrying", retry: { message: "Reconnecting… 1/5" } } },
  ]);
  assert.deepEqual(n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "contextCompaction", id: "cc" } }), [
    { threadId: T, turnId: "turn-1", type: "status", status: { state: "compacting" } },
  ]);
  assert.equal(n.normalize("turn/completed", { threadId: T, turn: { id: "turn-1", status: "completed", items: [], error: null } })[0].type, "turn.completed");
  assert.deepEqual(n.normalize("thread/status/changed", { threadId: T, status: { type: "idle" } }), [
    { threadId: T, turnId: "", type: "status", status: { state: "idle" } },
  ]);
});

test("a subagent's progress carries its agentId", () => {
  const n = normalizer();
  n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "subAgentActivity", id: "s", kind: "started", agentThreadId: "sub-1" } });
  const output = n.normalize("item/commandExecution/outputDelta", { threadId: "sub-1", turnId: "sub-turn", itemId: "c9", delta: "ok\n" });
  assert.deepEqual(output, [{ threadId: T, turnId: "turn-1", agentId: "sub-1", type: "tool.output.delta", itemId: "c9", delta: "ok\n" }]);
  const plan = n.normalize("turn/plan/updated", { threadId: "sub-1", turnId: "sub-turn", explanation: null, plan: [{ step: "Look", status: "pending" }] });
  assert.equal(plan[0].agentId, "sub-1");
});

test("a streamed patch update refreshes the changes a file-change approval shows", () => {
  const n = normalizer();
  n.normalize("item/started", { threadId: T, turnId: "turn-1", item: { type: "fileChange", id: "f1", status: "inProgress", changes: [] } });
  assert.deepEqual(n.normalize("item/fileChange/patchUpdated", {
    threadId: T, turnId: "turn-1", itemId: "f1", changes: [{ path: "/tmp/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-a\n+b" }],
  }), []);
  assert.deepEqual(n.proposedChanges("f1"), [{ path: "/tmp/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }]);
});
