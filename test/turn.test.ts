/** @file A turn's event queue, and what an idle thread keeps of its last turn. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AcpEngine } from "../src/acp/engine.ts";
import { ClaudeEngine } from "../src/claude/engine.ts";
import { CodexEngine } from "../src/codex/engine.ts";
import { TurnHandle } from "../src/turn.ts";
import type { AgentEvent, Engine, Turn } from "../src/types.ts";
import { fakeAcpSpawner } from "./fake-acp-agent.ts";
import { fakeSpawner } from "./fake-app-server.ts";
import { fakeClaudeSdk, replyMessages } from "./fake-claude-sdk.ts";

const delta = (index: number): AgentEvent => ({ threadId: "t", turnId: "1", type: "text.delta", itemId: "i", delta: String(index) });
const handle = () => new TurnHandle("t", { steer: async () => ({ id: "s", outcome: Promise.resolve("read") }), interrupt: async () => undefined });
const finish = (turn: TurnHandle) => turn.finish({ threadId: "t", turnId: "1", status: "completed", text: "", threadState: "reusable", prompt: "kept" });

/** The deltas a turn hands out, as the numbers they were pushed with. */
async function read(turn: Turn, each: (index: number) => void = () => undefined): Promise<number[]> {
  const seen: number[] = [];
  for await (const event of turn) {
    if (event.type !== "text.delta") continue;
    seen.push(Number(event.delta));
    each(seen.length);
  }
  return seen;
}

test("events pushed while a backlog is being read come after it, in order", async () => {
  const turn = handle();
  for (let index = 0; index < 5; index += 1) turn.push(delta(index));
  let next = 5;
  const seen = await read(turn, (count) => {
    // Two arrive for each of the first events read, so a batch is always waiting behind the one being read.
    if (count <= 5) turn.push(delta(next++)), turn.push(delta(next++));
    if (count === 15) finish(turn);
  });
  assert.deepEqual(seen, Array.from({ length: 15 }, (_, index) => index));
});

test("a reader that starts after a long turn has ended gets every event without stalling the app", async () => {
  const turn = handle();
  const count = 150_000;
  for (let index = 0; index < count; index += 1) turn.push(delta(index));
  finish(turn);
  const started = performance.now();
  const seen = await read(turn);
  const elapsed = performance.now() - started;
  assert.equal(seen.length, count);
  assert.ok(seen.every((value, index) => value === index), "in order");
  // About 30 ms. Moving the whole backlog up for each event took over 9 seconds.
  assert.ok(elapsed < 3_000, `took ${Math.round(elapsed)} ms`);
});

const engines: Record<string, () => Engine> = {
  codex: () => new CodexEngine({
    spawnProcess: fakeSpawner({
      "thread/start": () => ({ thread: { id: "t" }, model: "gpt-6-luna" }),
      "turn/start": (_params, server) => {
        queueMicrotask(() => {
          server.notify("turn/started", { threadId: "t", turn: { id: "1" } });
          server.notify("item/agentMessage/delta", { threadId: "t", turnId: "1", itemId: "m", delta: "7" });
          server.notify("turn/completed", { threadId: "t", turn: { id: "1", status: "completed", items: [] } });
        });
        return { turn: { id: "1" } };
      },
    }).spawn,
  }),
  claude: () => new ClaudeEngine({ sdk: fakeClaudeSdk({ onUser: (_message, query) => replyMessages("7").forEach((message) => query.emit(message)) }).sdk }),
  acp: () => new AcpEngine({
    command: "fake-agent",
    cwd: "/tmp",
    spawnProcess: fakeAcpSpawner({
      "session/prompt": (params, agent) => {
        agent.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "7" } });
        return { stopReason: "end_turn" };
      },
    }).spawn,
  }),
};

for (const [name, open] of Object.entries(engines)) {
  test(`${name}: an idle thread lets go of its last turn, and the app can still read it`, async () => {
    const engine = open();
    const thread = await engine.startThread({ cwd: "/tmp", serviceTier: name === "codex" ? "priority" : undefined });
    const turn = thread.run("Hi");
    assert.equal((await turn.result).status, "completed");
    await Promise.resolve();
    // Nobody read this turn's events, so whatever still points at the turn keeps them all in memory.
    const kept = Object.entries(thread).filter(([, value]) => value === turn).map(([field]) => field);
    assert.deepEqual(kept, []);
    assert.equal(thread.activeTurn, undefined);
    assert.equal((await thread.lastTurn().catch(() => undefined))?.status === "running", false);
    assert.deepEqual(await read(turn), [7]);
    assert.equal((await thread.run("Again").result).status, "completed");
    await engine.close();
  });
}
