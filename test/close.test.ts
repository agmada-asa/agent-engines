/** @file Closing an engine whose runtime has stopped answering. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AcpEngine } from "../src/acp/engine.ts";
import { CodexEngine } from "../src/codex/engine.ts";
import { NO_REPLY as ACP_NO_REPLY, fakeAcpSpawner } from "./fake-acp-agent.ts";
import { NO_REPLY, fakeSpawner } from "./fake-app-server.ts";

let threads = 0;
const acp = fakeAcpSpawner({ "session/close": () => ACP_NO_REPLY });
const codex = fakeSpawner({
  "thread/start": () => ({ thread: { id: `t${++threads}` }, model: "gpt-6-luna" }),
  "thread/unsubscribe": () => NO_REPLY,
});
const engines = {
  acp: {
    engine: new AcpEngine({ command: "fake-agent", cwd: "/tmp", spawnProcess: acp.spawn }),
    told: () => acp.children[0]!.requests("session/close").length,
    stopped: () => acp.children[0]!.exited,
  },
  codex: {
    engine: new CodexEngine({ spawnProcess: codex.spawn }),
    told: () => codex.children[0]!.requests("thread/unsubscribe").length,
    stopped: () => codex.children[0]!.exited,
  },
};

test("close() stops a runtime that never finishes starting", async () => {
  const agent = fakeAcpSpawner({ initialize: () => ACP_NO_REPLY });
  const server = fakeSpawner({ initialize: () => NO_REPLY });
  for (const [engine, children] of [
    [new AcpEngine({ command: "fake-agent", cwd: "/tmp", spawnProcess: agent.spawn }), agent.children],
    [new CodexEngine({ spawnProcess: server.spawn }), server.children],
  ] as const) {
    const starting = assert.rejects(engine.startThread({ cwd: "/tmp" }), /closed/u);
    await new Promise((resolve) => setImmediate(resolve));
    await engine.close();
    await starting;
    assert.equal(children[0]!.exited, true);
  }
});

test("close() tells Codex about more threads than it takes requests at once", async () => {
  let opened = 0;
  const { spawn, children } = fakeSpawner({ "thread/start": () => ({ thread: { id: `many-${++opened}` }, model: "gpt-6-luna" }), "thread/unsubscribe": () => ({}) });
  const engine = new CodexEngine({ spawnProcess: spawn });
  for (let count = 0; count < 100; count += 1) await engine.startThread({ cwd: "/tmp" });
  await engine.close();
  assert.equal(children[0]!.requests("thread/unsubscribe").length, 100);
});

for (const [name, { engine, told, stopped }] of Object.entries(engines)) {
  test(`${name}: close() tells the runtime about its threads together, then stops it even if it never answers`, async (context) => {
    for (let count = 0; count < 20; count += 1) await engine.startThread({ cwd: "/tmp" });
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let closed = false;
    const closing = engine.close().then(() => { closed = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(told(), 20);
    context.mock.timers.tick(4_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false, "it is given time to answer");
    context.mock.timers.tick(1_000);
    await closing;
    assert.equal(stopped(), true);
  });
}
