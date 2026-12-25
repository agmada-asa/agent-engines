/** @file A turn's event queue. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnHandle } from "../src/turn.ts";
import type { AgentEvent, Turn } from "../src/types.ts";

const delta = (index: number): AgentEvent => ({ threadId: "t", turnId: "1", type: "text.delta", itemId: "i", delta: String(index) });
const handle = () => new TurnHandle("t", { steer: async () => undefined, interrupt: async () => undefined });
const finish = (turn: TurnHandle) => turn.finish({ threadId: "t", turnId: "1", status: "completed", text: "" });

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
