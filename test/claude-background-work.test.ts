/**
 * @file What happens to a Claude thread's background work when a turn changes its
 * access or output schema, and when the Claude Code process running it ends.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeEngine } from "../src/claude/engine.ts";
import type { AgentEvent, ThreadOptions } from "../src/types.ts";
import { until } from "./fake-app-server.ts";
import { fakeClaudeSdk, replyMessages, type FakeClaudeScript, type FakeQuery } from "./fake-claude-sdk.ts";

const SCHEMA = { type: "object", properties: { ok: { type: "boolean" } } };

/** Starts a shell command in the background, as Claude Code reports it. */
function startShell(query: FakeQuery, id = "bg-1", extra: Record<string, unknown> = {}) {
  query.emit({ type: "system", subtype: "task_started", task_id: id, task_type: "local_bash", description: "npm run dev", tool_use_id: `tool-${id}`, ...extra });
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: id, task_type: "local_bash", description: "npm run dev", ...extra }] });
}

/** A thread whose first turn leaves a command running in the background. */
async function threadWithWork(options: Partial<ThreadOptions> = {}, script: FakeClaudeScript = {}) {
  let turns = 0;
  const fake = fakeClaudeSdk({
    onUser: (_message, query) => {
      if (turns++ === 0) startShell(query);
      replyMessages("ok").forEach((message) => query.emit(message));
    },
    ...script,
  });
  const engine = new ClaudeEngine({ sdk: fake.sdk });
  const thread = await engine.startThread({ cwd: "/tmp", ...options });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  await thread.run("Start the server").result;
  const modes = () => fake.queries[0]!.calls.filter((call) => call.method === "setPermissionMode").map((call) => call.args[0]);
  const ended = () => events.filter((event) => event.type === "task.ended" || event.type === "subagent.ended");
  return { ...fake, engine, thread, events, modes, ended };
}

test("a change of access Claude Code can make while it runs keeps the process and its background work", async () => {
  const { thread, engine, queries, modes, ended } = await threadWithWork({ access: "full" });
  for (const access of ["accept-edits", "ask", "auto", "full"] as const) assert.equal((await thread.run("Go on", { access }).result).status, "completed", access);
  assert.deepEqual(modes(), ["acceptEdits", "default", "auto", "bypassPermissions"]);
  assert.equal(queries.length, 1);
  assert.deepEqual(ended(), []);
  assert.equal((await thread.tasks()).length, 1);
  // The same access again asks nothing of Claude Code.
  await thread.run("Go on", { access: "full" }).result;
  assert.equal(modes().length, 4);
  await engine.close();
});

for (const [what, from, change] of [
  ["access level", { access: "accept-edits" }, { access: "full" }],
  ["access level", { access: "full" }, { access: "read-only" }],
  ["access level", { access: "read-only" }, { access: "ask" }],
  ["output schema", { access: "full" }, { outputSchema: SCHEMA }],
  ["output schema", { outputSchema: SCHEMA }, { outputSchema: null }],
  ["access level and output schema", { access: "full" }, { access: "read-only", outputSchema: SCHEMA }],
] as Array<[string, Partial<ThreadOptions>, Record<string, unknown>]>) {
  test(`a change that needs a restart fails its turn while background work runs: ${JSON.stringify(from)} to ${JSON.stringify(change)}`, async () => {
    const { thread, engine, queries, ended } = await threadWithWork(from);
    const refused = await thread.run("Change", change).result;
    assert.equal(refused.status, "failed");
    assert.match(refused.error!.message, new RegExp(`restart to change the ${what}, which would stop its background work \\(npm run dev\\)`, "u"));
    assert.equal(queries.length, 1);
    assert.equal(queries[0]!.inputs.length, 1);
    assert.deepEqual(ended(), []);

    // Nothing changed, so a turn without the change runs as before, in the same process.
    assert.equal((await thread.run("Carry on").result).status, "completed");
    assert.equal(queries.length, 1);

    // Once the work has ended, the same turn goes through.
    queries[0]!.emit({ type: "system", subtype: "task_notification", task_id: "bg-1", status: "stopped" });
    await until(() => ended().length === 1);
    assert.equal((await thread.run("Change", change).result).status, "completed");
    assert.equal(queries.length, 2);
    assert.equal(ended().length, 1);
    await engine.close();
  });
}

test("a watcher Claude Code calls ambient doesn't hold up a restart, and is reported as ended by it", async () => {
  let started = false;
  const { thread, engine, queries, ended } = await threadWithWork({ access: "full" }, {
    onUser: (_message, query) => {
      if (!started) startShell(query, "watch", { ambient: true });
      started = true;
      replyMessages("ok").forEach((message) => query.emit(message));
    },
  });
  assert.equal((await thread.run("Look", { access: "read-only" }).result).status, "completed");
  assert.equal(queries.length, 2);
  assert.equal(ended().length, 1);
  assert.deepEqual(await thread.tasks(), []);
  await engine.close();
});

test("a switch Claude Code refuses restarts it instead", async () => {
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (_message, query) => replyMessages("ok").forEach((message) => query.emit(message)),
    // An account or model without auto mode gets another one.
    onPermissionMode: () => ({ mode: "default" }),
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", access: "ask" });
  assert.equal((await thread.run("Go", { access: "auto" }).result).status, "completed");
  assert.equal(queries.length, 2);
  assert.equal(queries[1]!.options.permissionMode, "auto");
  await engine.close();
});

test("a switch Claude Code answers with another mode is undone when the turn can't go ahead", async () => {
  const { thread, engine, queries, modes } = await threadWithWork({ access: "full" }, {
    onPermissionMode: (mode) => ({ mode: mode === "auto" ? "default" : mode }),
  });
  const refused = await thread.run("Go", { access: "auto" }).result;
  assert.match(refused.error!.message, /restart to change the access level/u);
  assert.deepEqual(modes(), ["auto", "bypassPermissions"]);
  assert.equal(queries.length, 1);
  await engine.close();
});

/** What the SDK does with a request still waiting when its process goes. */
const unanswered = () => new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Query closed before response received")), 10));

test("a process that dies while it switches fails the turn, and its prompt never runs", async () => {
  const prompts: string[] = [];
  const { sdk, queries } = fakeClaudeSdk({
    onUser: (message, query) => {
      prompts.push(message.message.content);
      replyMessages("ok").forEach((reply) => query.emit(reply));
    },
    onPermissionMode: (_mode, query) => {
      query.fail(new Error("killed"));
      return unanswered();
    },
  });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", access: "ask" });
  await thread.run("one").result;
  const failed = await thread.run("two", { access: "accept-edits" }).result;
  assert.equal(failed.error?.kind, "connection");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(prompts, ["one"]);
  assert.equal(queries.length, 1);
  // The thread carries on with the next turn, on a new process.
  assert.equal((await thread.run("three").result).status, "completed");
  assert.deepEqual(prompts, ["one", "three"]);
  await engine.close();
});

test("closing a thread while it switches starts no new process", async () => {
  const { sdk, queries } = fakeClaudeSdk({ onPermissionMode: unanswered });
  const engine = new ClaudeEngine({ sdk });
  const thread = await engine.startThread({ cwd: "/tmp", access: "ask" });
  const turn = thread.run("Go", { access: "accept-edits" });
  await until(() => queries[0]!.calls.some((call) => call.method === "setPermissionMode"));
  await thread.close();
  assert.equal((await turn.result).status, "interrupted");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(queries.length, 1);
  assert.equal(queries[0]!.closed, true);
  await engine.close();
});

test("a permission mode set in claude.extra outlasts a change of access", async () => {
  const { thread, engine, modes } = await threadWithWork({ access: "ask", claude: { extra: { permissionMode: "dontAsk" } } });
  assert.equal((await thread.run("Go", { access: "accept-edits" }).result).status, "completed");
  assert.deepEqual(modes(), ["dontAsk"]);
  await engine.close();
});

test("work running when the process dies is reported as ended, before the turn fails", async () => {
  const { thread, engine, queries, events } = await threadWithWork({}, {
    onUser: (_message, query) => {
      if (query.inputs.length > 1) return;
      startShell(query);
      query.emit({ type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "call-1", description: "Look around", task_type: "local_agent" });
      replyMessages("ok").forEach((message) => query.emit(message));
    },
  });
  const turn = thread.run("Wait");
  await until(() => queries[0]!.inputs.length === 2);
  queries[0]!.fail(new Error("killed"));
  const result = await turn.result;
  assert.equal(result.error?.kind, "connection");
  const base = { threadId: thread.id, turnId: await turn.id };
  const summary = "Its Claude Code process ended.";
  assert.deepEqual(events.slice(-3, -1), [
    { ...base, type: "task.ended", taskId: "bg-1", status: "stopped", summary },
    { ...base, type: "subagent.ended", subagentId: "agent-1", status: "stopped", summary },
  ]);
  assert.equal(events.at(-1)!.type, "turn.failed");
  assert.deepEqual(await thread.tasks(), []);
  await engine.close();
  // Closing has nothing left to end.
  assert.equal(events.filter((event) => event.type === "task.ended").length, 1);
});

test("work running when the process dies between turns is reported too", async () => {
  const { thread, engine, queries, ended } = await threadWithWork();
  queries[0]!.end();
  await until(() => ended().length === 1);
  assert.deepEqual(ended(), [{ threadId: thread.id, turnId: "", type: "task.ended", taskId: "bg-1", status: "stopped", summary: "Its Claude Code process ended." }]);
  await engine.close();
});

test("a task that finished just before its process ended is reported as completed", async () => {
  const { thread, engine, queries, events, ended } = await threadWithWork();
  queries[0]!.emit({ type: "system", subtype: "task_updated", task_id: "bg-1", patch: { status: "completed" } });
  await until(() => events.some((event) => event.type === "task.progress"));
  await thread.close();
  assert.deepEqual(ended(), [{ threadId: thread.id, turnId: "", type: "task.ended", taskId: "bg-1", status: "completed" }]);
  await engine.close();
});

test("closing a thread reports its background work as ended", async () => {
  const { thread, engine, ended } = await threadWithWork();
  await thread.close();
  assert.equal(ended().length, 1);
  await engine.close();
});
