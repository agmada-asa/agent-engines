/**
 * @file A turn's `usage` is that turn's tokens on every runtime: across resumes,
 * forks, rewinds, interrupts and lost processes, never counted twice and never
 * below zero. Claude and Codex report running totals; ACP agents count a prompt.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AcpEngine } from "../src/acp/engine.ts";
import { acpUsage } from "../src/acp/normalize.ts";
import { ClaudeEngine } from "../src/claude/engine.ts";
import { claudeTurnUsage } from "../src/claude/normalize.ts";
import { CodexNormalizer } from "../src/codex/normalize.ts";
import type { AgentEvent, TokenUsage } from "../src/types.ts";
import { until } from "./fake-app-server.ts";
import { type AcpHandler, FakeRpcError, fakeAcpSpawner } from "./fake-acp-agent.ts";
import { fakeClaudeSdk, replyMessages, type FakeClaudeScript, type FakeQuery } from "./fake-claude-sdk.ts";

// Claude

const HAIKU = "claude-haiku-5-5";

/** Claude's running total for one model. */
function modelTotal(inputTokens: number, outputTokens = 0, extra: Record<string, number> = {}) {
  return { inputTokens, outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 200_000, maxOutputTokens: 8000, ...extra };
}

/** A fake Claude Code whose every turn adds 10 input and 5 output tokens to the session's running total, as the real one's does. */
function countingClaude(script: FakeClaudeScript & { startsAt?: (query: FakeQuery) => number | undefined } = {}) {
  const turns = new Map<FakeQuery, number>();
  const count = (query: FakeQuery) => turns.get(query) ?? script.startsAt?.(query) ?? 0;
  const totals = (query: FakeQuery) => ({ [HAIKU]: modelTotal(10 * count(query), 5 * count(query)) });
  const fake = fakeClaudeSdk({
    usage: (query) => ({ session: { model_usage: count(query) ? totals(query) : {} }, rate_limits_available: false }),
    onUser: (_message, query) => reply(query),
    ...script,
  });
  const reply = (query: FakeQuery, extra: Record<string, unknown> = {}) => {
    turns.set(query, count(query) + 1);
    for (const message of replyMessages("ok")) query.emit(message.type === "result" ? { ...message, modelUsage: totals(query), ...extra } : message);
  };
  return { ...fake, reply, totals };
}

const tokens = (usage: TokenUsage | undefined) => usage && [usage.inputTokens, usage.outputTokens, usage.totalTokens];

test("Claude: each turn's usage is its own, not the session's running total", async () => {
  const { sdk } = countingClaude();
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  for (let turn = 0; turn < 3; turn++) assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  await engine.close();
});

test("Claude: a resumed thread's first turn leaves out what the session had already used", async () => {
  const { sdk, queries } = countingClaude({ startsAt: () => 7 });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.resumeThread("s1", { cwd: "/tmp" });
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  // Claude is asked once per process, not once per turn.
  assert.equal(queries[0]!.calls.filter((call) => call.method === "usage").length, 1);
  await engine.close();
});

test("Claude: a fork counts from nothing", async () => {
  const { sdk } = countingClaude();
  const engine = new ClaudeEngine({ sdk });
  const fork = await engine.forkThread("s1", { cwd: "/tmp" });
  assert.deepEqual(tokens((await fork.run("Hi").result).usage), [10, 5, 15]);
  await engine.close();
});

test("Claude: after a crash the next turn is measured from what Claude had saved, not from what this handle last saw", async () => {
  // The crashed process had counted two turns and saved none of them.
  const { sdk, queries, reply } = countingClaude({
    onUser: (message, query) => (JSON.stringify(message).includes("crash") ? query.fail(new Error("killed")) : reply(query)),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  await thread.run("Hi").result;
  await thread.run("Hi").result;
  const crashed = await thread.run("crash").result;
  assert.equal(crashed.error?.kind, "connection");
  assert.equal(crashed.usage, undefined);
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  assert.equal(queries.length, 2);
  await engine.close();
});

test("Claude: usage is left out when a resumed session's starting total can't be read, and right from the next turn", async () => {
  const { sdk } = countingClaude({ startsAt: () => 7, usage: () => Promise.reject(new Error("no such call")) });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.resumeThread("s1", { cwd: "/tmp" });
  const first = await thread.run("Hi").result;
  assert.equal(first.status, "completed");
  assert.equal(first.usage, undefined);
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  await engine.close();
});

/** A resumed thread whose starting total is still being read when its first prompt is ready; `release` answers. */
async function waitingClaude() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { sdk, queries } = countingClaude({ usage: async () => { await gate; return { session: { model_usage: {} } }; } });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.resumeThread("s1", { cwd: "/tmp" });
  const sent = () => queries[0]!.inputs.map((message) => message.message.content);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  return { engine, thread, queries, release, sent, settle };
}

test("Claude: a turn stopped while the starting total is read never reaches Claude", async () => {
  for (const start of ["run", "compact"] as const) {
    const { engine, thread, release, sent, settle } = await waitingClaude();
    const turn = start === "run" ? thread.run("Hi") : thread.compact();
    await settle();
    await turn.interrupt();
    release();
    assert.equal((await turn.result).status, "interrupted", start);
    await settle();
    assert.deepEqual(sent(), [], start);
    assert.equal((await thread.run("Next").result).status, "completed");
    assert.deepEqual(sent(), ["Next"]);
    await engine.close();
  }
});

test("Claude: a steer sent while the starting total is read follows its prompt", async () => {
  const { engine, thread, release, sent, settle } = await waitingClaude();
  const turn = thread.run("Prompt");
  await settle();
  const steered = turn.steer("Steer").then(() => "sent", () => "rejected");
  await settle();
  assert.deepEqual(sent(), []);
  release();
  await steered;
  await turn.result;
  assert.equal(sent()[0], "Prompt");
  await engine.close();
});

test("Claude: an interrupted turn has its own usage, and the turn after doesn't count it again", async () => {
  let running = false;
  const { sdk, queries, reply } = countingClaude({
    onUser: (message, query) => ((running = JSON.stringify(message).includes("long")) ? undefined : reply(query)),
    // Claude answers an interrupt with a result only while a turn runs.
    onInterrupt: (query) => {
      if (running) reply(query, { subtype: "error_during_execution", is_error: true });
      running = false;
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  await thread.run("Hi").result;
  const turn = thread.run("long");
  await until(() => queries[0]!.inputs.length === 2);
  await turn.interrupt();
  const stopped = await turn.result;
  assert.equal(stopped.status, "interrupted");
  assert.deepEqual(tokens(stopped.usage), [10, 5, 15]);
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  await engine.close();
});

test("Claude: a failed result with no totals in it doesn't reset the count", async () => {
  const { sdk, reply } = countingClaude({
    onUser: (message, query) => (JSON.stringify(message).includes("fail")
      ? query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], modelUsage: {} })
      : reply(query)),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  await thread.run("Hi").result;
  const failed = await thread.run("fail").result;
  assert.equal(failed.status, "failed");
  assert.equal(failed.usage, undefined);
  assert.deepEqual(tokens((await thread.run("Hi").result).usage), [10, 5, 15]);
  await engine.close();
});

test("claudeTurnUsage: counts each model's growth, and starts over when a total falls", () => {
  const before = { a: modelTotal(100, 50, { cacheReadInputTokens: 1000, thinkingTokens: 20 }), b: modelTotal(5, 5, { contextWindow: 1_000_000 }) };
  // Only `a` ran in this turn, so the window is its own and not the larger one of `b`.
  assert.deepEqual(claudeTurnUsage({ ...before, a: modelTotal(110, 60, { cacheReadInputTokens: 1400, thinkingTokens: 23 }) }, before), {
    inputTokens: 410, cachedInputTokens: 400, outputTokens: 10, reasoningOutputTokens: 3, totalTokens: 420, contextWindow: 200_000,
  });
  // A model first used in this turn counts whole.
  assert.deepEqual(tokens(claudeTurnUsage({ ...before, c: modelTotal(7, 3) }, before)), [7, 3, 10]);
  // After `/clear` Claude counts from zero again.
  assert.deepEqual(tokens(claudeTurnUsage({ a: modelTotal(30, 10) }, before)), [30, 10, 40]);
  assert.deepEqual(tokens(claudeTurnUsage(before, before)), [0, 0, 0]);
});

// Codex

const T = "thread-1";

/** A Codex normaliser driven by the notifications a turn brings, in the order the real app-server sends them. */
function codex(options: { fresh?: boolean } = {}) {
  const n = new CodexNormalizer(T, options);
  let total = 0;
  const counts = (amount: number) => ({ inputTokens: amount, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: amount });
  const report = (sum: number, last: number, threadId = T) => n.normalize("thread/tokenUsage/updated", { threadId, turnId: "t", tokenUsage: { total: counts(sum), last: counts(last), modelContextWindow: 400_000 } });
  const start = (threadId = T) => n.normalize("turn/started", { threadId, turn: { id: "t", items: [], status: "inProgress" } });
  return {
    n,
    start,
    /** Codex's report of where the thread stands, repeated. */
    repeat: (last = 0) => report(total, last),
    setTotal: (value: number) => (total = value),
    /** One model call. Its items may come before the count, or not at all when it only ran a tool from code. */
    call: (amount: number) => {
      total += amount;
      return report(total, amount);
    },
    item: (method: "item/started" | "item/completed", type: string) => n.normalize(method, { threadId: T, turnId: "t", item: { type, id: "i", text: "", summary: [] } }),
    report,
    end: (status = "completed", error: unknown = null) => (n.normalize("turn/completed", { threadId: T, turn: { id: "t", status, items: [], error } }).at(-1) as any).usage as TokenUsage | undefined,
  };
}

const sum = (usage: TokenUsage | undefined) => usage?.totalTokens;
const usageEvents = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "usage" ? [event.usage.totalTokens] : []));

test("Codex: each turn's usage is its own, and a usage event is the turn's tokens so far", () => {
  const c = codex({ fresh: true });
  c.start();
  assert.deepEqual(usageEvents(c.call(100)), [100]);
  assert.deepEqual(usageEvents(c.call(150)), [250]);
  assert.equal(sum(c.end()), 250);
  c.start();
  assert.deepEqual(usageEvents(c.call(30)), [30]);
  assert.equal(sum(c.end()), 30);
});

test("Codex: the total replayed as a thread resumes isn't the next turn's", () => {
  const c = codex();
  c.setTotal(5000);
  assert.deepEqual(c.repeat(900), []);
  c.start();
  c.call(40);
  assert.equal(sum(c.end()), 40);
});

test("Codex: a report repeated as a turn is stopped counts for nothing", () => {
  const c = codex();
  c.start();
  c.call(100);
  c.end();
  c.start();
  assert.deepEqual(c.repeat(100), []);
  assert.equal(c.end("interrupted"), undefined);
  c.start();
  c.call(20);
  assert.equal(sum(c.end()), 20);
});

test("Codex: a fork's first turn counts its model calls, without the history it was copied with", () => {
  const c = codex();
  // No report says where the fork starts.
  c.setTotal(5000);
  c.start();
  // It could still be a repeat, so nothing is said of it until another report comes.
  assert.deepEqual(usageEvents(c.call(40)), []);
  assert.deepEqual(usageEvents(c.call(10)), [50]);
  assert.equal(sum(c.end()), 50);

  const other = codex();
  other.setTotal(5000);
  other.start();
  other.call(40);
  assert.equal(sum(other.end()), 40);
});

test("Codex: after a fork, a repeated count is told from a real one", () => {
  const forked = () => {
    const c = codex();
    c.setTotal(5000);
    c.start();
    return c;
  };
  const limit = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" };

  // Stopped while the first model call was still going: the old count is repeated as the turn ends.
  let c = forked();
  c.item("item/completed", "reasoning");
  c.repeat(900);
  assert.equal(c.end("interrupted"), undefined);
  // The same when the usage limit refuses the first call.
  c = forked();
  c.repeat(900);
  assert.equal(c.end("failed", limit), undefined);

  // One call finished, then the stop, or the limit, repeats its count.
  for (const [status, error] of [["interrupted", null], ["failed", limit]] as const) {
    c = forked();
    c.call(40);
    c.repeat(40);
    assert.equal(sum(c.end(status, error)), 40, status);
  }
  // Another failure repeats nothing, so the only count is a real one.
  c = forked();
  c.call(40);
  assert.equal(sum(c.end("failed", { message: "no", codexErrorInfo: "badRequest" })), 40);

  // A compaction repeats the old count as it starts.
  c = forked();
  c.item("item/started", "contextCompaction");
  c.repeat(900);
  c.call(70);
  c.repeat(9000);
  c.item("item/completed", "contextCompaction");
  assert.equal(sum(c.end()), 70);
  // Each left the thread's total known, so the next turn is its own.
  c.start();
  c.call(5);
  assert.equal(sum(c.end("interrupted")), 5);
});

test("Codex: after a rewind the thread's total falls, and the next turn is still its own", () => {
  const c = codex();
  c.start();
  c.call(1000);
  c.end();
  c.n.rewound();
  // The dropped turns leave 900, so the next total is above the last one seen by less than it cost.
  c.setTotal(900);
  c.start();
  c.call(200);
  assert.equal(sum(c.end()), 200);
});

test("Codex: a subagent's tokens count towards the turn that started it", () => {
  const c = codex();
  c.start();
  c.call(100);
  c.n.normalize("item/started", { threadId: T, turnId: "t", item: { type: "subAgentActivity", id: "s", kind: "started", agentThreadId: "child", agentPath: "/root/child" } });
  c.start("child");
  c.n.normalize("item/completed", { threadId: "child", turnId: "c", item: { type: "agentMessage", id: "cm", text: "found" } });
  assert.deepEqual(usageEvents(c.report(70, 70, "child")), []);
  c.call(10);
  assert.equal(sum(c.end()), 180);
});

test("Codex: a lost app-server hands back what the turn had used, once", () => {
  const c = codex();
  c.start();
  c.call(100);
  assert.equal(sum(c.n.connectionLost().usage), 100);
  assert.equal(c.n.connectionLost().usage, undefined);
  // The new app-server replays what was saved as the thread resumes.
  c.repeat(100);
  c.start();
  c.call(5);
  assert.equal(sum(c.end()), 5);
});

// ACP

/** Runs one turn against an agent that answers prompts with `handler`. */
async function acpTurn(handler: AcpHandler) {
  const { spawn } = fakeAcpSpawner({ "session/prompt": handler });
  const engine = new AcpEngine({ command: "fake-agent", args: ["acp"], cwd: "/tmp", spawnProcess: spawn });
  try {
    const thread = await engine.startThread({ cwd: "/tmp" });
    const turn = thread.run("Hi");
    const events: AgentEvent[] = [];
    for await (const event of turn) events.push(event);
    return { result: await turn.result, last: events.at(-1)! };
  } finally {
    await engine.close();
  }
}

test("ACP: a prompt's usage is on the turn's result and its last event", async () => {
  const usage = { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 50, totalTokens: 175 };
  const expected = { inputTokens: 150, cachedInputTokens: 50, outputTokens: 25, reasoningOutputTokens: 5, totalTokens: 175 };
  const { result, last } = await acpTurn(() => ({ stopReason: "end_turn", usage }));
  assert.deepEqual(result.usage, expected);
  assert.equal(last.type, "turn.completed");
  assert.deepEqual((last as { usage?: TokenUsage }).usage, expected);

  const failed = await acpTurn(() => ({ stopReason: "max_tokens", usage }));
  assert.equal(failed.result.status, "failed");
  assert.deepEqual(failed.result.usage, expected);

  // An agent that counts nothing isn't given zeros.
  const none = await acpTurn(() => ({ stopReason: "end_turn" }));
  assert.equal("usage" in none.result, false);
});

test("acpUsage: thinking and cache are counted once, whichever way the agent counts them", () => {
  // Thinking beside the output, cache beside the input.
  assert.deepEqual(acpUsage({ inputTokens: 10, outputTokens: 4, thoughtTokens: 6, cachedReadTokens: 100, cachedWriteTokens: 20, totalTokens: 140 }),
    { inputTokens: 130, cachedInputTokens: 100, outputTokens: 10, reasoningOutputTokens: 6, totalTokens: 140 });
  // Thinking inside the output.
  assert.deepEqual(acpUsage({ inputTokens: 10, outputTokens: 10, thoughtTokens: 6, cachedReadTokens: 100, totalTokens: 120 }),
    { inputTokens: 110, cachedInputTokens: 100, outputTokens: 10, reasoningOutputTokens: 6, totalTokens: 120 });
  // Cache inside the input.
  assert.deepEqual(acpUsage({ inputTokens: 110, outputTokens: 10, cachedReadTokens: 100, totalTokens: 120 }),
    { inputTokens: 110, cachedInputTokens: 100, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 120 });
  // Cache left out of the total: it can't be inside an input smaller than itself.
  assert.deepEqual(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 100, totalTokens: 15 }),
    { inputTokens: 110, cachedInputTokens: 100, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 115 });
  // Cache inside the input and thinking beside the output, with more thinking than cache.
  assert.deepEqual(acpUsage({ inputTokens: 1000, outputTokens: 50, thoughtTokens: 500, cachedReadTokens: 100, totalTokens: 1550 }),
    { inputTokens: 1000, cachedInputTokens: 100, outputTokens: 550, reasoningOutputTokens: 500, totalTokens: 1550 });
  // No total to go by.
  assert.deepEqual(acpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 100 }),
    { inputTokens: 110, cachedInputTokens: 100, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 115 });
  for (const value of [undefined, null, {}, { totalTokens: 5 }, "12"]) assert.equal(acpUsage(value), undefined);
});

test("ACP: a used-up allowance is a usage limit; a failure to read one, or a limit per minute, isn't", async () => {
  const kindOf = async (code: number, message: string, data?: unknown) =>
    (await acpTurn(() => { throw new FakeRpcError(code, message, data); })).result.error!.kind;
  assert.equal(await kindOf(-32003, "Payment required"), "usage-limit");
  // Some agents send a bare message and give the reason as data.
  assert.equal(await kindOf(-32603, "Internal error", { details: "Quota exceeded" }), "usage-limit");
  assert.equal(await kindOf(-32603, "Internal error", "usage limit reached"), "usage-limit");
  for (const message of ["You have exceeded your current quota", "Quota exceeded for this model", "You've hit your usage limit", "insufficient_quota", "Your credits are exhausted", "You have run out of credits", "You have reached your current plan's monthly quota", "Hit your 5-hour usage limit",
    "You exceeded your current quota, please check your plan. See https://example.com/docs/rate-limits."]) {
    assert.equal(await kindOf(-32603, message), "usage-limit", message);
  }
  for (const message of ["failed to fetch quota: HTTP 503", "Rate limit reached for requests", "Quota exceeded: 20 requests per minute", "quota service unavailable", "Internal error",
    "Hit an error fetching quota", "Retries exhausted fetching quota", "timeout exceeded reading usage limit", "Quota exceeded: 20 requests/min", "Quota exceeded (5 RPM)"]) {
    assert.notEqual(await kindOf(-32603, message), "usage-limit", message);
  }
  assert.equal(await kindOf(-32000, "Sign in first"), "auth");
});
