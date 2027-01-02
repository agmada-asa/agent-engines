/** @file The Claude engine against a scripted fake SDK: options, turns, steer, interrupt, compact, requests. */

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeEngine } from "../src/claude/engine.ts";
import { RuntimeAuthError, RuntimeCompatibilityError, RuntimeModelUnavailableError, SteerRejectedError, UnsupportedFeatureError } from "../src/errors.ts";
import type { AgentEvent } from "../src/types.ts";
import { until } from "./fake-app-server.ts";
import { fakeClaudeSdk, replyMessages } from "./fake-claude-sdk.ts";

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test("Claude rejects explicit service tiers before sending a prompt", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  try {
    await assert.rejects(engine.startThread({ cwd: "/tmp", serviceTier: "ultrafast" }), UnsupportedFeatureError);
    await assert.rejects(engine.startThread({ cwd: "/tmp", serviceTier: null }), UnsupportedFeatureError);
    assert.equal(queries.length, 0);
    const thread = await engine.startThread({ cwd: "/tmp" });
    const result = await thread.run("Hi", { serviceTier: "priority" }).result;
    assert.equal(result.status, "failed");
    assert.match(result.error!.message, /service tier/);
    assert.equal(queries[0].inputs.length, 0);
  } finally {
    await engine.close();
  }
});

test("startThread maps neutral options onto SDK options and checks before any prompt", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk, env: { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant" } });
  const thread = await engine.startThread({
    cwd: "/tmp/work", model: "claude-haiku-5-5", effort: "low", fastMode: true, access: "full", instructions: "Be brief.",
    env: { EXTRA: "1" }, mcpServers: { notes: { command: "/usr/bin/node", args: ["mcp.js"] }, remote: { type: "http", url: "https://x.test/mcp" }, host: { type: "sdk", name: "host", instance: { inProcess: true } } },
    claude: { settingSources: ["user"], disallowedTools: ["WebFetch"], extra: { maxTurns: 5 } },
  });
  const options = queries[0].options;
  assert.equal(options.sessionId, thread.id);
  assert.equal(options.resume, undefined);
  assert.equal(options.cwd, "/tmp/work");
  assert.equal(options.model, "claude-haiku-5-5");
  assert.equal(options.effort, "low");
  assert.equal(options.permissionMode, "bypassPermissions");
  assert.equal(options.allowDangerouslySkipPermissions, true);
  assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: "Be brief." });
  assert.deepEqual(options.settings, { fastMode: true });
  assert.deepEqual(options.settingSources, ["user"]);
  assert.deepEqual(options.disallowedTools, ["WebFetch"]);
  assert.equal(options.maxTurns, 5);
  assert.equal(options.includePartialMessages, true);
  assert.equal(options.forwardSubagentText, true);
  assert.equal(options.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(options.env.EXTRA, "1");
  assert.deepEqual(options.mcpServers, {
    notes: { type: "stdio", command: "/usr/bin/node", args: ["mcp.js"] },
    remote: { type: "http", url: "https://x.test/mcp" },
    host: { type: "sdk", name: "host", instance: { inProcess: true } },
  });
  assert.equal(queries[0].inputs.length, 0);
  await engine.close();
  assert.equal(queries[0].closed, true);
});

test("a turn streams events and ends on result", async () => {
  const { sdk } = fakeClaudeSdk({ onUser: (_message, query) => replyMessages("Hello there").forEach((m) => query.emit(m)) });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", model: "claude-haiku-5-5" });
  const turn = thread.run("Say hi");
  const events = await collect(turn);
  assert.deepEqual(events.map((event) => event.type), ["turn.started", "text.delta", "text.done", "turn.completed"]);
  const result = await turn.result;
  assert.equal(result.status, "completed");
  assert.equal(result.text, "Hello there");
  assert.equal(result.usage?.totalTokens, 18);
  assert.equal(result.turnId, await turn.id);
  await engine.close();
});

test("a save warning after the final result reaches subscribers without failing the turn", async () => {
  const { sdk, queries } = fakeClaudeSdk({ onUser: (_message, query) => replyMessages("Done").forEach((m) => query.emit(m)) });
  const engine = new ClaudeEngine({ sdk });
  try {
    const thread = await engine.startThread({ cwd: "/tmp" });
    const seen: AgentEvent[] = [];
    thread.subscribe((event) => seen.push(event));
    const turn = thread.run("Finish the task");
    const result = await turn.result;
    assert.equal(result.status, "completed");

    queries[0].emit({ type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"], transcript_session_ids: [thread.id] });
    queries[0].end();
    await until(() => seen.at(-1)?.type === "notice");
    assert.deepEqual(seen.map((event) => event.type), ["turn.started", "text.delta", "text.done", "turn.completed", "notice"]);
    const warning = seen.at(-1)!;
    assert.equal(warning.turnId, "");
    assert.equal(warning.threadId, thread.id);
    assert.equal(warning.type, "notice");
    if (warning.type === "notice") assert.equal(warning.kind, "warning");
    assert.equal(thread.activeTurn, undefined);
    assert.equal(await turn.result, result);
  } finally {
    await engine.close();
  }
});

test("per-turn model, effort and fast mode go through the SDK controls", async () => {
  const { sdk, queries } = fakeClaudeSdk({ onUser: (_message, query) => replyMessages("ok").forEach((m) => query.emit(m)) });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  await thread.run("x", { model: "claude-haiku-5-5", effort: "high", fastMode: false }).result;
  assert.deepEqual(queries[0].calls.filter((call) => call.method !== "initializationResult"), [
    { method: "setModel", args: ["claude-haiku-5-5"] },
    { method: "applyFlagSettings", args: [{ effortLevel: "high", fastMode: false }] },
  ]);
  await engine.close();
});

test("steer sends a second message into the running turn, and a queued result does not end it", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (message, query) => {
      if (query.inputs.length === 2) {
        query.emit({ type: "result", subtype: "success", is_error: false, result: "first", queued_turn_count: 1, modelUsage: {} });
        replyMessages("Both done", "msg_2").forEach((m) => query.emit(m));
      }
      void message;
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Start");
  await until(() => queries[0].inputs.length === 1);
  await turn.steer("And this");
  const result = await turn.result;
  assert.equal(result.text, "Both done");
  assert.equal(queries[0].inputs[1].priority, "next");
  assert.equal(queries[0].inputs[1].message.content, "And this");
  await assert.rejects(turn.steer("late"), SteerRejectedError);
  await engine.close();
});

test("interrupt ends the turn as interrupted", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      query.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
    },
    onInterrupt: (query) => query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], modelUsage: {} }),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Long task");
  await until(() => queries[0].inputs.length === 1);
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  await engine.close();
});

test("an interrupt takes back a waiting steer, so nothing runs after the interrupted turn", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      if (query.inputs.length === 1) query.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
    },
    onInterrupt: (query) => {
      const steer = query.inputs[1]!.uuid as string;
      query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], queued_turn_count: 1, modelUsage: {} });
      return { still_queued: [steer, "internal-cron"] };
    },
    onCancel: () => true,
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  const turn = thread.run("Long task");
  await until(() => queries[0].inputs.length === 1);
  await turn.steer("Also this");
  await until(() => queries[0].inputs.length === 2);
  const steerId = queries[0].inputs[1].uuid;
  assert.match(steerId, /^[0-9a-f-]{36}$/);
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  // Only the turn's own steer is taken back; an ID it did not send is left alone.
  assert.deepEqual(queries[0].calls.filter((call) => call.method === "cancelAsyncMessage").map((call) => call.args[0]), [steerId]);
  assert.equal(events.filter((event) => event.type === "notice").length, 0);
  assert.equal(thread.activeTurn, undefined);
  await engine.close();
});

test("an interrupt sent straight after a steer reaches Claude after it, so the steer is taken back", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      if (query.inputs.length === 1) query.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
    },
    onInterrupt: (query) => {
      query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], modelUsage: {} });
      // Claude lists only what it has read by now.
      return { still_queued: query.inputs.slice(1).map((input) => input.uuid as string) };
    },
    onCancel: () => true,
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Long task");
  await until(() => queries[0].inputs.length === 1);
  // Not awaited: the host steers and interrupts in the same tick.
  const steered = turn.steer("Also this");
  await turn.interrupt();
  await steered;
  assert.equal((await turn.result).status, "interrupted");
  assert.deepEqual(queries[0].calls.filter((call) => call.method === "cancelAsyncMessage").map((call) => call.args[0]), [queries[0].inputs[1].uuid]);
  await engine.close();
});

test("a steer Claude keeps after an interrupt runs as its own turn, with a warning", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      if (query.inputs.length === 1) query.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
    },
    onInterrupt: (query) => {
      query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], queued_turn_count: 1, modelUsage: {} });
      return { still_queued: [query.inputs[1]!.uuid as string] };
    },
    // Claude had already started it.
    onCancel: (_uuid, query) => {
      replyMessages("Did the steer", "msg_2").forEach((m) => query.emit(m));
      return false;
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  const turn = thread.run("Long task");
  const own = collect(turn);
  await until(() => queries[0].inputs.length === 1);
  await turn.steer("Also this");
  await until(() => queries[0].inputs.length === 2);
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  const warning = events.find((event) => event.type === "notice");
  assert.equal(warning?.type === "notice" && warning.kind, "warning");
  assert.equal(warning?.turnId, result.turnId);
  assert.match(warning?.type === "notice" ? warning.message : "", /kept a steer .* will run it as a new turn/);
  // The turn's own events carry the warning too, before the turn ends.
  const ownTypes = (await own).map((event) => event.type);
  assert.ok(ownTypes.includes("notice"));
  assert.ok(ownTypes.indexOf("notice") < ownTypes.indexOf("turn.completed"));
  await until(() => events.some((event) => event.type === "turn.completed" && event.turnId !== result.turnId));
  const next = events.find((event) => event.type === "turn.completed" && event.turnId !== result.turnId);
  assert.equal(next?.type === "turn.completed" && next.status, "completed");
  assert.equal(next?.type === "turn.completed" && next.text, "Did the steer");
  await engine.close();
});

test("an interrupt Claude ignored because it had not read the prompt yet is sent again once the turn runs", async () => {
  let interrupts = 0;
  const { sdk, queries } = fakeClaudeSdk({
    // The first interrupt beats the prompt in, so nothing stops; the second lands on the running turn.
    onInterrupt: (query) => {
      interrupts++;
      if (interrupts === 1) return { still_queued: [] };
      query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], modelUsage: {} });
      // The steer is only listed once the prompt is in.
      return { still_queued: [query.inputs[1]!.uuid as string] };
    },
    onCancel: () => true,
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Stop me");
  await until(() => queries[0].inputs.length === 1);
  await turn.steer("And this");
  await until(() => queries[0].inputs.length === 2);
  const stopping = turn.interrupt();
  await until(() => interrupts === 1);
  queries[0].emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
  await stopping;
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  assert.equal(interrupts, 2);
  await until(() => queries[0].calls.some((call) => call.method === "cancelAsyncMessage"));
  assert.deepEqual(queries[0].calls.filter((call) => call.method === "cancelAsyncMessage").map((call) => call.args[0]), [queries[0].inputs[1].uuid]);
  // A later turn starts clean: its first output sends no interrupt.
  const next = thread.run("Hi");
  await until(() => queries[0].inputs.length === 3);
  replyMessages("Hello", "msg_2").forEach((m) => queries[0].emit(m));
  assert.equal((await next.result).status, "completed");
  assert.equal(interrupts, 2);
  await engine.close();
});

test("an interrupt before Claude starts the prompt takes the prompt back and ends the turn", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onInterrupt: (query) => ({ still_queued: [query.inputs[0]!.uuid as string] }),
    onCancel: () => true,
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Never mind");
  await until(() => queries[0].inputs.length === 1);
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  assert.equal(result.turnId, queries[0].inputs[0].uuid);
  await engine.close();
});

test("a prompt Claude neither gives back nor starts ends the turn after the grace period, and is stopped if it runs late", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    // Held behind start-up work: listed, not cancellable, and no output follows.
    onInterrupt: (query) => ({ still_queued: [query.inputs[0]!.uuid as string] }),
    onCancel: () => false,
  });
  const engine = new ClaudeEngine({ sdk, interruptGraceMs: 20 });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  const turn = thread.run("Never mind");
  await until(() => queries[0].inputs.length === 1);
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  const interrupts = () => queries[0].calls.filter((call) => call.method === "interrupt").length;
  assert.equal(interrupts(), 1);

  // It runs after all: the turn it starts is stopped at once and ends as interrupted.
  replyMessages("Late reply", "msg_late").forEach((m) => queries[0].emit(m));
  await until(() => events.some((event) => event.type === "turn.completed" && event.turnId !== result.turnId));
  const late = events.find((event) => event.type === "turn.completed" && event.turnId !== result.turnId);
  assert.equal(late?.type === "turn.completed" && late.status, "interrupted");
  assert.equal(interrupts(), 2);

  // The next prompt is not stopped.
  const next = thread.run("Hi");
  await until(() => queries[0].inputs.length === 2);
  replyMessages("Hello", "msg_2").forEach((m) => queries[0].emit(m));
  assert.equal((await next.result).status, "completed");
  assert.equal(interrupts(), 2);
  await engine.close();
});

test("a prompt Claude would not give back but then starts is interrupted when it runs, not given up on", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onInterrupt: (query) => {
      const running = queries[0]!.calls.filter((call) => call.method === "interrupt").length > 1;
      if (running) query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["aborted"], modelUsage: {} });
      return { still_queued: running ? [] : [query.inputs[0]!.uuid as string] };
    },
    onCancel: () => false,
  });
  const engine = new ClaudeEngine({ sdk, interruptGraceMs: 60_000 });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Stop me");
  await until(() => queries[0].inputs.length === 1);
  const stopping = turn.interrupt();
  await until(() => queries[0].calls.some((call) => call.method === "cancelAsyncMessage"));
  queries[0].emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m" } } });
  await stopping;
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  assert.equal(queries[0].calls.filter((call) => call.method === "interrupt").length, 2);
  await engine.close();
});

test("compact sends /compact and reports the compaction", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      query.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 5000, post_tokens: 800 } });
      query.emit({ type: "result", subtype: "success", is_error: false, result: "", modelUsage: {} });
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const events = await collect(thread.compact());
  assert.equal(queries[0].inputs[0].message.content, "/compact");
  assert.deepEqual(events.map((event) => event.type), ["turn.started", "compacted", "turn.completed"]);
  await engine.close();
});

test("a resumed session's empty zero-turn result does not end the prompt's turn", async () => {
  // The order Claude Code 2.1.322 sends on resume when the last process left a background shell behind.
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (message, query) => {
      query.emit({ type: "system", subtype: "task_notification", task_id: "old-shell", status: "stopped", summary: "Background shell stopped" });
      query.emit({ type: "system", subtype: "init", model: "claude-haiku-5-5", claude_code_version: "2.1.322" });
      query.emit({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, modelUsage: {} });
      for (const reply of replyMessages("The real answer")) {
        query.emit(reply.type === "result" ? { ...reply, user_message_uuid: message.uuid, user_message_uuids: [message.uuid] } : reply);
      }
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const started: string[] = [];
  thread.subscribe((event) => {
    if (event.type === "turn.started") started.push(event.turnId);
  });
  const turn = thread.run("Continue");
  const result = await turn.result;
  assert.equal(result.status, "completed");
  assert.equal(result.text, "The real answer");
  assert.equal(queries[0].inputs.length, 1);
  assert.deepEqual(started, [await turn.id], "the real answer must not start a turn of its own");
  await engine.close();
});

test("a slash command's zero-turn result still ends its turn", async () => {
  const { sdk } = fakeClaudeSdk({
    onUser: (_message, query) => query.emit({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, modelUsage: {} }),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  assert.equal((await thread.run("/context").result).status, "completed");
  assert.equal((await thread.compact().result).status, "completed");
  await engine.close();
});

test("permission prompts and AskUserQuestion surface as requests", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", access: "ask" });
  assert.equal(queries[0].options.permissionMode, "default");
  thread.subscribe((event) => {
    if (event.type !== "request") return;
    if (event.request.kind === "approval") void event.request.respond({ decision: event.request.tool === "Bash" ? "allow" : "deny", message: "No." });
    if (event.request.kind === "question") void event.request.respond({ "Which colour?": ["Blue"] });
  });
  const canUseTool = queries[0].options.canUseTool;
  const signal = new AbortController().signal;
  assert.deepEqual(await canUseTool("Bash", { command: "ls" }, { signal, toolUseID: "t1" }), { behavior: "allow", updatedInput: { command: "ls" } });
  assert.deepEqual(await canUseTool("Write", { file_path: "/x" }, { signal, toolUseID: "t2" }), { behavior: "deny", message: "No." });
  const questionInput = { questions: [{ question: "Which colour?", header: "Colour", options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }], multiSelect: false }] };
  assert.deepEqual(await canUseTool("AskUserQuestion", questionInput, { signal, toolUseID: "t3" }), {
    behavior: "allow", updatedInput: { ...questionInput, answers: { "Which colour?": "Blue" } },
  });
  const aborted = new AbortController();
  const pending = canUseTool("Edit", {}, { signal: aborted.signal, toolUseID: "t4" });
  aborted.abort();
  assert.equal((await pending).behavior, "deny");
  await engine.close();
});

test("subscription, version and model checks fail the thread before any prompt", async () => {
  const onKey = fakeClaudeSdk({ account: { apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } });
  await assert.rejects(new ClaudeEngine({ sdk: onKey.sdk }).startThread({ cwd: "/tmp" }), RuntimeAuthError);
  assert.equal(onKey.queries[0].closed, true);
  const relaxed = await new ClaudeEngine({ sdk: onKey.sdk, requireSubscription: false }).startThread({ cwd: "/tmp" });
  await relaxed.close();
  const old = fakeClaudeSdk({ version: "2.0.1" });
  await assert.rejects(new ClaudeEngine({ sdk: old.sdk }).startThread({ cwd: "/tmp" }), RuntimeCompatibilityError);
  const models = fakeClaudeSdk();
  await assert.rejects(new ClaudeEngine({ sdk: models.sdk }).startThread({ cwd: "/tmp", model: "claude-nope" }), RuntimeModelUnavailableError);
  await assert.rejects(new ClaudeEngine({ sdk: models.sdk }).startThread({ cwd: "/tmp", model: "claude-haiku-5-5", effort: "max" }), RuntimeModelUnavailableError);
});

test("availability and models come from the no-prompt probe", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  const availability = await engine.availability();
  assert.deepEqual(availability, {
    provider: "claude", ready: true, reason: "ready", message: "Claude is signed in with a Claude subscription.", version: "2.1.308",
    account: { kind: "subscription", plan: "max", email: "someone@example.com" },
  });
  assert.deepEqual(await engine.models(), [{ id: "claude-haiku-5-5", label: "Haiku 5.5", description: "Fast", efforts: ["low", "medium", "high"], fastMode: false, isDefault: false }]);
  assert.equal(queries.every((query) => query.closed && query.inputs.length === 0), true);
  const signedOut = fakeClaudeSdk({ account: {} });
  assert.equal((await new ClaudeEngine({ sdk: signedOut.sdk }).availability()).reason, "signed-out");
});

test("usage() reads the plan's windows from a probe that starts no MCP server", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    usage: {
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 46, resets_at: "2026-10-22T19:40:00.445Z" },
        seven_day: { utilization: 26, resets_at: "2026-10-28T06:00:00.445Z" },
        seven_day_opus: null,
        seven_day_oauth_apps: { utilization: 3, resets_at: null },
        model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: "2026-10-28T06:00:00.000Z" }],
      },
    },
  });
  const report = await new ClaudeEngine({ sdk }).usage();
  assert.equal(report.available, true);
  assert.equal(report.plan, "max");
  assert.deepEqual(report.windows, [
    { kind: "session", name: "five_hour", usedPercent: 46, resetsAt: new Date("2026-10-22T19:40:00.445Z") },
    { kind: "weekly", name: "seven_day", usedPercent: 26, resetsAt: new Date("2026-10-28T06:00:00.445Z") },
    { kind: "weekly", name: "seven_day_fable", model: "Fable", usedPercent: 0, resetsAt: new Date("2026-10-28T06:00:00.000Z") },
  ]);
  assert.deepEqual(queries[0].calls.at(-1), { method: "usage", args: [{ skipBehaviors: true }] });
  assert.equal(queries[0].options.strictMcpConfig, true);
  assert.deepEqual(queries[0].options.mcpServers, {});
  assert.equal(queries[0].closed, true);
  const none = fakeClaudeSdk();
  assert.deepEqual((await new ClaudeEngine({ sdk: none.sdk }).usage()).windows, []);
});

test("commands() lists slash commands and skills with the folder's settings loaded", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    commands: [
      { name: "compact", description: "Clear history but keep a summary", argumentHint: "<instructions>", builtin: true },
      { name: "figma:figma-use", description: "Use Figma", argumentHint: "" },
      { name: "compact", description: "A duplicate", argumentHint: "" },
    ],
  });
  assert.deepEqual(await new ClaudeEngine({ sdk }).commands({ cwd: "/tmp/work" }), [
    { name: "compact", kind: "command", description: "Clear history but keep a summary", argumentHint: "<instructions>", builtin: true },
    { name: "figma:figma-use", kind: "command", description: "Use Figma" },
  ]);
  assert.equal(queries[0].options.cwd, "/tmp/work");
  assert.equal(queries[0].options.settingSources, undefined);
  assert.equal(queries[0].options.strictMcpConfig, true);
  assert.equal(queries[0].inputs.length, 0);
});

test("a usage limit fails the turn with its reset time", async () => {
  const { sdk } = fakeClaudeSdk({
    onUser: (_message, query) => {
      query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1800000000, rateLimitType: "five_hour" } });
      query.emit({ type: "assistant", parent_tool_use_id: null, error: "rate_limit", message: { id: "m", content: [{ type: "text", text: "You've hit your limit" }] } });
      query.emit({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm", modelUsage: {} });
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const result = await thread.run("hi").result;
  assert.equal(result.status, "failed");
  assert.equal(result.error?.kind, "usage-limit");
  assert.equal(result.error?.resetsAt?.getTime(), 1800000000 * 1000);
  await engine.close();
});

test("a process exit fails the turn; the next turn resumes the session in a new process", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      if (queries.length === 1) query.end();
      else replyMessages("back").forEach((m) => query.emit(m));
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const failed = await thread.run("hi").result;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.kind, "connection");
  const next = await thread.run("again").result;
  assert.equal(next.text, "back");
  assert.equal(queries[1].options.resume, thread.id);
  await engine.close();
});

test("a turn the agent starts itself gets a handle and reaches subscribers", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const seen: string[] = [];
  thread.subscribe((event) => seen.push(event.type));
  replyMessages("A background agent finished.").forEach((m) => queries[0].emit(m));
  await until(() => seen.includes("turn.completed"));
  assert.deepEqual(seen, ["turn.started", "text.delta", "text.done", "turn.completed"]);
  await engine.close();
});

test("subagent transcripts and resumeThread", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.resumeThread("saved-session", { cwd: "/tmp" });
  assert.equal(queries[0].options.resume, "saved-session");
  const transcript = await thread.subagentTranscript("agent-1");
  assert.equal(transcript.length, 3);
  assert.deepEqual(transcript[1], { kind: "tool", tool: { kind: "builtin", name: "Glob", input: { pattern: "*.md" } }, output: "README.md" });
  // Read back from the transcript, which records no status.
  assert.deepEqual(await thread.lastTurn(), { status: "unknown", text: "Hello" });
  // A session that never got a prompt is opened fresh under its ID.
  await engine.resumeThread("never-prompted", { cwd: "/tmp" });
  assert.equal(queries[1].options.sessionId, "never-prompted");
  assert.equal(queries[1].options.resume, undefined);
  await engine.close();
});

test("lastTurn reports a turn this thread ran", async () => {
  const { sdk } = fakeClaudeSdk({ onUser: (_message, query) => replyMessages("Done").forEach((m) => query.emit(m)) });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Hi");
  assert.equal((await thread.lastTurn())?.status, "running");
  await turn.result;
  assert.deepEqual(await thread.lastTurn(), { turnId: await turn.id, status: "completed", text: "Done" });
  await engine.close();
});

test("deleteThread removes the session and the files kept beside it", async () => {
  const home = await mkdtemp(join(tmpdir(), "ae-claude-home-"));
  const id = "0f9d8a6e-1111-4222-8333-444455556666";
  await mkdir(join(home, "projects", "-tmp-work", id, "subagents"), { recursive: true });
  await writeFile(join(home, "projects", "-tmp-work", `${id}.jsonl`), "{}\n");
  await writeFile(join(home, "projects", "-tmp-work", "other.jsonl"), "{}\n");
  await mkdir(join(home, "file-history", id), { recursive: true });
  await mkdir(join(home, "todos"), { recursive: true });
  await writeFile(join(home, "todos", `${id}-agent-${id}.json`), "[]");
  const fake = fakeClaudeSdk();
  const { deleted } = fake;
  // Like the real one, deleteSession removes the transcript itself.
  const sdk = {
    ...fake.sdk,
    deleteSession: async (session: string, options?: { dir?: string }) => {
      await fake.sdk.deleteSession(session, options);
      for (const project of await readdir(join(home, "projects"))) await rm(join(home, "projects", project, `${session}.jsonl`), { force: true });
    },
  };
  const engine = new ClaudeEngine({ sdk, configDir: home });
  await engine.deleteThread(id, { cwd: "/tmp/work" });
  assert.deepEqual(deleted, [{ id, dir: "/tmp/work" }]);
  assert.deepEqual(await readdir(join(home, "projects", "-tmp-work")), ["other.jsonl"]);
  assert.deepEqual(await readdir(join(home, "file-history")), []);
  assert.deepEqual(await readdir(join(home, "todos")), []);
  // A project folder left with only an empty memory folder is removed too.
  const solo = "1f9d8a6e-1111-4222-8333-444455556666";
  await mkdir(join(home, "projects", "-tmp-solo", "memory"), { recursive: true });
  await writeFile(join(home, "projects", "-tmp-solo", `${solo}.jsonl`), "{}\n");
  await engine.deleteThread(solo, { cwd: "/tmp/solo" });
  assert.deepEqual((await readdir(join(home, "projects"))).sort(), ["-tmp-work"]);
  await assert.rejects(engine.deleteThread("../etc", { cwd: "/tmp" }), /not a Claude session ID/);
});

test("read-only access refuses writes", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  await engine.startThread({ cwd: "/tmp", access: "read-only", claude: { disallowedTools: ["WebFetch"] } });
  assert.equal(queries[0].options.permissionMode, "dontAsk");
  assert.deepEqual(queries[0].options.disallowedTools, ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash", "WebFetch"]);
  await engine.close();
});

test("a process that throws mid-turn fails it as a lost connection", async () => {
  const { sdk } = fakeClaudeSdk({ onUser: (_message, query) => query.fail(new Error("Claude Code process exited with code 1")) });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const result = await thread.run("hi").result;
  assert.equal(result.status, "failed");
  assert.equal(result.error?.kind, "connection");
  assert.match(result.error?.message ?? "", /exited with code 1/);
  await engine.close();
});

test("alwaysLoad reaches stdio and http servers", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  await engine.startThread({
    cwd: "/tmp",
    mcpServers: { geo: { command: "/usr/bin/node", args: ["geo.js"], alwaysLoad: true }, remote: { type: "http", url: "https://x.test/mcp", alwaysLoad: false } },
  });
  assert.deepEqual(queries[0].options.mcpServers, {
    geo: { type: "stdio", command: "/usr/bin/node", args: ["geo.js"], alwaysLoad: true },
    remote: { type: "http", url: "https://x.test/mcp", alwaysLoad: false },
  });
  await engine.close();
});

test("MCP servers go over stdin with the bundled Claude Code and on the command line with a custom one", async () => {
  const bundled = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk: bundled.sdk });
  await engine.startThread({ cwd: "/tmp", mcpServers: { notes: { command: "node", env: { TOKEN: "secret" } } } });
  await engine.usage();
  assert.deepEqual(bundled.queries.map((query) => query.options.mcpServersDelivery), ["initialize", "initialize"]);
  await engine.close();

  const custom = fakeClaudeSdk();
  const own = new ClaudeEngine({ sdk: custom.sdk, executable: "/opt/claude" });
  await own.startThread({ cwd: "/tmp" });
  await own.startThread({ cwd: "/tmp", claude: { executable: "/opt/claude-next" } });
  assert.deepEqual(custom.queries.map((query) => query.options.mcpServersDelivery), ["argv", "argv"]);
  await own.close();

  const extra = fakeClaudeSdk();
  const viaExtra = new ClaudeEngine({ sdk: extra.sdk });
  await viaExtra.startThread({ cwd: "/tmp", claude: { extra: { pathToClaudeCodeExecutable: "/opt/claude" } } });
  await viaExtra.startThread({ cwd: "/tmp", claude: { extra: { spawnClaudeCodeProcess: () => undefined } } });
  await viaExtra.startThread({ cwd: "/tmp", claude: { extra: { spawnClaudeCodeProcess: () => undefined, mcpServersDelivery: "initialize" } } });
  assert.deepEqual(extra.queries.map((query) => query.options.mcpServersDelivery), ["argv", "argv", "initialize"]);
  await viaExtra.close();

  const chosen = fakeClaudeSdk();
  const opted = new ClaudeEngine({ sdk: chosen.sdk, executable: "/opt/claude", mcpServersDelivery: "initialize" });
  await opted.startThread({ cwd: "/tmp" });
  assert.equal(chosen.queries[0].options.mcpServersDelivery, "initialize");
  await opted.close();
});

test("Claude Code keeps a finished turn's reply when auto mode couldn't check an action, and reads settings any version can", async () => {
  const { sdk, queries } = fakeClaudeSdk();
  const engine = new ClaudeEngine({ sdk });
  await engine.startThread({ cwd: "/tmp", access: "auto", fastMode: true });
  await engine.startThread({ cwd: "/tmp", env: { CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "0" }, claude: { extra: { settingsDelivery: "initialize" } } });
  const [plain, chosen] = queries.map((query) => query.options);
  assert.equal(plain.env.CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR, "1");
  assert.equal(plain.settingsDelivery, "argv");
  assert.equal(chosen.env.CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR, "0", "the host's own value wins");
  assert.equal(chosen.settingsDelivery, "initialize");
  await engine.close();
});

test("interruptTurn stops the active turn by ID and ignores any other", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onInterrupt: (query) => query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], modelUsage: {} }),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Wait");
  await thread.interruptTurn("not-this-turn");
  assert.equal(queries[0].calls.some((call) => call.method === "interrupt"), false);
  await thread.interruptTurn(await turn.id);
  assert.equal((await turn.result).status, "interrupted");
  await engine.close();
});

test("tool progress and plans stream in the turn; a background task ending later reaches subscribers", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => {
      const [init, start, blockStart, delta, assistant, result] = replyMessages("Started the build");
      for (const message of [init, start, blockStart, delta]) query.emit(message);
      query.emit({ type: "system", subtype: "status", status: "requesting" });
      query.emit({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_tools", role: "assistant", content: [
        { type: "tool_use", id: "todo", name: "TodoWrite", input: { todos: [{ content: "Build", status: "in_progress", activeForm: "Building" }] } },
        { type: "tool_use", id: "bash", name: "Bash", input: { command: "npm run build", run_in_background: true } },
      ] } });
      query.emit({ type: "tool_progress", tool_use_id: "bash", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: 2 });
      query.emit({ type: "system", subtype: "task_started", task_id: "bg-1", tool_use_id: "bash", description: "npm run build", task_type: "local_bash", is_backgrounded: true });
      query.emit(assistant);
      query.emit(result);
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", model: "claude-haiku-5-5" });
  const seen: AgentEvent[] = [];
  thread.subscribe((event) => seen.push(event));
  const turn = thread.run("Build it in the background");
  const events = await collect(turn);
  assert.deepEqual(events.map((event) => event.type), [
    "turn.started", "text.delta", "status", "tool.started", "plan.updated", "tool.started", "tool.progress", "task.started", "text.done", "turn.completed",
  ]);
  assert.equal((await turn.result).text, "Started the build");

  // The shell finishes after the turn: no turn is running, so only subscribers hear about it.
  queries[0].emit({ type: "system", subtype: "task_notification", task_id: "bg-1", tool_use_id: "bash", status: "completed", output_file: "/tmp/bg-1.log", summary: "Build passed" });
  await until(() => seen.at(-1)?.type === "task.ended");
  assert.deepEqual(seen.at(-1), {
    threadId: thread.id, turnId: "", type: "task.ended", taskId: "bg-1", status: "completed", summary: "Build passed", outputFile: "/tmp/bg-1.log",
  });
  assert.equal(thread.activeTurn, undefined);
  await engine.close();
});

test("a model Claude Code picked instead of the requested one fails the turn as a model error", async () => {
  const { sdk } = fakeClaudeSdk({
    onUser: (_message, query) => query.emit({ type: "system", subtype: "init", model: "claude-other", claude_code_version: "2.1.326" }),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", model: "claude-haiku-5-5" });
  const result = await thread.run("Hi").result;
  assert.equal(result.status, "failed");
  assert.deepEqual(result.error, { kind: "model", message: "Claude Code selected claude-other; claude-haiku-5-5 was requested.", retryable: false });
  await engine.close();
});

test("a mid-turn switch to a model outside fallbackModels fails the turn as a model error; a listed fallback does not", async () => {
  const reroute = (to: string) => ({ type: "system", subtype: "model_refusal_fallback", original_model: "claude-haiku-5-5", fallback_model: to, trigger: "refusal", direction: "retry", request_id: null, content: "" });
  const { sdk } = fakeClaudeSdk({
    onUser: (message, query) => {
      const text = String(message.message?.content?.[0]?.text ?? message.message?.content ?? "");
      query.emit(reroute(text.includes("listed") ? "claude-fallback" : "claude-other"));
      query.emit({ type: "result", subtype: "success", is_error: false, result: "done", modelUsage: {} });
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", model: "claude-haiku-5-5", fallbackModels: ["claude-fallback"] });
  const unlisted = await thread.run("Hi").result;
  assert.equal(unlisted.status, "failed");
  assert.deepEqual(unlisted.error, { kind: "model", message: "Claude selected claude-other; claude-haiku-5-5 was requested.", retryable: false });
  const listed = await thread.run("Hi, listed").result;
  assert.equal(listed.status, "completed");
  await engine.close();
});
