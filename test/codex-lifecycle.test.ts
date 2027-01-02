/**
 * @file A Codex thread's life against a fake app-server: what became of each
 * steer, a Stop that always ends and how far it reaches, endings, work that is
 * still going, changes of options, and threads Codex unloads or won't open.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexEngine, type CodexEngineOptions } from "../src/codex/engine.ts";
import { AgentEngineError, RuntimeConnectionError, SteerRejectedError, ThreadInUseError, UnsupportedFeatureError } from "../src/errors.ts";
import type { AgentEvent, ChangePlan, Thread, ThreadOptions, TurnResult } from "../src/types.ts";
import { FakeAppServer, NO_REPLY, fakeSpawner, until } from "./fake-app-server.ts";

const CWD = "/tmp";

type Handler = (params: any, server: FakeAppServer) => unknown;

/** JSON-RPC answers the real app-server gives, by what they mean. */
const NOT_RUNNING = new Error("no active turn to interrupt");
const UNLOADED = new Error("thread not found: t1");

/**
 * An engine on a fake app-server that runs any number of threads. A turn starts and then waits: the
 * test reads and ends it. `frozen` stops every answer, as a stuck process does.
 */
function rig(extra: Record<string, Handler> = {}, options: Partial<CodexEngineOptions> = {}) {
  let threads = 0;
  let turns = 0;
  const state = { frozen: false };
  const known: Record<string, Handler> = {
    initialize: () => ({ userAgent: "codex_cli_rs/0.164.0 (Mac OS 26.0; arm64)" }),
    "account/read": () => ({ account: { type: "chatgpt", email: "someone@example.com", planType: "plus" } }),
    "thread/start": (params) => ({ thread: { id: `t${++threads}` }, model: params.model ?? "gpt-6-luna" }),
    "thread/resume": (params) => ({ thread: { id: params.threadId }, model: params.model ?? "gpt-6-luna" }),
    "turn/start": (params, server) => {
      const id = `turn-${++turns}`;
      queueMicrotask(() => server.notify("turn/started", { threadId: params.threadId, turn: { id, items: [], status: "inProgress" } }));
      return { turn: { id, items: [], status: "inProgress" } };
    },
    "turn/interrupt": (params, server) => {
      queueMicrotask(() => end(server, params.threadId, params.turnId, "interrupted"));
      return {};
    },
    "thread/loaded/list": () => ({ data: [] }),
    "thread/list": () => ({ data: [], nextCursor: null }),
    "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }),
    "thread/goal/get": () => ({ goal: null }),
    ...extra,
  };
  const handlers = new Proxy(known, {
    get: (target, method: string): Handler => (params, server) => (state.frozen && server === children[0] ? NO_REPLY : (target[method] ?? (() => ({})))(params, server)),
  });
  const { spawn, children } = fakeSpawner(handlers);
  const engine = new CodexEngine({ spawnProcess: spawn, ...options });
  return { engine, children, state, server: () => children[0]! };
}

const end = (server: FakeAppServer, threadId: string, id: string, status = "completed") =>
  server.notify("turn/completed", { threadId, turn: { id, status, items: [], error: null } });

/** The model is given a message that was sent with `clientId`. */
const reads = (server: FakeAppServer, threadId: string, turnId: string, clientId: string) =>
  server.notify("item/started", { threadId, turnId, item: { type: "userMessage", id: `item-${clientId}`, clientId, content: [] } });

const promptId = (server: FakeAppServer, index = 0): string => server.requests("turn/start")[index].clientUserMessageId;

function record(thread: Thread): AgentEvent[] {
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  return events;
}

const steps = (events: AgentEvent[]) => events.flatMap((event) => (event.type === "steer.updated" ? [[event.status, event.turnId]] : []));
const ending = ({ status, threadState, prompt }: TurnResult) => ({ status, threadState, prompt });
const terminal = (processId: string, itemId: string) => ({ processId, itemId, command: `run ${processId}`, cwd: CWD, osPid: null, cpuPercent: null, rssKb: null });

// ── Steers ──────────────────────────────────────────────────────────────────

test("a steer is accepted, then read when Codex gives it to the model", async () => {
  const { engine, server } = rig();
  const thread = await engine.startThread({ cwd: CWD });
  const events = record(thread);
  const turn = thread.run("Start");
  await turn.id;
  const steer = await turn.steer("Also this");
  assert.deepEqual(steps(events), [["accepted", "turn-1"]]);
  reads(server(), "t1", "turn-1", steer.id);
  assert.equal(await steer.outcome, "read");
  end(server(), "t1", "turn-1");
  await turn.result;
  assert.deepEqual(steps(events), [["accepted", "turn-1"], ["read", "turn-1"]]);
  await engine.close();
});

test("a steer read before Codex has answered for it is still accepted first", async () => {
  const { engine } = rig({
    "turn/steer": (params, fake) => {
      reads(fake, "t1", "turn-1", params.clientUserMessageId);
      return { turnId: "turn-1" };
    },
  });
  const thread = await engine.startThread({ cwd: CWD });
  const events = record(thread);
  const turn = thread.run("Start");
  await turn.id;
  assert.equal(await (await turn.steer("Also this")).outcome, "read");
  assert.deepEqual(steps(events), [["accepted", "turn-1"], ["read", "turn-1"]]);
  await engine.close();
});

test("a steer nobody read is dropped with its turn, whether the turn is stopped, its process dies or the thread closes", async () => {
  for (const how of ["stop", "crash", "close"] as const) {
    const { engine, server } = rig();
    const thread = await engine.startThread({ cwd: CWD });
    const turn = thread.run("Start");
    await turn.id;
    const steer = await turn.steer("Also this");
    if (how === "stop") await turn.interrupt();
    else if (how === "crash") server().exit();
    else await thread.close();
    assert.equal(await steer.outcome, "dropped", how);
    await turn.result;
    await engine.close();
  }
});

test("a steer that names one of the thread's skills is refused, and one that only looks like it goes through", async () => {
  const { engine, server } = rig({
    "skills/list": () => ({ data: [{ cwd: CWD, errors: [], skills: [{ name: "deploy", description: "Ships it", enabled: true }, { name: "off", description: "", enabled: false }] }] }),
  });
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  await assert.rejects(turn.steer("Now run $deploy."), (error) => error instanceof SteerRejectedError && /\$deploy/u.test(error.message));
  assert.equal(server().requests("turn/steer").length, 0);
  await turn.steer("It costs $5, set $PATH and $off");
  assert.equal(server().requests("turn/steer").length, 1);
  await turn.steer("No names here");
  assert.equal(server().requests("skills/list").length, 2, "a message that names nothing isn't checked");
  await engine.close();
});

test("a turn being stopped takes no more steers", async () => {
  const { engine, server } = rig({ "turn/interrupt": () => ({}) });
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  const stopping = turn.interrupt();
  await assert.rejects(turn.steer("Wait"), SteerRejectedError);
  end(server(), "t1", "turn-1", "interrupted");
  await stopping;
  await engine.close();
});

// ── Endings ─────────────────────────────────────────────────────────────────

test("the ending says whether the prompt is in the history", async () => {
  const { engine, server } = rig({ "turn/interrupt": (params, fake) => (queueMicrotask(() => end(fake, params.threadId, params.turnId, "interrupted")), {}) });
  const thread = await engine.startThread({ cwd: CWD });
  const seen = thread.run("Seen");
  await seen.id;
  reads(server(), "t1", "turn-1", promptId(server()));
  await seen.interrupt();
  assert.deepEqual(ending(await seen.result), { status: "interrupted", threadState: "reusable", prompt: "kept" });
  const unseen = thread.run("Unseen");
  await unseen.id;
  await unseen.interrupt();
  assert.deepEqual(ending(await unseen.result), { status: "interrupted", threadState: "reusable", prompt: "unknown" });
  const finished = thread.run("Finished");
  await finished.id;
  end(server(), "t1", "turn-3");
  assert.deepEqual(ending(await finished.result), { status: "completed", threadState: "reusable", prompt: "kept" });
  await engine.close();
});

test("a prompt Codex refuses is dropped, and one lost with the process is unknown unless Codex had it", async () => {
  const refused = rig({ "turn/start": () => new Error("no such model") });
  const first = await (await refused.engine.startThread({ cwd: CWD })).run("Hi").result;
  assert.deepEqual(ending(first), { status: "failed", threadState: "reusable", prompt: "dropped" });
  assert.equal(first.error?.retryable, false);
  await refused.engine.close();
  for (const seen of [false, true]) {
    const { engine, server } = rig();
    const turn = (await engine.startThread({ cwd: CWD })).run("Hi");
    await turn.id;
    if (seen) reads(server(), "t1", "turn-1", promptId(server()));
    server().exit();
    const result = await turn.result;
    assert.deepEqual(ending(result), { status: "failed", threadState: "reusable", prompt: seen ? "kept" : "unknown" });
    assert.deepEqual([result.error?.kind, result.error?.retryable], ["connection", true]);
    await engine.close();
  }
});

// ── Stop ────────────────────────────────────────────────────────────────────

test("a turn stopped before anything was sent ends at once and never runs", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { engine, children } = rig();
  const thread = await engine.startThread({ cwd: CWD, model: "gpt-6-luna", access: "ask" });
  children[0]!.exit();
  await until(() => children[0]!.exited);
  const connection = engine.connection.bind(engine);
  engine.connection = async (options) => (await gate, connection(options));
  const turn = thread.run("Never mind", { access: "full" });
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "dropped" });
  open();
  const next = thread.run("This instead");
  assert.equal(await next.id, "turn-1");
  const [sent, ...more] = children[1]!.requests("turn/start");
  assert.equal(sent.input[0].text, "This instead");
  assert.equal(sent.sandboxPolicy, undefined, "the stopped turn's access didn't stick");
  assert.deepEqual(more, []);
  await engine.close();
});

test("a Stop Codex never confirms ends the turn anyway, replaces the process and leaves the thread usable", async () => {
  const { engine, children, state } = rig();
  const thread = await engine.startThread({ cwd: CWD, interrupt: { forceAfterMs: 20 } });
  const events = record(thread);
  const turn = thread.run("Start", { model: "gpt-6-sol" });
  await turn.id;
  const steer = await turn.steer("Also this");
  state.frozen = true;
  await turn.interrupt();
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "unknown" });
  assert.equal(await steer.outcome, "dropped");
  assert.ok(events.some((event) => event.type === "notice" && event.kind === "warning" && /didn't stop in time/u.test(event.message)));
  assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
  const next = thread.run("Again");
  await next.id;
  assert.equal(children.length, 2);
  assert.equal(children[1]!.requests("thread/resume")[0].model, "gpt-6-sol", "reopened with the model the thread had moved to");
  await engine.close();
});

test("forceAfterMs: a call's own wins over the thread's, 0 forces at once and Infinity never does", async () => {
  const { engine, server, children } = rig({ "turn/interrupt": () => ({}) });
  const thread = await engine.startThread({ cwd: CWD, interrupt: { forceAfterMs: 5 } });
  const turn = thread.run("Start");
  await turn.id;
  let stopped = false;
  const waiting = turn.interrupt({ forceAfterMs: Infinity }).then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(stopped, false);
  assert.ok(thread.activeTurn);
  // An app's own "force stop" button, while the first stop still waits.
  await turn.interrupt({ forceAfterMs: 0 });
  await waiting;
  assert.equal((await turn.result).status, "interrupted");
  assert.equal(server().exited, true);
  assert.equal(children.length, 1);
  await engine.close();
  await assert.rejects(engine.startThread({ cwd: CWD, interrupt: { forceAfterMs: -1 } }), AgentEngineError);
});

test("with Infinity, an error Codex gives for the Stop is thrown, and the turn can still be steered", async () => {
  const { engine } = rig({ "turn/interrupt": () => new Error("cannot interrupt now") });
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  await assert.rejects(turn.interrupt({ forceAfterMs: Infinity }), /cannot interrupt now/u);
  assert.ok(thread.activeTurn);
  await turn.steer("Carry on");
  await engine.close();
});

test("a stuck turn in a process another thread is busy on ends only here, and the thread works again once Codex lets go", async () => {
  const { engine, server, children } = rig({ "turn/interrupt": () => ({}) });
  const stuck = await engine.startThread({ cwd: CWD });
  const busy = await engine.startThread({ cwd: CWD });
  const events = record(stuck);
  const other = busy.run("Long job");
  await other.id;
  const turn = stuck.run("Start");
  const turnId = await turn.id;
  const steer = await turn.steer("Also this");
  await turn.interrupt({ forceAfterMs: 5 });
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "broken", prompt: "unknown" });
  assert.equal(await steer.outcome, "unknown", "the turn is still running, so it may yet be read");
  assert.equal(children.length, 1);
  assert.ok(busy.activeTurn, "the other thread's turn goes on");
  assert.deepEqual((await stuck.pendingWork()).map(({ id, kind, lostOnClose }) => ({ id, kind, lostOnClose })), [{ id: turnId, kind: "turn", lostOnClose: true }]);

  // Nothing of it reaches the app any more, and nothing new can run.
  const before = events.length;
  server().notify("item/agentMessage/delta", { threadId: "t1", turnId, itemId: "m", delta: "late" });
  assert.deepEqual(await server().ask("item/commandExecution/requestApproval", { threadId: "t1", turnId, itemId: "c", command: "ls" }), { decision: "decline" });
  assert.equal(events.length, before);
  const refused = await stuck.run("Again").result;
  assert.deepEqual([refused.status, refused.threadState, refused.prompt, refused.error?.retryable], ["failed", "broken", "dropped", true]);
  await assert.rejects(stuck.rewind(turnId), /rewind after it ends/u);

  end(server(), "t1", turnId, "interrupted");
  assert.deepEqual(events.at(-1), { threadId: "t1", turnId: "", type: "status", status: { state: "idle" } });
  assert.equal(events.filter((event) => event.type === "turn.completed").length, 1, "its end isn't reported twice");
  const again = stuck.run("Again");
  await again.id;
  end(server(), "t1", await again.id);
  assert.deepEqual(ending(await again.result), { status: "completed", threadState: "reusable", prompt: "kept" });
  await engine.close();
});

test("a process that no longer answers is replaced even with another thread busy on it, whose turn then fails as a lost connection", async () => {
  const { engine, state } = rig();
  const [mine, theirs] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  const other = theirs.run("Long job");
  await other.id;
  const turn = mine.run("Start");
  await turn.id;
  state.frozen = true;
  await turn.interrupt({ forceAfterMs: 5 });
  assert.deepEqual(ending(await turn.result), { status: "interrupted", threadState: "reusable", prompt: "unknown" });
  const lost = await other.result;
  assert.deepEqual([lost.status, lost.error?.kind, lost.error?.retryable, lost.threadState], ["failed", "connection", true, "reusable"]);
  await engine.close();
});

test("a Stop Codex never answers doesn't end a process other threads use, or one the app chose to wait for", async () => {
  const { engine, server, children } = rig({ "turn/interrupt": () => NO_REPLY }, { requestTimeoutMs: 30 });
  const [stuck, busy] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  const other = busy.run("Long job");
  await other.id;
  const turn = stuck.run("Start");
  await turn.id;
  await turn.interrupt({ forceAfterMs: 5 });
  assert.equal((await turn.result).threadState, "broken");
  let over = false;
  const waiting = other.interrupt({ forceAfterMs: Infinity }).then(() => (over = true));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual([children.length, children[0]!.exited, over, busy.activeTurn === other], [1, false, false, true]);
  end(server(), "t2", await other.id, "interrupted");
  await waiting;
  assert.equal((await other.result).status, "interrupted");
  await engine.close();
});

test("another handle on the stuck thread isn't another thread that's busy", async () => {
  const { engine, children } = rig({ "turn/interrupt": () => ({}) });
  const thread = await engine.startThread({ cwd: CWD });
  const second = await engine.resumeThread(thread.id, { cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  await until(() => second.activeTurn !== undefined);
  await turn.interrupt({ forceAfterMs: 5 });
  assert.equal((await turn.result).threadState, "reusable");
  assert.equal(children[0]!.exited, true);
  assert.equal(second.activeTurn, undefined);
  await engine.close();
});

test("a turn after one that was stopped while Codex was changing the mode still gets its own", async () => {
  let answer: (() => void) | undefined;
  const { engine, server } = rig({
    "thread/settings/update": (params, fake) => {
      if (params.collaborationMode.mode === "default") return {};
      const { id } = fake.received.at(-1);
      answer = () => fake.raw(`${JSON.stringify({ id, result: {} })}\n`);
      return NO_REPLY;
    },
  });
  const thread = await engine.startThread({ cwd: CWD });
  const first = thread.run("Hi", { mode: "default" });
  end(server(), "t1", await first.id);
  await first.result;
  const turn = thread.run("Plan it", { mode: "plan" });
  await until(() => answer !== undefined);
  await turn.interrupt();
  const next = thread.run("Do it", { mode: "default" });
  await next.id;
  answer!();
  assert.deepEqual(server().requests("thread/settings/update").map(({ collaborationMode }) => collaborationMode.mode), ["default", "plan", "default"]);
  end(server(), "t1", await next.id);
  await next.result;
  await engine.close();
});

test("a model chosen by a turn stopped before Codex heard of it goes with the next turn, and a refused one doesn't", async () => {
  let refuse = false;
  let turns = 0;
  let answer: (() => void) | undefined;
  const { engine, server } = rig({
    "turn/start": () => (refuse ? new Error("no such model") : { turn: { id: `turn-${++turns}`, items: [], status: "inProgress" } }),
    "thread/settings/update": (_params, fake) => {
      const { id } = fake.received.at(-1);
      answer = () => fake.raw(`${JSON.stringify({ id, result: {} })}\n`);
      return NO_REPLY;
    },
  });
  const thread = await engine.startThread({ cwd: CWD, model: "gpt-6-luna" });
  const turn = thread.run("One", { model: "gpt-6-sol", mode: "plan" });
  await until(() => answer !== undefined);
  await turn.interrupt();
  answer!();
  const run = async (options = {}) => {
    const next = thread.run("Next", options);
    if (!refuse) end(server(), "t1", await next.id);
    return (await next.result).status;
  };
  assert.deepEqual([await run(), await run()], ["completed", "completed"]);
  refuse = true;
  assert.equal(await run({ model: "nonsense" }), "failed");
  refuse = false;
  assert.equal(await run(), "completed");
  assert.deepEqual(server().requests("turn/start").map(({ model }) => model), ["gpt-6-sol", undefined, "nonsense", undefined]);
  assert.equal((await thread.planChange({ cwd: CWD, model: "gpt-6-sol", mode: "plan" })).how, "none");
  await engine.close();
});

test("interruptTurn goes on waiting for Codex past a request's own limit, then forces", async () => {
  const { engine, server } = rig({ "turn/interrupt": () => NO_REPLY }, { requestTimeoutMs: 20 });
  const thread = await engine.resumeThread("t1", { cwd: CWD });
  const started = Date.now();
  await thread.interruptTurn("from-before", { forceAfterMs: 100, scope: "turn" });
  assert.ok(Date.now() - started >= 95);
  assert.equal(server().exited, true);
  await engine.close();
});

test("an idle thread's background command keeps the process, however long the others take to check, and a stuck thread doesn't", async () => {
  let asking = 0;
  let most = 0;
  const { engine, children } = rig({
    "turn/interrupt": () => ({}),
    "thread/backgroundTerminals/list": (params, fake) => {
      const { id } = fake.received.findLast(({ method }) => method === "thread/backgroundTerminals/list");
      most = Math.max(most, ++asking);
      setTimeout(() => {
        asking -= 1;
        fake.raw(`${JSON.stringify({ id, result: { data: params.threadId === "t80" ? [terminal("p-dev", "cmd")] : [], nextCursor: null } })}\n`);
      }, 1);
      return NO_REPLY;
    },
  });
  // More threads than the connection takes requests at once.
  const threads = [];
  for (let index = 0; index < 80; index++) threads.push(await engine.startThread({ cwd: CWD }));
  const [first, second] = threads as [Thread, Thread];
  const stop = async (thread: Thread) => {
    const turn = thread.run("Start");
    await turn.id;
    await turn.interrupt({ forceAfterMs: 5, scope: "turn" });
    return (await turn.result).threadState;
  };
  assert.equal(await stop(first), "broken", "another thread has a command running");
  assert.equal(most, 1);
  await threads[79]!.close();
  assert.equal(await stop(second), "reusable", "only a stuck thread is left, which a new process puts right");
  assert.equal(children[0]!.exited, true);
  assert.equal(first.activeTurn, undefined);
  await engine.close();
});

test("steers reach Codex in the order they were sent, though one that names a skill takes longer", async () => {
  const { engine, server } = rig({
    "skills/list": (_params, fake) => {
      const id = fake.received.at(-1).id;
      setTimeout(() => fake.raw(`${JSON.stringify({ id, result: { data: [] } })}\n`), 20);
      return NO_REPLY;
    },
  });
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  await Promise.all([turn.steer("First, about $PATH"), turn.steer("Second")]);
  assert.deepEqual(server().requests("turn/steer").map(({ input }) => input[0].text), ["First, about $PATH", "Second"]);
  await engine.close();
});

test("a turn stopped by force before Codex gave its ID is asked to stop once the ID is known", async () => {
  let answer!: () => void;
  const { engine, server } = rig({
    "turn/start": (params, fake) => {
      if (params.threadId === "t2") return { turn: { id: "other", items: [], status: "inProgress" } };
      answer = () => fake.notify("turn/started", { threadId: "t1", turn: { id: "late-1", items: [], status: "inProgress" } });
      return NO_REPLY;
    },
    "turn/interrupt": () => ({}),
  });
  const [thread, busy] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  await busy.run("Long job").id;
  const turn = thread.run("Start");
  await until(() => server().requests("turn/start").length === 2);
  await turn.interrupt({ forceAfterMs: 5 });
  assert.equal((await turn.result).threadState, "broken");
  assert.equal(server().requests("turn/interrupt").length, 0);
  answer();
  assert.deepEqual(server().requests("turn/interrupt"), [{ threadId: "t1", turnId: "late-1" }]);
  assert.equal(thread.activeTurn, undefined);
  await engine.close();
});

/** One running and one finished subagent, and five terminals: two of the main thread's, one of an earlier turn, and the subagents'. */
function busyThread() {
  const stopped: string[] = [];
  const subagent = (id: string, type: string) => ({ id, name: null, preview: `Brief for ${id}`, status: { type } });
  const fake = rig({
    "thread/list": (params) => ({ data: params.ancestorThreadId === "t1" && !params.archived ? [subagent("child-1", "active"), subagent("child-2", "idle"), subagent("child-3", "notLoaded")] : [], nextCursor: null }),
    "thread/backgroundTerminals/list": (params) => ({
      data: ({ t1: [terminal("p-now", "cmd-now"), terminal("p-old", "cmd-old")], "child-1": [terminal("p-child", "c")], "child-2": [terminal("p-idle", "c")] } as Record<string, unknown[]>)[params.threadId] ?? [],
      nextCursor: null,
    }),
    "thread/turns/list": (params) => ({ data: [{ id: `turn-of-${params.threadId}`, status: "inProgress", items: [] }], nextCursor: null }),
    "thread/backgroundTerminals/terminate": (params) => (stopped.push(`${params.threadId}/${params.processId}`), { terminated: true }),
    "turn/interrupt": (params, server) => {
      stopped.push(`${params.threadId}/${params.turnId}`);
      queueMicrotask(() => end(server, params.threadId, params.turnId, "interrupted"));
      return {};
    },
    "thread/goal/get": () => ({ goal: { threadId: "t1", objective: "Ship it", status: "active", tokensUsed: 0, timeUsedSeconds: 0 } }),
  });
  /** A turn that started the `cmd-now` command. */
  const start = async (thread: Thread) => {
    const turn = thread.run("Start");
    const turnId = await turn.id;
    fake.server().notify("item/started", { threadId: "t1", turnId, item: { type: "commandExecution", id: "cmd-now", command: "npm run dev", cwd: CWD, status: "inProgress" } });
    return turn;
  };
  return { ...fake, stopped, start };
}

test("Stop reaches what its scope says: the turn, its work, or everything", async () => {
  const reach = {
    turn: ["t1/turn-1"],
    work: ["child-1/p-child", "child-1/turn-of-child-1", "t1/p-now", "t1/turn-1"],
    all: ["child-1/p-child", "child-1/turn-of-child-1", "child-2/p-idle", "t1/p-now", "t1/p-old", "t1/turn-1"],
  };
  for (const [scope, expected] of Object.entries(reach) as Array<[keyof typeof reach, string[]]>) {
    for (const from of ["call", "thread"] as const) {
      const { engine, stopped, start } = busyThread();
      const thread = await engine.startThread({ cwd: CWD, interrupt: from === "thread" ? { scope } : { scope: "turn" } });
      const turn = await start(thread);
      await turn.interrupt(from === "call" ? { scope } : undefined);
      assert.deepEqual(stopped.sort(), expected, `${scope}, from the ${from}`);
      assert.equal((await turn.result).status, "interrupted");
      await engine.close();
    }
  }
  const { engine, stopped, start } = busyThread();
  await (await start(await engine.startThread({ cwd: CWD }))).interrupt();
  assert.deepEqual(stopped.sort(), reach.work, "work is the default");
  await engine.close();
});

test("a subagent stopped with its parent is reported as stopped", async () => {
  const { engine, server } = rig();
  const thread = await engine.startThread({ cwd: CWD });
  const events = record(thread);
  const turn = thread.run("Start");
  const turnId = await turn.id;
  server().notify("item/started", { threadId: "t1", turnId, item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "kid", agentPath: "/root/kid" } });
  server().notify("turn/started", { threadId: "kid", turn: { id: "kid-turn", items: [], status: "inProgress" } });
  await turn.interrupt();
  await until(() => events.some((event) => event.type === "subagent.ended"));
  // Codex hadn't listed it, so the turn it was seen to start is the one that's stopped.
  assert.deepEqual(server().requests("turn/interrupt").map((params) => params.turnId).sort(), ["kid-turn", turnId].sort());
  assert.deepEqual(events.filter((event) => event.type === "subagent.ended").map((event) => event.type === "subagent.ended" && event.status), ["stopped"]);
  await engine.close();
});

test("a turn whose end was missed is ended by Stop as the thread's record has it, once", async () => {
  const { engine, server } = rig({
    "turn/interrupt": () => NOT_RUNNING,
    "thread/turns/list": () => ({ data: [{ id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "m", text: "All done" }], error: null }], nextCursor: null }),
  });
  const thread = await engine.startThread({ cwd: CWD });
  const events = record(thread);
  const turn = thread.run("Start");
  await turn.id;
  await turn.interrupt();
  const result = await turn.result;
  assert.deepEqual([result.status, result.text], ["completed", "All done"]);
  end(server(), "t1", "turn-1");
  assert.equal(events.filter((event) => event.type === "turn.completed").length, 1);
  await engine.close();
});

/** Codex as it is just after taking a turn: not running it yet, and listing it as interrupted. `begin` starts it. */
function justTaken() {
  const running = new Set<string>();
  const fake = rig({
    "turn/start": (params) => ({ turn: { id: `turn-of-${params.threadId}`, items: [], status: "inProgress" } }),
    "turn/interrupt": (params, server) => {
      if (!running.has(params.turnId)) return NOT_RUNNING;
      queueMicrotask(() => end(server, params.threadId, params.turnId, "interrupted"));
      return {};
    },
    "thread/turns/list": (params) => ({ data: [{ id: `turn-of-${params.threadId}`, status: "interrupted", items: [], error: null, completedAt: null }], nextCursor: null }),
  });
  const begin = (threadId: string) => {
    running.add(`turn-of-${threadId}`);
    fake.server().notify("turn/started", { threadId, turn: { id: `turn-of-${threadId}`, items: [], status: "inProgress" } });
  };
  return { ...fake, begin };
}

test("a turn Codex has taken but not started is asked to stop again once it runs, whatever the thread's record says", async () => {
  const { engine, server, begin } = justTaken();
  const turn = (await engine.startThread({ cwd: CWD })).run("Start");
  await turn.id;
  let over = false;
  const stopping = turn.interrupt().then(() => (over = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(over, false, "it's about to run, so it isn't over");
  begin("t1");
  await stopping;
  assert.equal((await turn.result).status, "interrupted");
  assert.equal(server().requests("turn/interrupt").length, 2);
  assert.equal(server().requests("thread/turns/list").length, 0);
  await engine.close();
});

test("a thread closed, or stopped by force, just as Codex takes its turn doesn't leave the turn running", async () => {
  const { engine, server, begin } = justTaken();
  const [closed, forced, busy] = [await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD }), await engine.startThread({ cwd: CWD })];
  for (const thread of [closed, forced, busy]) await thread.run("Start").id;
  const stopped = (threadId: string) => server().requests("turn/interrupt").filter((params) => params.threadId === threadId).length;
  const closing = closed.close();
  await until(() => stopped("t1") === 1);
  begin("t1");
  await closing;
  assert.equal(stopped("t1"), 2);
  await forced.activeTurn!.interrupt({ forceAfterMs: 0 });
  const before = stopped("t2");
  begin("t2");
  assert.equal(stopped("t2"), before + 1);
  await engine.close();
});

test("a turn left open after Codex calls the thread idle ends by itself, and one that's working again doesn't", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { engine, server } = rig({ "thread/turns/list": () => ({ data: [{ id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "m", text: "Done" }], error: null }], nextCursor: null }) });
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  const status = (type: string) => server().notify("thread/status/changed", { threadId: "t1", status: { type, activeFlags: [] } });
  status("idle");
  status("active");
  context.mock.timers.tick(5_000);
  assert.equal(server().requests("thread/turns/list").length, 0);
  status("idle");
  context.mock.timers.tick(5_000);
  const result = await turn.result;
  assert.deepEqual([result.status, result.text], ["completed", "Done"]);

  // One that ended in the meantime isn't asked about.
  const next = thread.run("Again");
  const id = await next.id;
  status("idle");
  end(server(), "t1", id);
  await next.result;
  context.mock.timers.tick(5_000);
  assert.equal(server().requests("thread/turns/list").length, 1);
  await engine.close();
});

test("interruptTurn: a turn from before is stopped with its scope, and one that's over is no error", async () => {
  const fake = busyThread();
  const thread = await fake.engine.resumeThread("t1", { cwd: CWD });
  await thread.interruptTurn("from-before", { scope: "turn" });
  assert.deepEqual(fake.stopped, ["t1/from-before"]);
  await fake.engine.close();

  const over = rig({ "turn/interrupt": () => NOT_RUNNING });
  await (await over.engine.resumeThread("t1", { cwd: CWD })).interruptTurn("long-gone");
  await over.engine.close();

  const frozen = rig();
  const held = await frozen.engine.resumeThread("t1", { cwd: CWD });
  frozen.state.frozen = true;
  await held.interruptTurn("from-before", { forceAfterMs: 5 });
  assert.equal(frozen.server().exited, true, "an app-server that doesn't answer is replaced");
  await frozen.engine.close();
});

test("closing a thread stops the turn it reports as interrupted", async () => {
  const { engine, server } = rig();
  const thread = await engine.startThread({ cwd: CWD });
  const turn = thread.run("Start");
  await turn.id;
  await thread.close();
  assert.equal((await turn.result).status, "interrupted");
  assert.deepEqual(server().requests("turn/interrupt"), [{ threadId: "t1", turnId: "turn-1" }]);
  await engine.close();
});

// ── What is still going ─────────────────────────────────────────────────────

test("tasks() and pendingWork() have the thread's and its subagents' commands, running subagents and an active goal", async () => {
  const { engine, start } = busyThread();
  const thread = await engine.startThread({ cwd: CWD });
  assert.deepEqual(await thread.tasks(), [
    { id: "p-now", kind: "shell", description: "run p-now", status: "running" },
    { id: "p-old", kind: "shell", description: "run p-old", status: "running" },
    { id: "p-child", kind: "shell", description: "run p-child", status: "running" },
    { id: "p-idle", kind: "shell", description: "run p-idle", status: "running" },
    { id: "child-1", kind: "subagent", description: "Brief for child-1", status: "running" },
  ]);
  await start(thread);
  assert.deepEqual((await thread.pendingWork()).map(({ id, kind, lostOnClose }) => [id, kind, lostOnClose]), [
    ["turn-1", "turn", true], ["p-now", "shell", true], ["p-old", "shell", true], ["p-child", "shell", false], ["p-idle", "shell", false],
    ["child-1", "subagent", false], ["goal", "goal", false],
  ]);
  await engine.close();
});

test("stopTask ends a subagent with its commands, or one command on the thread it belongs to", async () => {
  const { engine, stopped } = busyThread();
  const thread = await engine.startThread({ cwd: CWD });
  await thread.stopTask("child-1");
  assert.deepEqual(stopped.splice(0).sort(), ["child-1/p-child", "child-1/turn-of-child-1"]);
  await thread.stopTask("p-idle");
  await thread.stopTask("p-old");
  assert.deepEqual(stopped, ["child-2/p-idle", "t1/p-old"]);
  await engine.close();
});

test("pendingWork() is empty for an idle thread, works with goals turned off, and doesn't start Codex to look", async () => {
  const { engine, children } = rig({ "thread/goal/get": () => new Error("goals are disabled") });
  const thread = await engine.startThread({ cwd: CWD });
  assert.deepEqual(await thread.pendingWork(), []);
  children[0]!.exit();
  await until(() => children[0]!.exited);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(await thread.pendingWork(), []);
  assert.equal(children.length, 1);
  await engine.close();
});

// ── Changing options ────────────────────────────────────────────────────────

const OPENED: ThreadOptions = {
  cwd: CWD, model: "gpt-6-luna", effort: "low", access: "ask", instructions: "Be brief.", title: "First",
  mcpServers: { notes: { command: "notes", args: ["--stdio"] } }, codex: { config: { web_search: true } },
};

test("planChange says what each option takes, and the costliest decides", async () => {
  const { engine } = busyThread();
  const thread = await engine.startThread(OPENED);
  const cases: Array<[Partial<ThreadOptions>, ChangePlan["how"], Array<keyof ThreadOptions>]> = [
    [{}, "none", []],
    [{ title: "Other", interrupt: { scope: "all" }, openTimeoutMs: 5, seed: { provider: "claude", threadId: "x", turns: [] } }, "none", []],
    [{ model: undefined, effort: undefined, access: undefined, mode: "default" }, "none", []],
    [{ claude: { tools: [] }, promptSuggestions: true, fallbackModels: ["x"], env: { A: "1" } }, "none", []],
    [{ mcpServers: { notes: { args: ["--stdio"], command: "notes" } } }, "none", []],
    [{ model: "gpt-6-sol" }, "live", ["model"]],
    [{ effort: "high", mode: "plan", access: "full" }, "live", ["effort", "access", "mode"]],
    [{ fastMode: true }, "live", ["fastMode"]],
    [{ serviceTier: "priority", fastMode: false }, "live", ["serviceTier"]],
    [{ outputSchema: { type: "object" } }, "live", ["outputSchema"]],
    [{ model: "gpt-6-sol", mcpServers: {} }, "reopen", ["mcpServers"]],
    [{ additionalDirectories: ["/data"] }, "reopen", ["additionalDirectories"]],
    [{ codex: { config: { web_search: false } } }, "reopen", ["codex"]],
    [{ codex: { config: { web_search: true }, dynamicTools: [{ name: "x", description: "", inputSchema: {} }] } }, "new-thread", ["codex"]],
    [{ instructions: "Be long.", mcpServers: {} }, "new-thread", ["instructions"]],
    [{ cwd: "/elsewhere" }, "new-thread", ["cwd"]],
    [{ limits: { maxTurns: 3 } }, "refused", ["limits"]],
    [{ mcpServers: { inside: { type: "sdk", name: "inside", instance: {} } as never } }, "refused", ["mcpServers"]],
  ];
  for (const [change, how, because] of cases) {
    const plan = await thread.planChange({ ...OPENED, ...change });
    assert.deepEqual([plan.how, plan.because], [how, because], JSON.stringify(change));
    // Only reopening ends work, and only the thread's own commands: its subagents carry on with theirs, and the goal stays.
    assert.deepEqual(plan.blockedBy.map(({ id }) => id), how === "reopen" ? ["p-now", "p-old"] : []);
  }
  await engine.close();
});

test("planChange follows what turns have changed, and live changes don't restart or reopen anything", async () => {
  const { engine, server, children } = rig();
  const thread = await engine.startThread(OPENED);
  const next = { ...OPENED, model: "gpt-6-sol", effort: "high", access: "full", mode: "plan", fastMode: true } as const;
  assert.equal((await thread.planChange(next)).how, "live");
  const turn = thread.run("Hi", { model: next.model, effort: next.effort, access: next.access, mode: next.mode, fastMode: next.fastMode });
  end(server(), "t1", await turn.id);
  await turn.result;
  assert.equal((await thread.planChange(next)).how, "none");
  assert.deepEqual((await thread.planChange(OPENED)).because, ["model", "effort", "access"]);
  assert.equal(children.length, 1);
  assert.equal(server().requests("thread/resume").length, 0);
  await engine.close();
});

// ── Opening, and threads Codex holds or lets go of ──────────────────────────

test("a thread open in another program is ThreadInUseError, from resuming, forking and a run that had to reopen it", async () => {
  const held = () => new Error("thread t1 already has an active writer");
  const { engine, children } = rig({ "thread/fork": held, "thread/resume": held });
  await assert.rejects(engine.resumeThread("t1", { cwd: CWD }), (error) => error instanceof ThreadInUseError && error.threadId === "t1");
  await assert.rejects(engine.forkThread("t9", { cwd: CWD }), (error) => error instanceof ThreadInUseError && error.threadId === "t9");
  const thread = await engine.startThread({ cwd: CWD });
  children[0]!.exit();
  await until(() => children[0]!.exited);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const result = await thread.run("Hi").result;
  assert.deepEqual([result.error?.kind, result.error?.retryable, result.prompt], ["thread-in-use", false, "dropped"]);
  await engine.close();
});

test("a thread Codex unloaded is loaded again by the next run, whether or not Codex said so", async () => {
  for (const told of [true, false]) {
    let loaded = true;
    const { engine, server } = rig({
      "thread/resume": (params) => ((loaded = true), { thread: { id: params.threadId }, model: "gpt-6-luna" }),
      "turn/start": () => (loaded ? { turn: { id: "turn-1", items: [], status: "inProgress" } } : UNLOADED),
    });
    const thread = await engine.startThread({ cwd: CWD });
    loaded = false;
    if (told) server().notify("thread/closed", { threadId: "t1" });
    const turn = thread.run("Hi");
    assert.equal(await turn.id, "turn-1", `told: ${told}`);
    assert.equal(server().requests("thread/resume").length, 1);
    assert.equal(server().requests("turn/start").length, told ? 1 : 2);
    await engine.close();
  }
});

test("opening has a deadline, and a thread that turns up after it isn't left loaded", async () => {
  let answer!: (value: unknown) => void;
  const { engine, server } = rig({
    "thread/start": (_params, fake) => {
      const id = fake.received.at(-1).id;
      answer = (result) => fake.raw(`${JSON.stringify({ id, result })}\n`);
      return NO_REPLY;
    },
  });
  await assert.rejects(engine.startThread({ cwd: CWD, openTimeoutMs: 20 }), (error) => error instanceof RuntimeConnectionError && /20 ms/u.test(error.message));
  answer({ thread: { id: "t-late" }, model: "gpt-6-luna" });
  await until(() => server().requests("thread/unsubscribe").length === 1);
  assert.deepEqual(server().requests("thread/unsubscribe"), [{ threadId: "t-late" }]);
  await assert.rejects(engine.startThread({ cwd: CWD, openTimeoutMs: 0 }), AgentEngineError);
  await engine.close();
});

test("an engine closed while it waits for an old process to go doesn't start another", async () => {
  const { engine, children } = rig();
  const thread = await engine.startThread({ cwd: CWD });
  // A stuck process: told to end, and still there.
  children[0]!.kill = () => true;
  await (await engine.connection()).close();
  const turn = thread.run("Hi");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 1, "the thread is still held by the first");
  let closed = false;
  const closing = engine.close().then(() => (closed = true));
  assert.equal((await turn.result).status, "interrupted");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 1);
  assert.equal(closed, false, "once the engine has closed, another can open its threads");
  children[0]!.exit();
  await closing;
});

test("a scope Codex can't do is refused when the thread opens", async () => {
  const { engine } = rig();
  await assert.rejects(engine.startThread({ cwd: CWD, interrupt: { scope: "everything" as never } }), UnsupportedFeatureError);
  await engine.close();
});
