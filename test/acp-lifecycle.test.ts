/**
 * @file An ACP session's life against a fake agent: a Stop that always ends,
 * endings, a deadline on opening that leaves room for signing in and long
 * conversations, and what changing options would take.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AcpEngine, type AcpEngineOptions } from "../src/acp/engine.ts";
import { RuntimeConnectionError, SteerRejectedError, UnsupportedFeatureError } from "../src/errors.ts";
import type { AgentEvent, ChangePlan, Thread, ThreadOptions, TurnResult } from "../src/types.ts";
import { type AcpHandler, FakeRpcError, NO_REPLY, fakeAcpSpawner } from "./fake-acp-agent.ts";
import { until } from "./fake-app-server.ts";

const CWD = "/tmp";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A promise settled from outside. */
function later<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

function rig(handlers: Record<string, AcpHandler> = {}, options: Partial<AcpEngineOptions> = {}) {
  const { spawn, children } = fakeAcpSpawner(handlers);
  const engine = new AcpEngine({ command: "fake-agent", args: ["acp"], name: "Fake", cwd: CWD, spawnProcess: spawn, ...options });
  return { engine, children, agent: () => children[0]! };
}

/** Prompts that wait until the test answers them, by session. */
function held() {
  const answers = new Map<string, (stopReason: string) => void>();
  const prompt: AcpHandler = (params) => new Promise((resolve) => answers.set(params.sessionId, (stopReason) => resolve({ stopReason })));
  return { prompt, answers };
}

function record(thread: Thread): AgentEvent[] {
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  return events;
}

const ending = ({ status, threadState, prompt }: TurnResult) => ({ status, threadState, prompt });
const words = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

test("a Stop the agent never answers ends the turn anyway, replaces the agent and keeps the session's settings", async () => {
  const { prompt } = held();
  const { engine, children } = rig({
    "session/prompt": prompt,
    "session/resume": (params, agent) => ({ modes: agent.session(params.sessionId).modes, configOptions: agent.session(params.sessionId).configOptions }),
  });
  const thread = await engine.startThread({ cwd: CWD, interrupt: { forceAfterMs: 10 } });
  const events = record(thread);
  const turn = thread.run("Start", { model: "model-b", effort: "high", mode: "plan" });
  await until(() => children[0]!.requests("session/prompt").length === 1);
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "unknown" });
  assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
  assert.ok(events.some((event) => event.type === "notice" && event.kind === "warning"));
  assert.equal(children[0]!.exited, true);

  thread.run("Again");
  await until(() => children[1]?.requests("session/prompt").length === 1);
  const again = children[1]!;
  assert.deepEqual(again.requests("session/set_config_option").map(({ configId, value }) => [configId, value]), [["model", "model-b"], ["thought_level", "high"]]);
  assert.deepEqual(again.requests("session/set_mode").map(({ modeId }) => modeId), ["plan"]);
  await engine.close();
});

test("with another session busy on an agent that still answers, only the turn ends, and the session is free once the agent lets go", async () => {
  const { prompt, answers } = held();
  const { engine, children, agent } = rig({ "session/prompt": prompt, "session/list": () => ({ sessions: [] }) });
  const [stuck, busy] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  const events = record(stuck);
  const other = busy.run("Long job");
  const turn = stuck.run("Start");
  await until(() => answers.size === 2);
  agent().update(stuck.id, words("So far"));
  await turn.interrupt({ forceAfterMs: 5 });
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "broken", prompt: "kept" });
  assert.equal(children.length, 1);
  assert.ok(busy.activeTurn);

  const before = events.length;
  agent().update(stuck.id, words("late"));
  const ask = { sessionId: stuck.id, toolCall: { toolCallId: "c1", kind: "execute", title: "ls" }, options: [{ optionId: "yes", kind: "allow_once", name: "Yes" }] };
  assert.deepEqual(await agent().ask("session/request_permission", ask), { outcome: { outcome: "cancelled" } });
  assert.equal(events.length, before, "nothing of the stopped turn reaches the app");
  const refused = await stuck.run("Again").result;
  assert.deepEqual([refused.status, refused.threadState, refused.prompt, refused.error?.retryable], ["failed", "broken", "dropped", true]);

  answers.get(stuck.id)!("cancelled");
  await until(() => events.at(-1)?.type === "status");
  const next = stuck.run("Again");
  await until(() => agent().requests("session/prompt").length === 3);
  answers.get(stuck.id)!("end_turn");
  assert.deepEqual(ending(await next.result), { status: "completed", threadState: "reusable", prompt: "kept" });
  answers.get(busy.id)!("end_turn");
  assert.equal((await other.result).status, "completed");
  await engine.close();
});

test("a silent agent is replaced even with another session busy on it", async (context) => {
  const { prompt, answers } = held();
  const { engine, agent } = rig({ "session/prompt": prompt, "session/list": () => NO_REPLY });
  const [stuck, busy] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  const other = busy.run("Long job");
  const turn = stuck.run("Start");
  await until(() => answers.size === 2);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const stopping = turn.interrupt({ forceAfterMs: 5 });
  context.mock.timers.tick(5);
  // The limit has passed; now the wait for a sign of life.
  for (let index = 0; index < 20; index++) await Promise.resolve();
  context.mock.timers.tick(2_000);
  await stopping;
  assert.equal(agent().exited, true);
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "unknown" });
  const lost = await other.result;
  assert.deepEqual([lost.status, lost.error?.kind, lost.error?.retryable], ["failed", "connection", true]);
  context.mock.timers.reset();
  await engine.close();
});

test("a turn stopped before its prompt went out ends at once, keeps the seed for the next and isn't sent", async () => {
  const gate = later();
  const { engine, agent } = rig({ "session/set_config_option": async (_params, fake) => (await gate.promise, { configOptions: fake.session("sess-1").configOptions }) });
  const thread = await engine.startThread({ cwd: CWD, seed: { provider: "claude", threadId: "old", turns: [{ entries: [{ kind: "message", role: "user", text: "Remember blue" }] }] } as never });
  const turn = thread.run("Never mind", { model: "model-b" });
  await until(() => agent().requests("session/set_config_option").length === 1);
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "dropped" });
  gate.resolve();
  await thread.run("This instead").result;
  const [sent, ...more] = agent().requests("session/prompt");
  assert.match(JSON.stringify(sent.prompt), /Remember blue.*This instead/u);
  assert.deepEqual(more, []);
  assert.deepEqual(agent().notifications("session/cancel"), []);
  await engine.close();
});

test("a stopped turn's settings don't reach the turn after it", async () => {
  const gate = later();
  const { prompt } = held();
  const { engine, agent } = rig({
    "session/prompt": prompt,
    "session/set_config_option": async (params, fake) => {
      if (params.value === "model-b") await gate.promise;
      return { configOptions: fake.session("sess-1").configOptions };
    },
  });
  const thread = await engine.startThread({ cwd: CWD });
  const events = record(thread);
  const turn = thread.run("One", { model: "model-b", effort: "high", mode: "plan", access: "full" });
  await until(() => agent().requests("session/set_config_option").length === 1);
  await turn.interrupt();
  thread.run("Two", { access: "ask" });
  await wait(10);
  gate.resolve();
  await until(() => agent().requests("session/prompt").length === 1);
  await wait(10);
  assert.deepEqual(agent().requests("session/set_config_option").map(({ value }) => value), ["model-b"]);
  assert.deepEqual(agent().requests("session/set_mode"), []);
  void agent().ask("session/request_permission", { sessionId: "sess-1", toolCall: { toolCallId: "c", kind: "execute", title: "ls" }, options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }] });
  await until(() => events.some((event) => event.type === "request"));
  await engine.close();
});

test("the ending says what became of the prompt", async () => {
  const answered = rig();
  assert.deepEqual(ending(await (await answered.engine.startThread({ cwd: CWD })).run("Hi").result), { status: "completed", threadState: "reusable", prompt: "kept" });
  await answered.engine.close();

  const signedOut = rig({ "session/prompt": () => { throw new FakeRpcError(-32000, "Authentication required"); } });
  const refused = await (await signedOut.engine.startThread({ cwd: CWD })).run("Hi").result;
  assert.deepEqual([refused.prompt, refused.error?.kind, refused.error?.retryable], ["dropped", "auth", false]);
  await signedOut.engine.close();

  const crashed = rig({ "session/prompt": (_params, agent) => (agent.exit(), NO_REPLY) });
  const lost = await (await crashed.engine.startThread({ cwd: CWD })).run("Hi").result;
  assert.deepEqual([lost.prompt, lost.threadState, lost.error?.kind, lost.error?.retryable], ["unknown", "reusable", "connection", true]);
  await crashed.engine.close();
});

test("steering, other scopes and pendingWork are refused, not faked", async () => {
  const { prompt } = held();
  const { engine, agent } = rig({ "session/prompt": prompt });
  await assert.rejects(engine.startThread({ cwd: CWD, interrupt: { scope: "turn" } }), UnsupportedFeatureError);
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await until(() => agent().requests("session/prompt").length === 1);
  await assert.rejects(turn.interrupt({ scope: "all" }), UnsupportedFeatureError);
  assert.ok(thread.activeTurn, "a refused Stop changes nothing");
  await assert.rejects(turn.steer("Also"), SteerRejectedError);
  await assert.rejects(thread.pendingWork(), UnsupportedFeatureError);
  await engine.close();
});

test("opening has a deadline, and a session that turns up after it is closed again", async () => {
  const late = later<unknown>();
  const { engine, agent } = rig({ "session/new": () => late.promise });
  await assert.rejects(engine.startThread({ cwd: CWD, openTimeoutMs: 20 }), (error) => error instanceof RuntimeConnectionError && /20 ms/u.test(error.message));
  late.resolve({ sessionId: "sess-late" });
  await until(() => agent().requests("session/close").length === 1);
  assert.deepEqual(agent().requests("session/close"), [{ sessionId: "sess-late" }]);
  await engine.close();
});

test("the deadline doesn't count time spent signing in, or a long conversation that keeps coming", async () => {
  let signedIn = false;
  const signIn = rig({
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} }, authMethods: [{ id: "browser", name: "Browser" }], agentInfo: { name: "fake", version: "1" } }),
    authenticate: async () => (await wait(80), (signedIn = true), {}),
    "session/new": (_params, agent) => {
      if (!signedIn) throw new FakeRpcError(-32000, "Authentication required");
      return agent.openSession();
    },
  }, { authMethod: "browser" } as Partial<AcpEngineOptions>);
  assert.equal((await signIn.engine.startThread({ cwd: CWD, openTimeoutMs: 40 })).id, "sess-1");
  await signIn.engine.close();

  const long = rig({
    "session/load": async (params, agent) => {
      for (let index = 0; index < 5; index++) {
        await wait(20);
        agent.update(params.sessionId, words(`Part ${index}`));
      }
      return {};
    },
  });
  await long.engine.resumeThread("old", { cwd: CWD, openTimeoutMs: 60 });
  await long.engine.close();

  const quiet = rig({ "session/load": () => NO_REPLY });
  await assert.rejects(quiet.engine.resumeThread("old", { cwd: CWD, openTimeoutMs: 20 }), RuntimeConnectionError);
  await quiet.engine.close();
});

test("planChange says what each option takes", async () => {
  const { prompt } = held();
  const { engine, agent } = rig({ "session/prompt": prompt });
  const opened: ThreadOptions = { cwd: CWD, model: "model-a", mcpServers: { notes: { command: "notes" } } };
  const thread = await engine.startThread(opened);
  const turn = thread.run("Start");
  await until(() => agent().requests("session/prompt").length === 1);
  const cases: Array<[Partial<ThreadOptions>, ChangePlan["how"], Array<keyof ThreadOptions>]> = [
    [{}, "none", []],
    [{ title: "New", fastMode: true, env: { A: "1" }, effort: "low", mode: "default" }, "none", []],
    [{ model: "model-b", effort: "high", mode: "plan", access: "full" }, "live", ["model", "effort", "mode", "access"]],
    [{ mcpServers: {} }, "reopen", ["mcpServers"]],
    [{ cwd: "/elsewhere", mcpServers: {} }, "new-thread", ["cwd"]],
    [{ model: "model-z" }, "refused", ["model"]],
    [{ instructions: "Be brief.", outputSchema: { type: "object" }, serviceTier: "fast" }, "refused", ["instructions", "outputSchema", "serviceTier"]],
    [{ additionalDirectories: ["/data"] }, "refused", ["additionalDirectories"]],
    [{ mcpServers: { inside: { type: "sdk", name: "inside", instance: {} } as never } }, "refused", ["mcpServers"]],
  ];
  for (const [change, how, because] of cases) {
    const plan = await thread.planChange({ ...opened, ...change });
    assert.deepEqual([plan.how, plan.because], [how, because], JSON.stringify(change));
    assert.deepEqual(plan.blockedBy.map(({ id }) => id), how === "reopen" ? [await turn.id] : []);
  }
  await engine.close();
});
