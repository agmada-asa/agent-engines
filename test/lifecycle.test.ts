/** @file The parts of a thread's life every engine shares: steers, Stop's settings, opening deadlines and option changes. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentEngineError, RuntimeConnectionError, UnsupportedFeatureError } from "../src/errors.ts";
import { OpenDeadline, SteerLedger, changedOptions, costliest, endWithin, keepsProcess, optionKeys, stopSettings, valueKey } from "../src/lifecycle.ts";
import { TurnHandle } from "../src/turn.ts";
import type { ThreadOptions } from "../src/types.ts";

function ledger() {
  const seen: string[] = [];
  const steers = new SteerLedger((id, status, turnId) => seen.push(`${id} ${status} ${turnId}`));
  return { steers, seen };
}

const turn = () => new TurnHandle("thread", { steer: async () => assert.fail(), interrupt: async () => undefined });
const done = (handle: TurnHandle) => handle.finish({ threadId: "thread", turnId: "t", status: "completed", text: "", threadState: "reusable", prompt: "kept" });

test("a steer goes from accepted to one fate, and only once", async () => {
  const { steers, seen } = ledger();
  const steer = steers.begin("a", "t1");
  steers.accept("a");
  steers.accept("a");
  steers.read("a");
  steers.drop("a");
  steers.endOfTurn("t1");
  assert.equal(await steer.outcome, "read");
  assert.deepEqual(seen, ["a accepted t1", "a read t1"]);
});

test("a receipt that beats the answer accepts the steer first, and a turn that ends first waits for the answer", async () => {
  const { steers, seen } = ledger();
  steers.begin("early", "t1");
  steers.read("early");
  const late = steers.begin("late", "t1");
  steers.endOfTurn("t1", "dropped");
  assert.deepEqual(seen, ["early accepted t1", "early read t1"]);
  steers.accept("late");
  assert.equal(await late.outcome, "dropped");
  assert.deepEqual(seen.slice(2), ["late accepted t1", "late dropped t1"]);
});

test("a refused steer leaves no trace", () => {
  const { steers, seen } = ledger();
  steers.begin("a", "t1");
  steers.refuse("a");
  steers.endOfTurn("t1");
  steers.read("a");
  assert.deepEqual(seen, []);
  assert.equal(steers.has("a"), false);
});

test("a held steer settles as held, is pending work, and can still be read later in another turn or lost with the process", async () => {
  const { steers, seen } = ledger();
  const [a, b] = [steers.begin("a", "t1"), steers.begin("b", "t1")];
  for (const id of ["a", "b"]) steers.accept(id);
  steers.endOfTurn("t1", "held");
  assert.deepEqual(await Promise.all([a.outcome, b.outcome]), ["held", "held"]);
  assert.deepEqual(steers.held().map(({ id, kind }) => [id, kind]), [["a", "steer"], ["b", "steer"]]);
  assert.deepEqual(steers.waiting("t1"), []);
  steers.read("a", "t2");
  steers.processEnded("dropped");
  assert.deepEqual(seen.slice(4), ["a read t2", "b dropped t1"]);
  assert.deepEqual(steers.held(), []);
});

test("Stop's settings: the call's, then the thread's, then 10 seconds and work, and nonsense is refused", () => {
  const runtime = { name: "Test", scopes: ["turn", "work"] as const };
  assert.deepEqual(stopSettings(undefined, undefined, runtime), { forceAfterMs: 10_000, scope: "work" });
  assert.deepEqual(stopSettings({ forceAfterMs: 5, scope: "turn" }, undefined, runtime), { forceAfterMs: 5, scope: "turn" });
  assert.deepEqual(stopSettings({ forceAfterMs: 5, scope: "turn" }, { forceAfterMs: 0 }, runtime), { forceAfterMs: 0, scope: "turn" });
  assert.equal(stopSettings(undefined, { forceAfterMs: Infinity }, runtime).forceAfterMs, Infinity);
  // A timer this long would otherwise fire at once.
  assert.equal(stopSettings(undefined, { forceAfterMs: 1e12 }, runtime).forceAfterMs, 2 ** 31 - 1);
  for (const forceAfterMs of [-1, Number.NaN, "5" as never]) assert.throws(() => stopSettings(undefined, { forceAfterMs }, runtime), AgentEngineError);
  assert.throws(() => stopSettings({ scope: "all" }, undefined, runtime), UnsupportedFeatureError);
});

test("endWithin forces a turn that doesn't end, even when asking it to stop never answers or fails", async () => {
  for (const ask of [() => new Promise(() => undefined), async () => undefined, () => Promise.reject(new Error("refused"))]) {
    const handle = turn();
    let forced = 0;
    await endWithin(handle, ask(), 5, async () => (forced++, done(handle)));
    assert.equal(forced, 1);
  }
  const ended = turn();
  const stopping = endWithin(ended, Promise.resolve(), 1_000, () => assert.fail("it ended by itself"));
  done(ended);
  await stopping;
});

test("endWithin with no limit waits for the end, and throws what the runtime said when nothing else would end it", async () => {
  await assert.rejects(endWithin(turn(), Promise.reject(new Error("refused")), Infinity, () => assert.fail()), /refused/u);
  const handle = turn();
  const stopping = endWithin(handle, Promise.resolve(), Infinity, () => assert.fail());
  setTimeout(() => done(handle), 5);
  await stopping;
  assert.equal(handle.done, true);
});

test("a process is kept only when it answers and another thread is busy on it", async (context) => {
  const yes = Promise.resolve(true);
  const no = Promise.resolve(false);
  assert.deepEqual(await Promise.all([keepsProcess(yes, yes), keepsProcess(no, yes), keepsProcess(yes, no)]), [true, false, false]);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const never = new Promise<boolean>(() => undefined);
  assert.deepEqual(await Promise.all([keepsProcess(no, never), keepsProcess(never, no)]), [false, false], "one no is enough");
  const silent = [keepsProcess(yes, never), keepsProcess(never, never)];
  const slow = keepsProcess(never, yes);
  await yes;
  context.mock.timers.tick(2_000);
  assert.deepEqual(await Promise.all(silent), [false, false]);
  assert.equal(await slow, true, "it answers, and may be busy");
});

test("an opening deadline passes once, can pause for a person, and starts again when asked", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const deadline = new OpenDeadline(100, "Test");
  let failure: Error | undefined;
  const opening = deadline.race(new Promise(() => undefined)).catch((error: Error) => void (failure = error));
  const settled = async () => {
    for (let index = 0; index < 5; index++) await Promise.resolve();
    return failure !== undefined;
  };
  context.mock.timers.tick(60);
  deadline.pause();
  context.mock.timers.tick(10_000);
  assert.equal(await settled(), false, "paused");
  deadline.resume();
  context.mock.timers.tick(30);
  assert.equal(await settled(), false, "40 ms were left");
  deadline.restart();
  context.mock.timers.tick(90);
  assert.equal(await settled(), false, "restarted");
  context.mock.timers.tick(10);
  await opening;
  assert.ok(failure instanceof RuntimeConnectionError);
  assert.match(failure.message, /Test did not open the thread in 100 ms/u);
  await assert.rejects(deadline.within(new Promise(() => undefined)), RuntimeConnectionError, "every later step is given up on too");
});

test("an opening deadline leaves work that finishes alone, and refuses a limit that isn't one", async () => {
  assert.equal(await new OpenDeadline(undefined, "Test").race(Promise.resolve("open")), "open");
  assert.equal(await new OpenDeadline(Infinity, "Test").race(Promise.resolve("open")), "open");
  for (const limit of [0, -1, Number.NaN]) assert.throws(() => new OpenDeadline(limit, "Test"), AgentEngineError);
});

test("options are compared by what they say, and functions and in-process servers by identity", () => {
  const server = new (class Server {})();
  assert.equal(valueKey({ a: 1, b: [{ c: 2, d: 3 }] }), valueKey({ b: [{ d: 3, c: 2 }], a: 1 }));
  assert.notEqual(valueKey([1, 2]), valueKey([2, 1]));
  assert.equal(valueKey({ server }), valueKey({ server }));
  assert.notEqual(valueKey({ server }), valueKey({ server: new (class Server {})() }));
  const options: ThreadOptions = { cwd: "/tmp", mcpServers: {}, strictModel: true, env: { A: "1" } };
  const opened = optionKeys(options);
  const none = new Set<string>();
  assert.deepEqual(changedOptions(opened, { cwd: "/tmp", env: { A: "1" }, title: "New", promptSuggestions: false }, none), [], "a default, spelled out or not, is no change");
  assert.deepEqual(changedOptions(opened, { cwd: "/tmp", env: { A: "2" }, strictModel: false }, none), ["strictModel", "env"]);
  assert.deepEqual(changedOptions(opened, { cwd: "/tmp" }, new Set(["env"])), []);
  options.env!.A = "changed afterwards";
  assert.deepEqual(changedOptions(opened, { cwd: "/tmp", env: { A: "1" } }, none), []);
});

test("the costliest change decides, and only the options that need it are named", () => {
  assert.deepEqual(costliest([]), { how: "none", because: [] });
  assert.deepEqual(costliest([["model", "live"], ["env", "reopen"], ["agents", "reopen"]]), { how: "reopen", because: ["env", "agents"] });
  assert.deepEqual(costliest([["cwd", "new-thread"], ["limits", "refused"]]), { how: "refused", because: ["limits"] });
});
