/**
 * @file A Claude thread's life against a fake SDK, with the receipts
 * (`command_lifecycle`) and orders recorded from Claude Code: what became of
 * each steer, a Stop that always ends and how far it reaches, endings, work
 * still going and scheduled, and what changing options would take.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeEngine, type ClaudeEngineOptions } from "../src/claude/engine.ts";
import { AgentEngineError, RuntimeConnectionError, SteerRejectedError, UnsupportedFeatureError } from "../src/errors.ts";
import type { AgentEvent, ChangePlan, ThreadOptions, TurnResult } from "../src/types.ts";
import { until } from "./fake-app-server.ts";
import { type FakeClaudeScript, type FakeQuery, fakeClaudeSdk, replyMessages } from "./fake-claude-sdk.ts";

const CWD = "/tmp";

/** What Claude Code says it did with a message. */
const receipt = (query: FakeQuery, uuid: unknown, state: string) => query.emit({ type: "command_lifecycle", command_uuid: uuid, state });

/** Claude takes a prompt: its receipts come before the session's first message, as they do from Claude Code. */
function starts(query: FakeQuery, uuid: unknown, text = "Working") {
  receipt(query, uuid, "queued");
  receipt(query, uuid, "started");
  const [init, begin, block, delta] = replyMessages(text);
  for (const message of [init!, begin!, block!, delta!]) query.emit(message);
}

const result = (text: string, extra: Record<string, unknown> = {}) => ({ ...replyMessages(text).at(-1)!, ...extra });
const stopped = { type: "result", subtype: "error_during_execution", is_error: true, errors: [], num_turns: 1 };

/** A thread whose prompts start and then wait, unless the script says otherwise. Later messages are only queued. */
async function open(script: FakeClaudeScript = {}, options: Partial<ThreadOptions> = {}, engineOptions: Partial<ClaudeEngineOptions> = {}) {
  const fake = fakeClaudeSdk({
    onUser: (message, query) => (query.inputs.length === 1 ? starts(query, message.uuid) : receipt(query, message.uuid, "queued")),
    onInterrupt: (query) => void query.emit(stopped),
    ...script,
  });
  const engine = new ClaudeEngine({ sdk: fake.sdk, ...engineOptions });
  const thread = await engine.startThread({ cwd: CWD, ...options });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  const query = () => fake.queries.at(-1)!;
  const working = () => until(() => events.some((event) => event.type === "text.delta"));
  const called = (method: string) => fake.queries.flatMap((entry) => entry.calls).filter((call) => call.method === method);
  return { ...fake, engine, thread, events, query, working, called };
}

const steps = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "steer.updated" ? [event.status] : []));
const ends = (events: AgentEvent[]) => events.filter((event) => event.type === "turn.completed" || event.type === "turn.failed").length;
const ending = ({ status, threadState, prompt }: TurnResult) => ({ status, threadState, prompt });

/** A few rounds of everything that's already due. */
const quiet = async () => {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setImmediate(resolve));
};

// ── Steers ──────────────────────────────────────────────────────────────────

test("a steer Claude reads between two tools is accepted, then read, in the turn", async () => {
  const { thread, engine, events, query, working } = await open();
  const turn = thread.run("Start");
  await working();
  const steer = await turn.steer("Also this");
  await until(() => query().inputs.length === 2);
  assert.equal(query().inputs[1]!.uuid, steer.id);
  receipt(query(), steer.id, "started");
  assert.equal(await steer.outcome, "read");
  query().emit(result("Done", { user_message_uuids: [await turn.id, steer.id] }));
  assert.equal((await turn.result).text, "Done");
  assert.deepEqual(steps(events), ["accepted", "read"]);
  await engine.close();
});

test("a steer too late for the reply is answered straight after it, in the same turn, even when the result says nothing is queued", async () => {
  const { thread, engine, events, query, working } = await open();
  const turn = thread.run("Start");
  await working();
  const steer = await turn.steer("Say pear too");
  query().emit(result("Apple", { queued_turn_count: 0 }));
  await quiet();
  assert.ok(thread.activeTurn, "the turn waits for the steer");
  receipt(query(), steer.id, "started");
  replyMessages("Pear", "msg_2").forEach((message) => query().emit(message));
  assert.deepEqual([(await turn.result).text, await steer.outcome], ["Pear", "read"]);
  assert.deepEqual([ends(events), events.filter((event) => event.type === "turn.started").length], [1, 1]);
  await engine.close();
});

test("a turn that's waiting for a late steer ends with the reply it has when the steer never starts", async (context) => {
  const { thread, engine, events, query, working } = await open();
  const turn = thread.run("Start");
  await working();
  const steer = await turn.steer("Also this");
  context.mock.timers.enable({ apis: ["setTimeout"] });
  query().emit(result("Apple"));
  await quiet();
  context.mock.timers.tick(10_000);
  assert.deepEqual([(await turn.result).text, (await turn.result).status], ["Apple", "completed"]);
  assert.equal(await steer.outcome, "held", "Claude still has it");
  context.mock.timers.reset();
  assert.deepEqual((await thread.pendingWork()).map(({ id, kind, lostOnClose }) => [id, kind, lostOnClose]), [[steer.id, "steer", true]]);

  // When it does start, it's a turn of its own, with the steer's ID.
  receipt(query(), steer.id, "started");
  replyMessages("Late answer", "msg_2").forEach((message) => query().emit(message));
  await until(() => ends(events) === 2);
  assert.deepEqual(await thread.lastTurn(), { turnId: steer.id, status: "completed", text: "Late answer" });
  await engine.close();
});

test("a steer Claude hadn't read when it was stopped is taken back and dropped", async () => {
  const { thread, engine, events, query, working } = await open({
    onInterrupt: (fake) => (fake.emit(stopped), { still_queued: [String(fake.inputs[1]!.uuid)] }),
    onCancel: (uuid, fake) => (receipt(fake, uuid, "cancelled"), true),
  });
  const turn = thread.run("Start");
  await working();
  const steer = await turn.steer("Also this");
  await turn.interrupt();
  assert.equal(await steer.outcome, "dropped");
  assert.deepEqual(steps(events), ["accepted", "dropped"]);
  assert.equal(query().closed, false);
  await engine.close();
});

test("a steer Claude won't give back is held, and read in the turn it starts", async () => {
  const { thread, engine, events, query, working } = await open({
    onInterrupt: (fake) => (fake.emit(stopped), { still_queued: [String(fake.inputs[1]!.uuid)] }),
  });
  const turn = thread.run("Start");
  await working();
  const steer = await turn.steer("Also this");
  await turn.interrupt();
  assert.equal(await steer.outcome, "held");
  receipt(query(), steer.id, "started");
  replyMessages("Did it", "msg_2").forEach((message) => query().emit(message));
  await until(() => ends(events) === 2);
  assert.deepEqual(events.flatMap((event) => (event.type === "steer.updated" ? [[event.status, event.turnId]] : [])), [
    ["accepted", await turn.id], ["held", await turn.id], ["read", steer.id],
  ]);
  await engine.close();
});

test("without receipts, a steer is read when a reply names it and its fate unknown when none does", async () => {
  const { thread, engine, query, working } = await open({ onUser: (message, fake) => { if (fake.inputs.length === 1) replyMessages("Working").slice(0, 4).forEach((entry) => fake.emit(entry)); } });
  const turn = thread.run("Start");
  await working();
  const [named, unnamed] = [await turn.steer("One"), await turn.steer("Two")];
  query().emit(result("Done", { user_message_uuids: [await turn.id, named.id] }));
  await turn.result;
  assert.deepEqual([await named.outcome, await unnamed.outcome], ["read", "unknown"]);
  await engine.close();
});

test("steers go down with the process, and a turn being stopped takes no more", async () => {
  const lost = await open();
  const turn = lost.thread.run("Start");
  await lost.working();
  const steer = await turn.steer("Also this");
  lost.query().fail(new Error("killed"));
  assert.equal(await steer.outcome, "dropped");
  await turn.result;
  await lost.engine.close();

  const stopping = await open({ onInterrupt: () => undefined });
  const other = stopping.thread.run("Start");
  await stopping.working();
  const stop = other.interrupt();
  await assert.rejects(other.steer("Wait"), SteerRejectedError);
  stopping.query().emit(stopped);
  await stop;
  await stopping.engine.close();
});

// ── Endings ─────────────────────────────────────────────────────────────────

test("the ending says what became of the prompt", async () => {
  const cases: Array<[string, FakeClaudeScript, (query: FakeQuery) => void, ReturnType<typeof ending>]> = [
    ["finished", {}, (query) => query.emit(result("Done")), { status: "completed", threadState: "reusable", prompt: "kept" }],
    ["died with the process", {}, (query) => query.fail(new Error("killed")), { status: "failed", threadState: "reusable", prompt: "kept" }],
    ["died before Claude took it", { onUser: () => undefined }, (query) => query.fail(new Error("killed")), { status: "failed", threadState: "reusable", prompt: "unknown" }],
    ["refused by Claude Code", { onUser: () => undefined }, (query) => receipt(query, query.inputs[0]!.uuid, "refused"), { status: "failed", threadState: "reusable", prompt: "dropped" }],
  ];
  for (const [what, script, finish, expected] of cases) {
    const { thread, engine, query } = await open(script);
    const turn = thread.run("Start");
    await until(() => query().inputs.length === 1);
    await quiet();
    finish(query());
    assert.deepEqual(ending(await turn.result), expected, what);
    await engine.close();
  }
});

test("failures say whether the same call could work later", async () => {
  for (const [text, kind, retryable] of [["API Error: 529 overloaded", "rate-limit", true], ["Not logged in", "auth", false]] as const) {
    const { thread, engine, query, working } = await open();
    const turn = thread.run("Start");
    await working();
    query().emit(result(text, { is_error: true }));
    const { error } = await turn.result;
    assert.deepEqual([error?.kind, error?.retryable], [kind, retryable]);
    await engine.close();
  }
});

// ── Stop ────────────────────────────────────────────────────────────────────

test("a Stop Claude never answers ends the turn anyway, and the next call starts a new process on the session", async () => {
  const { thread, engine, queries, events, working } = await open({ onInterrupt: () => undefined }, { interrupt: { forceAfterMs: 20 } });
  const turn = thread.run("Start");
  await working();
  const old = queries[0]!;
  old.emit({ type: "system", subtype: "task_started", task_id: "bg-1", task_type: "local_bash", description: "npm run dev" });
  const steer = await turn.steer("Also this");
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "kept" });
  assert.equal(await steer.outcome, "dropped");
  assert.equal(old.closed, true);
  const notice = events.find((event) => event.type === "notice" && event.kind === "warning");
  assert.match(notice?.type === "notice" ? notice.message : "", /didn't stop in time.*npm run dev/u);
  assert.ok(events.some((event) => event.type === "task.ended" && event.status === "stopped"));
  assert.equal(ends(events), 1);

  const next = thread.run("Again");
  await until(() => queries.length === 2 && queries[1]!.inputs.length === 1);
  assert.equal(queries[1]!.options.resume, thread.id);
  queries[1]!.emit(result("Done"));
  assert.equal((await next.result).status, "completed");
  await engine.close();
});

test("an app can force a Stop that's still waiting, and a turn stopped with no time limit waits", async () => {
  const { thread, engine, query, working } = await open({ onInterrupt: () => undefined });
  const turn = thread.run("Start");
  await working();
  let over = false;
  const waiting = turn.interrupt({ forceAfterMs: Infinity }).then(() => (over = true));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(over, false);
  await turn.interrupt({ forceAfterMs: 0 });
  await waiting;
  assert.equal(query().closed, true);
  await engine.close();
});

test("with Infinity, an error Claude gives for the Stop is thrown, and the turn goes on and can still be steered", async () => {
  const { thread, engine, query, working } = await open({ onInterrupt: () => { throw new Error("cannot interrupt now"); } });
  const turn = thread.run("Start");
  await working();
  query().emit({ type: "system", subtype: "task_started", task_id: "shell-1", task_type: "local_bash", description: "npm run dev" });
  await assert.rejects(turn.interrupt({ forceAfterMs: Infinity, scope: "all" }), /cannot interrupt now/u);
  const steer = await turn.steer("Carry on");
  receipt(query(), steer.id, "started");
  query().emit(result("Done"));
  assert.deepEqual([(await turn.result).status, (await turn.result).text, await steer.outcome], ["completed", "Done", "read"]);
  await engine.close();
});

test("a seed goes with the first prompt that runs, whether the one before was never sent or was handed back", async () => {
  const seed = { provider: "codex", threadId: "old", turns: [{ entries: [{ kind: "message", role: "user", text: "Remember blue" }] }] } as never;
  const sent = (query: FakeQuery) => query.inputs.map((input) => JSON.stringify(input.message).includes("Remember blue"));
  const { thread, engine, query } = await open({}, { seed });
  const turn = thread.run("One");
  await turn.interrupt();
  assert.equal((await turn.result).prompt, "dropped");
  thread.run("Two");
  await until(() => query().inputs.length === 1);
  assert.deepEqual(sent(query()), [true]);
  await engine.close();

  const back = await open({ onUser: () => undefined, onInterrupt: (fake) => ({ still_queued: [String(fake.inputs[0]!.uuid)] }), onCancel: () => true }, { seed });
  const first = back.thread.run("One");
  await until(() => back.query().inputs.length === 1);
  await first.interrupt();
  assert.equal((await first.result).prompt, "dropped");
  back.thread.run("Two");
  await until(() => back.query().inputs.length === 2);
  assert.deepEqual(sent(back.query()), [true, true]);
  await back.engine.close();
});

test("a stopped turn's access doesn't reach the turn after it", async () => {
  const { thread, engine, query } = await open({ onInterrupt: () => undefined }, { access: "ask" });
  let answer!: () => void;
  const modes: string[] = [];
  query().setPermissionMode = (async (mode: string) => {
    modes.push(mode);
    if (modes.length === 1) await new Promise<void>((resolve) => (answer = resolve));
    return { mode };
  }) as never;
  const turn = thread.run("One", { access: "accept-edits" });
  await until(() => answer !== undefined);
  await turn.interrupt();
  assert.equal((await turn.result).prompt, "dropped");
  thread.run("Two", { access: "ask" });
  await quiet();
  answer();
  await until(() => query().inputs.length === 1);
  assert.deepEqual(modes, ["acceptEdits", "default"]);
  assert.equal((await thread.planChange({ cwd: CWD, access: "ask" })).how, "none");
  await engine.close();
});

test("a turn stopped before its prompt was sent ends at once, and the prompt is never sent", async () => {
  let answer!: (value: Record<string, unknown>) => void;
  const fake = fakeClaudeSdk({ usage: () => new Promise((resolve) => (answer = resolve)), onUser: (message, query) => starts(query, message.uuid) });
  const engine = new ClaudeEngine({ sdk: fake.sdk });
  const thread = await engine.resumeThread("s-old", { cwd: CWD });
  const turn = thread.run("Never mind");
  await until(() => answer !== undefined);
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "dropped" });
  answer({});
  await quiet();
  assert.deepEqual(fake.queries[0]!.inputs, []);
  await engine.close();
});

test("a prompt Claude hands back when stopped is dropped", async () => {
  const { thread, engine, query } = await open({
    onUser: (message, fake) => receipt(fake, message.uuid, "queued"),
    onInterrupt: (fake) => ({ still_queued: [String(fake.inputs[0]!.uuid)] }),
    onCancel: () => true,
  });
  const turn = thread.run("Start");
  await until(() => query().inputs.length === 1);
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "dropped" });
  await engine.close();
});

test("Stop reaches what its scope says, and tells the tasks before the turn", async () => {
  const reach = { turn: [], work: ["agent-1", "flow-1"], all: ["agent-1", "flow-1", "shell-1"] };
  for (const [scope, expected] of Object.entries(reach) as Array<[keyof typeof reach, string[]]>) {
    for (const from of ["call", "thread"] as const) {
      const { thread, engine, events, query, working } = await open({}, { interrupt: { scope: from === "thread" ? scope : "turn" } });
      const turn = thread.run("Start");
      await working();
      for (const [id, type] of [["agent-1", "local_agent"], ["flow-1", "local_workflow"], ["shell-1", "local_bash"]]) {
        query().emit({ type: "system", subtype: "task_started", task_id: id, task_type: type, description: id });
      }
      await until(() => events.filter((event) => event.type === "task.started" || event.type === "subagent.started").length === 3);
      await turn.interrupt(from === "call" ? { scope } : undefined);
      const calls = query().calls.filter((call) => call.method === "stopTask" || call.method === "interrupt");
      assert.deepEqual(calls.slice(0, -1).map((call) => call.args[0]).sort(), expected, `${scope}, from the ${from}`);
      assert.equal(calls.at(-1)!.method, "interrupt", "a task stopped after the turn wakes Claude into another");
      await engine.close();
    }
  }
  const { thread, engine, query } = await open();
  assert.equal(query().options.perTaskStopAffordance, true);
  await assert.rejects(engine.startThread({ cwd: CWD, interrupt: { scope: "everything" as never } }), UnsupportedFeatureError);
  await assert.rejects(engine.startThread({ cwd: CWD, interrupt: { forceAfterMs: -1 } }), AgentEngineError);
  await thread.close();
  await engine.close();
});

/** Claude starts a turn by itself. */
const wakes = (query: FakeQuery, text: string) => replyMessages(text, `msg_${text}`).slice(0, -1).forEach((message) => query.emit(message));

test("the turn Claude starts to answer that Stop ended its background work is stopped, and the app never hears of it", async () => {
  const { thread, engine, events, query, working, called } = await open();
  const turn = thread.run("Start");
  await working();
  query().emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent", description: "Look around" });
  await until(() => events.some((event) => event.type === "subagent.started"));
  await turn.interrupt();
  const before = events.length;
  wakes(query(), "Both are stopped");
  await until(() => called("interrupt").length === 2);
  // The app's next prompt is queued behind it, and is neither stopped nor answered by it.
  const next = thread.run("Carry on");
  await until(() => query().inputs.length === 2);
  query().emit(stopped);
  await quiet();
  assert.ok(thread.activeTurn);
  assert.deepEqual(events.slice(before).map((event) => event.type), ["turn.started"]);
  starts(query(), await next.id);
  query().emit(result("Carried on"));
  assert.equal((await next.result).text, "Carried on");
  assert.equal(called("interrupt").length, 2);
  await engine.close();
});

test("a turn Claude starts for any other reason is the app's to see", async (context) => {
  for (const [what, scope, later] of [["nothing was ended with the turn", "turn", 0], ["it came long after", "work", 3_000]] as const) {
    const { thread, engine, events, query, working, called } = await open();
    const turn = thread.run("Start");
    await working();
    query().emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent", description: "Look around" });
    await until(() => events.some((event) => event.type === "subagent.started"));
    await turn.interrupt({ scope });
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() + later });
    wakes(query(), "The build is done");
    query().emit(result("The build is done"));
    await until(() => ends(events) === 2);
    assert.equal(called("interrupt").length, 1, what);
    context.mock.timers.reset();
    await engine.close();
  }
});

// ── What is still going ─────────────────────────────────────────────────────

/** Claude uses a tool in the running turn, and it answers `output`. */
function uses(query: FakeQuery, name: string, input: unknown, output: unknown) {
  const id = `tool-${name}-${Math.random()}`;
  query.emit({ type: "assistant", parent_tool_use_id: null, message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  query.emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, tool_use_result: output });
}

test("pendingWork has the turn, background work and what Claude has scheduled, with what closing would lose", async () => {
  const { thread, engine, query, working } = await open();
  assert.deepEqual(await thread.pendingWork(), []);
  const turn = thread.run("Start");
  await working();
  const due = Date.now() + 600_000;
  query().emit({ type: "system", subtype: "task_started", task_id: "shell-1", task_type: "local_bash", description: "npm run dev" });
  uses(query(), "ScheduleWakeup", { delaySeconds: 600, prompt: "Check the build" }, { scheduledFor: due });
  uses(query(), "CronCreate", { cron: "0 9 * * *", prompt: "Morning check" }, { id: "cron-1", recurring: true });
  uses(query(), "CronCreate", { cron: "0 9 * * *", prompt: "Not this one" }, { id: "cron-2", recurring: true });
  uses(query(), "CronDelete", { id: "cron-2" }, { id: "cron-2" });
  await quiet();
  assert.deepEqual(await thread.pendingWork(), [
    { id: await turn.id, kind: "turn", description: "The running turn", lostOnClose: true },
    { id: "shell-1", kind: "shell", description: "npm run dev", lostOnClose: true },
    { id: "wakeup", kind: "wakeup", description: "Check the build", due: new Date(due), lostOnClose: true },
    { id: "cron-1", kind: "wakeup", description: "Morning check", lostOnClose: false },
  ]);

  // Claude's own list, which its Stop hook gets, replaces what was pieced together.
  const hooks = query().options.hooks.Stop;
  await hooks.at(-1).hooks[0]({ session_crons: [{ id: "w1", prompt: "Check the build", next_fire_at: due, recurring: false }] });
  query().emit(result("Done"));
  await turn.result;
  assert.deepEqual((await thread.pendingWork()).map(({ id }) => id), ["shell-1", "w1"]);

  // The process takes its one-offs and its background work with it.
  query().fail(new Error("killed"));
  await quiet();
  assert.deepEqual(await thread.pendingWork(), []);
  await engine.close();
});

test("the app's own Stop hooks are kept next to ours", async () => {
  const mine = { hooks: [async () => ({})] };
  const { engine, query } = await open({}, { claude: { extra: { hooks: { Stop: [mine], PreToolUse: [mine] } } } });
  const { hooks } = query().options;
  assert.equal(hooks.Stop[0], mine);
  assert.equal(hooks.Stop.length, 2);
  assert.deepEqual(hooks.PreToolUse, [mine]);
  await engine.close();
});

test("a turn that needs a restart is refused while a wakeup would be lost to it, and says so", async () => {
  const { thread, engine, query, working } = await open({}, { access: "ask" });
  const turn = thread.run("Start");
  await working();
  uses(query(), "ScheduleWakeup", { delaySeconds: 600, prompt: "Check the build" }, { scheduledFor: Date.now() + 600_000 });
  query().emit(result("Done"));
  await turn.result;
  const plan = await thread.planChange({ cwd: CWD, access: "full" });
  assert.deepEqual([plan.how, plan.because, plan.blockedBy.map(({ id }) => id)], ["restart", ["access"], ["wakeup"]]);
  const refused = await thread.run("Go on", { access: "full" }).result;
  assert.match(refused.error?.message ?? "", /cancel what it has scheduled \(Check the build\)/u);
  assert.equal(refused.prompt, "dropped");
  await engine.close();
});

// ── Changing options, opening ───────────────────────────────────────────────

const models = ["haiku", "sonnet", "opus"].map((value) => ({ value, displayName: value, description: "", supportedEffortLevels: ["low", "high"], supportsFastMode: true }));
const OPENED: ThreadOptions = { cwd: CWD, model: "haiku", effort: "low", access: "ask", instructions: "Be brief.", env: { A: "1" }, mcpServers: { notes: { command: "notes" } } };

test("planChange says what each option takes", async () => {
  const { thread, engine, query, working } = await open({ models }, OPENED);
  const turn = thread.run("Start");
  await working();
  query().emit({ type: "system", subtype: "task_started", task_id: "shell-1", task_type: "local_bash", description: "npm run dev" });
  query().emit(result("Done"));
  await turn.result;
  const cases: Array<[Partial<ThreadOptions>, ChangePlan["how"], Array<keyof ThreadOptions>]> = [
    [{}, "none", []],
    [{ title: "New", model: undefined, mode: "default", codex: { config: { a: 1 } }, interrupt: { scope: "all" }, openTimeoutMs: 1 }, "none", []],
    [{ model: "sonnet", effort: "high", fastMode: true, mode: "plan" }, "live", ["model", "effort", "fastMode", "mode"]],
    [{ access: "accept-edits" }, "live", ["access"]],
    [{ access: "full" }, "restart", ["access"]],
    [{ access: "read-only", model: "sonnet" }, "restart", ["access"]],
    [{ outputSchema: { type: "object" } }, "restart", ["outputSchema"]],
    [{ instructions: "Be long." }, "new-thread", ["instructions"]],
    [{ claude: { systemPrompt: "You are a release bot." }, env: {} }, "new-thread", ["claude"]],
    [{ claude: { extra: { systemPrompt: "You are a release bot." } } }, "new-thread", ["claude"]],
    [{ claude: { extra: { agent: "reviewer" } } }, "new-thread", ["claude"]],
    [{ claude: { extra: { systemPrompt: { type: "custom", prompt: "You are a release bot.", snapshot: false } } } }, "reopen", ["claude"]],
    [{ env: { A: "2" }, mcpServers: {}, access: "full" }, "reopen", ["env", "mcpServers"]],
    [{ claude: { tools: [] }, limits: { maxTurns: 2 }, fallbackModels: ["opus"] }, "reopen", ["claude", "limits", "fallbackModels"]],
    [{ cwd: "/elsewhere", env: {} }, "new-thread", ["cwd"]],
    [{ serviceTier: "fast" }, "refused", ["serviceTier"]],
  ];
  for (const [change, how, because] of cases) {
    const plan = await thread.planChange({ ...OPENED, ...change });
    assert.deepEqual([plan.how, [...plan.because].sort()], [how, [...because].sort()], JSON.stringify(change));
    assert.deepEqual(plan.blockedBy.map(({ id }) => id), how === "restart" || how === "reopen" ? ["shell-1"] : []);
  }
  await engine.close();
});

test("planChange asks for a new thread only when the prompt Claude gets is another one", async () => {
  const how = async (first: Partial<ThreadOptions>, next: Partial<ThreadOptions>) => {
    const { thread, engine } = await open({}, first);
    const plan = await thread.planChange({ cwd: CWD, ...next });
    await engine.close();
    return [plan.how, plan.because];
  };
  const bot = { systemPrompt: "You are a release bot." };
  assert.deepEqual(await how({}, { instructions: "" }), ["none", []]);
  assert.deepEqual(await how({ instructions: "" }, {}), ["none", []]);
  assert.deepEqual(await how({ claude: bot, instructions: "A" }, { claude: bot, instructions: "B" }), ["none", []]);
  assert.deepEqual(await how({ claude: bot }, { claude: { ...bot, tools: [] } }), ["reopen", ["claude"]]);
  assert.deepEqual(await how({ claude: bot }, {}), ["new-thread", ["claude"]]);
  assert.deepEqual(await how({ instructions: "A" }, {}), ["new-thread", ["instructions"]]);
});

test("what planChange calls live keeps the process, and what it calls a restart replaces it", async () => {
  const { thread, engine, queries } = await open({ models, onUser: (message, query) => (starts(query, message.uuid), query.emit(result("ok"))) }, { ...OPENED, strictModel: false });
  const { model: _model, effort: _effort, access: _access, ...rest } = OPENED;
  for (const change of [{ model: "sonnet" }, { effort: "high" }, { fastMode: true }, { mode: "plan" }, { mode: "default", access: "accept-edits" }, { access: "full" }, { outputSchema: { type: "object" } }] as const) {
    const before = queries.length;
    const { how } = await thread.planChange({ ...rest, strictModel: false, ...change });
    assert.equal((await thread.run("Hi", change).result).status, "completed", JSON.stringify(change));
    assert.equal(queries.length - before, how === "restart" ? 1 : 0, `${JSON.stringify(change)}: ${how}`);
    assert.ok(how === "restart" || how === "live");
  }
  await engine.close();
});

test("a thread moved to a model without its effort still opens again, with the effort left to Claude Code", async () => {
  const some = [...models, { value: "tiny", displayName: "tiny", description: "", supportedEffortLevels: ["low"] }]
    .map((model) => ({ ...model, resolvedModel: "claude-haiku-5-5" }));
  const { thread, engine, queries } = await open({ models: some, onUser: (message, query) => (starts(query, message.uuid), query.emit(result("ok"))) }, { ...OPENED, effort: "high" });
  assert.equal((await thread.run("Hi", { model: "tiny" }).result).status, "completed");
  const restarted = await thread.run("Hi", { access: "full" }).result;
  assert.deepEqual([restarted.status, restarted.error], ["completed", undefined]);
  assert.deepEqual([queries.at(-1)!.options.model, queries.at(-1)!.options.effort], ["tiny", "high"]);
  await thread.run("Hi", { model: "opus" }).result;
  await thread.run("Hi", { access: "ask", outputSchema: { type: "object" } }).result;
  assert.deepEqual([queries.length, queries.at(-1)!.options.model, queries.at(-1)!.options.effort], [3, "opus", "high"]);
  await engine.close();
  await assert.rejects(open({ models: some }, { model: "tiny", effort: "high" }), /does not offer tiny with high effort/u);
});

test("steers reach Claude in the order they were sent, though one with a file takes longer", async () => {
  const { thread, engine, query, working } = await open();
  const turn = thread.run("Start");
  await working();
  const folder = await mkdtemp(join(tmpdir(), "ae-steer-"));
  const file = join(folder, "a.png");
  await writeFile(file, Buffer.alloc(3_000_000));
  const [first, second] = await Promise.all([turn.steer({ text: "First", images: [{ type: "path", path: file }] }), turn.steer("Second")]);
  await until(() => query().inputs.length === 3);
  assert.deepEqual(query().inputs.slice(1).map(({ uuid }) => uuid), [first.id, second.id]);
  await engine.close();
  await rm(folder, { recursive: true });
});

test("opening has a deadline, and the process that missed it is ended", async () => {
  const fake = fakeClaudeSdk();
  const query = ((params: Parameters<typeof fake.sdk.query>[0]) => Object.assign(fake.sdk.query(params), { initializationResult: () => new Promise(() => undefined) })) as typeof fake.sdk.query;
  const engine = new ClaudeEngine({ sdk: { ...fake.sdk, query } });
  await assert.rejects(engine.startThread({ cwd: CWD, openTimeoutMs: 20 }), (error) => error instanceof RuntimeConnectionError && /20 ms/u.test(error.message));
  assert.equal(fake.queries[0]!.closed, true);
  await assert.rejects(engine.startThread({ cwd: CWD, openTimeoutMs: 0 }), AgentEngineError);
  await engine.close();
});
