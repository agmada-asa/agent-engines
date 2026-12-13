/** @file Live Codex smoke test on a cheap model. Runs only with `AGENT_ENGINES_LIVE=1`. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexEngine } from "../../src/codex/engine.ts";
import { readConfiguredMcpServerNames } from "../../src/presets.ts";
import { parityScenario } from "./parity.ts";
import { LIVE, smokeScenario } from "./scenario.ts";

const MODEL = process.env.AGENT_ENGINES_CODEX_MODEL ?? "gpt-6-luna";

test("Codex: service tiers separate thread acknowledgment from turn requests", { skip: !LIVE && "set AGENT_ENGINES_LIVE=1", timeout: 90_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-engines-live-tiers-"));
  const engine = new CodexEngine({ launch: { config: await quietConfig() } });
  let threadId: string | undefined;
  try {
    const models = await engine.models();
    const model = models.find((entry) => entry.id === MODEL);
    assert.ok(model, "the requested test model must be in the live catalogue");
    assert.ok(Array.isArray(model.serviceTiers));
    const serviceTier = model.serviceTiers.some((tier) => tier.id === "priority") ? "priority" : null;
    const thread = await engine.startThread({ cwd, model: MODEL, effort: "low", serviceTier });
    threadId = thread.id;
    assert.equal(thread.serviceTier?.requested, serviceTier);
    assert.ok(Object.hasOwn(thread.serviceTier!, "accepted"), "the thread response must acknowledge its tier");
    t.diagnostic(`Requested ${JSON.stringify(serviceTier)}, thread accepted ${JSON.stringify(thread.serviceTier!.accepted)}`);
    const turn = thread.run("Reply with OK. Do not use tools.");
    const result = await turn.result;
    assert.equal(result.status, "completed", result.error?.message);
    assert.equal(result.serviceTier?.accepted, undefined, "thread settings are not turn confirmation");
    assert.deepEqual(result.serviceTier, { requested: serviceTier });
  } finally {
    if (threadId) await engine.deleteThread(threadId, { cwd }).catch(() => undefined);
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

/** The only model whose catalogue lists `persistent`, as of Codex 0.177. */
const PERSISTENT_MODEL = process.env.AGENT_ENGINES_CODEX_PERSISTENT_MODEL ?? "gpt-6.3-astra";

/**
 * A persistent turn can run for a day or more, so this one is interrupted as
 * soon as it streams, and the engine is closed (which stops the app-server and
 * the turn with it) however the test ends.
 */
test("Codex: a persistent-effort turn starts, streams and stops on interrupt", { skip: !LIVE && "set AGENT_ENGINES_LIVE=1", timeout: 240_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "agent-engines-live-persistent-"));
  const engine = new CodexEngine({ launch: { config: await quietConfig() } });
  let threadId: string | undefined;
  let turn: ReturnType<Awaited<ReturnType<CodexEngine["startThread"]>>["run"]> | undefined;
  // The loop below waits on events. If none come, the test's own timeout wouldn't reach `finally`,
  // so this stops the turn and the app-server first, which also ends the loop.
  const watchdog = setTimeout(() => {
    void Promise.resolve(turn?.interrupt()).catch(() => undefined).finally(() => engine.close().catch(() => undefined));
  }, 150_000);
  try {
    const model = (await engine.models()).find((entry) => entry.id === PERSISTENT_MODEL);
    if (!model?.efforts.includes("persistent")) return t.skip(`${PERSISTENT_MODEL} does not list the persistent effort here`);
    const thread = await engine.startThread({ cwd, model: PERSISTENT_MODEL, access: "read-only" });
    threadId = thread.id;
    turn = thread.run("First write one short sentence saying you have started. Then list the files in this folder.", { effort: "persistent" });
    const started = Date.now();
    let streamed: string | undefined;
    for await (const event of turn) {
      if (event.agentId) continue;
      if (event.type === "turn.completed" || event.type === "turn.failed") break;
      if (["text.delta", "text.done", "reasoning.delta", "reasoning.done", "tool.started", "plan.updated"].includes(event.type)) {
        streamed = event.type;
        break;
      }
    }
    t.diagnostic(`First streamed event: ${streamed ?? "none"} after ${Date.now() - started} ms`);
    assert.ok(streamed, "the persistent turn should stream before it is interrupted");
    await turn.interrupt();
    const result = await turn.result;
    t.diagnostic(`Ended ${result.status}${result.error ? ` (${result.error.kind}: ${result.error.message})` : ""} ${Date.now() - started} ms after starting`);
    assert.equal(result.status, "interrupted", result.error?.message);
  } finally {
    clearTimeout(watchdog);
    await turn?.interrupt().catch(() => undefined);
    if (threadId) await engine.deleteThread(threadId, { cwd }).catch(() => undefined);
    await engine.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

/** Launch config that switches off the operator's own MCP servers, so a run starts none. */
async function quietConfig(): Promise<Record<string, unknown>> {
  const config: Record<string, unknown> = {};
  for (const name of await readConfiguredMcpServerNames()) {
    if (/^[A-Za-z0-9_-]+$/u.test(name)) config[`mcp_servers.${name}.enabled`] = false;
  }
  return config;
}

test("Codex: turn, steer, interrupt, compact, resume, delete", { skip: !LIVE && "set AGENT_ENGINES_LIVE=1", timeout: 600_000 }, async (t) => {
  await smokeScenario(
    new CodexEngine({ launch: { config: await quietConfig() } }),
    { model: MODEL, effort: "low" },
    (line) => t.diagnostic(line),
  );
});

test("Codex: plan mode, structured output, history, rename, fork, rewind, handoff, review", { skip: !LIVE && "set AGENT_ENGINES_LIVE=1", timeout: 900_000 }, async (t) => {
  await parityScenario(
    new CodexEngine({ launch: { config: await quietConfig() } }),
    { model: MODEL, effort: "low" },
    (line) => t.diagnostic(line),
  );
});
