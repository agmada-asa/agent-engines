/** @file The Codex engine end to end against a fake app-server: threads, turns, steer, interrupt, compact, requests. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexEngine } from "../src/codex/engine.ts";
import { RuntimeAuthError, RuntimeModelSubstitutionError, SteerRejectedError } from "../src/errors.ts";
import type { AgentEvent } from "../src/types.ts";
import { FakeAppServer, NO_REPLY, fakeSpawner, until } from "./fake-app-server.ts";

const THREAD = "019a-thread";

/** Handlers for a well-behaved app-server; `turn/start` replies and the test drives the turn. */
function handlers(extra: Record<string, (params: any, server: FakeAppServer) => unknown> = {}) {
  let turns = 0;
  return {
    "model/list": () => ({
      data: [{
        id: "gpt-6-luna", model: "gpt-6-luna", displayName: "GPT-6 Luna", description: "Fast", hidden: false, isDefault: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }, { reasoningEffort: "high", description: "" }],
        defaultReasoningEffort: "low", inputModalities: ["text", "image"], serviceTiers: [
          { id: "priority", name: "Fast", description: "Faster responses" },
          { id: "ultrafast", name: "Ultrafast", description: "Higher usage" },
        ],
      }],
      nextCursor: null,
    }),
    "thread/start": (params: any) => ({ thread: { id: THREAD }, model: params.model ?? "gpt-6-luna" }),
    "thread/resume": (params: any) => ({ thread: { id: params.threadId }, model: params.model ?? "gpt-6-luna" }),
    "turn/start": (_params: any, server: FakeAppServer) => {
      turns += 1;
      const id = `turn-${turns}`;
      queueMicrotask(() => server.notify("turn/started", { threadId: THREAD, turn: { id, items: [], status: "inProgress" } }));
      return { turn: { id, items: [], status: "inProgress" } };
    },
    "turn/steer": (params: any) => ({ turnId: params.expectedTurnId }),
    "turn/interrupt": (params: any, server: FakeAppServer) => {
      queueMicrotask(() => server.notify("turn/completed", { threadId: THREAD, turn: { id: params.turnId, status: "interrupted", items: [], error: null } }));
      return {};
    },
    "thread/compact/start": (_params: any, server: FakeAppServer) => {
      queueMicrotask(() => {
        server.notify("turn/started", { threadId: THREAD, turn: { id: "compact-1", items: [], status: "inProgress" } });
        server.notify("item/completed", { threadId: THREAD, turnId: "compact-1", item: { type: "contextCompaction", id: "cc" } });
        server.notify("turn/completed", { threadId: THREAD, turn: { id: "compact-1", status: "completed", items: [], error: null } });
      });
      return {};
    },
    "thread/delete": () => ({}),
    ...extra,
  };
}

async function collect(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

test("models() maps the catalogue, including fast mode", async () => {
  const { spawn } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  assert.deepEqual(await engine.models(), [{
    id: "gpt-6-luna", label: "GPT-6 Luna", description: "Fast", efforts: ["low", "high"], defaultEffort: "low",
    fastMode: true, isDefault: false, hidden: false, inputModalities: ["text", "image"],
    serviceTiers: [{ id: "priority", name: "Fast", description: "Faster responses" }, { id: "ultrafast", name: "Ultrafast", description: "Higher usage" }],
  }]);
  await engine.close();
});

test("usage() maps each rate limit bucket's windows by their length", async () => {
  const window = (usedPercent: number, minutes: number, resetsAt: number) => ({ usedPercent, windowDurationMins: minutes, resetsAt });
  const snapshot = (limitId: string, primary: unknown, secondary: unknown, extra: Record<string, unknown> = {}) => ({
    limitId, limitName: null, normalModelSlug: null, primary, secondary, credits: null, individualLimit: null, spendControlReached: null, planType: "plus", rateLimitReachedType: null, ...extra,
  });
  const { spawn } = fakeSpawner({
    "account/rateLimits/read": () => ({
      ordinaryUsageAllowed: true,
      rateLimits: snapshot("codex", window(100, 300, 1_792_000_000), window(31, 10_080, 1_793_000_000)),
      rateLimitsByLimitId: {
        codex: snapshot("codex", window(100, 300, 1_792_000_000), window(31, 10_080, 1_793_000_000)),
        "gpt-6-sol": snapshot("gpt-6-sol", null, window(5, 10_080, 1_793_000_000), { normalModelSlug: "gpt-6-sol" }),
      },
      rateLimitResetCredits: { availableCount: 2, credits: null },
      accountId: null,
      rateLimitUpsell: null,
    }),
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const report = await engine.usage();
  assert.equal(report.plan, "plus");
  assert.equal(report.available, true);
  assert.equal(report.resetCredits, 2);
  assert.deepEqual(report.windows, [
    { kind: "session", name: "codex", usedPercent: 100, resetsAt: new Date(1_792_000_000_000) },
    { kind: "weekly", name: "codex", usedPercent: 31, resetsAt: new Date(1_793_000_000_000) },
    { kind: "weekly", name: "gpt-6-sol", model: "gpt-6-sol", usedPercent: 5, resetsAt: new Date(1_793_000_000_000) },
  ]);
  await engine.close();
});

test("commands() lists the folder's enabled skills after /compact", async () => {
  const { spawn, children } = fakeSpawner({
    "skills/list": () => ({
      data: [{
        cwd: "/tmp/work",
        errors: [],
        skills: [
          { name: "pdf:pdf", description: "Long description.", interface: { shortDescription: "Read PDFs", iconSmallUrl: null, iconLargeUrl: null }, path: "/s/pdf", scope: "user", enabled: true, pluginId: "pdf" },
          { name: "off", description: "Disabled", path: "/s/off", scope: "user", enabled: false, pluginId: null },
        ],
      }],
    }),
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  assert.deepEqual(await engine.commands({ cwd: "/tmp/work" }), [
    { name: "compact", kind: "command", description: "Compact the conversation's context.", builtin: true },
    { name: "pdf:pdf", kind: "skill", description: "Read PDFs" },
  ]);
  assert.deepEqual(children[0].requests("skills/list")[0], { cwds: ["/tmp/work"] });
  await engine.close();
});

test("a thread starts with mapped options, runs a turn and streams normalised events", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({
    cwd: "/tmp/work", model: "gpt-6-luna", effort: "low", fastMode: true, access: "full", instructions: "Be brief.",
    mcpServers: { notes: { command: "/usr/bin/node", args: ["mcp.js"], env: { A: "1" } }, remote: { type: "http", url: "https://x.test/mcp" } },
  });
  assert.equal(thread.id, THREAD);
  const server = children[0];
  const start = server.requests("thread/start")[0];
  assert.equal(start.cwd, "/tmp/work");
  assert.equal(start.approvalPolicy, "never");
  assert.equal(start.sandbox, "danger-full-access");
  assert.equal(start.developerInstructions, "Be brief.");
  assert.equal(start.serviceTier, "priority");
  assert.equal(start.allowProviderModelFallback, false);
  assert.deepEqual(start.config.mcp_servers, { notes: { command: "/usr/bin/node", args: ["mcp.js"], env: { A: "1" } }, remote: { url: "https://x.test/mcp" } });

  const turn = thread.run({ text: "Say hi", images: [{ type: "path", path: "/tmp/a.png" }] });
  const events = collect(turn);
  assert.equal(await turn.id, "turn-1");
  const turnStart = server.requests("turn/start")[0];
  assert.deepEqual(turnStart.input, [{ type: "text", text: "Say hi", text_elements: [] }, { type: "localImage", path: "/tmp/a.png" }]);
  assert.equal(turnStart.effort, "low");
  await until(() => thread.activeTurn !== undefined);
  server.notify("item/agentMessage/delta", { threadId: THREAD, turnId: "turn-1", itemId: "m", delta: "Hi" });
  server.notify("item/completed", { threadId: THREAD, turnId: "turn-1", item: { type: "agentMessage", id: "m", text: "Hi there" } });
  server.notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  const result = await turn.result;
  assert.equal(result.status, "completed");
  assert.equal(result.text, "Hi there");
  assert.deepEqual((await events).map((event) => event.type), ["turn.started", "service-tier.updated", "text.delta", "text.done", "turn.completed"]);
  assert.equal(thread.activeTurn, undefined);
  await engine.close();
});

test("explicit tiers override fastMode on start, resume and fork, including a null reset", async () => {
  const reply = (params: any) => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: params.serviceTier });
  const { spawn, children } = fakeSpawner(handlers({ "thread/start": reply, "thread/resume": reply, "thread/fork": reply }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  try {
    const started = await engine.startThread({ cwd: "/tmp", fastMode: false, serviceTier: "ultrafast" });
    assert.deepEqual(started.serviceTier, { requested: "ultrafast", accepted: "ultrafast", mismatch: false });
    await started.close();
    const resumed = await engine.resumeThread(THREAD, { cwd: "/tmp", fastMode: true, serviceTier: null });
    assert.deepEqual(resumed.serviceTier, { requested: null, accepted: null, mismatch: false });
    await resumed.close();
    const forked = await engine.forkThread(THREAD, { cwd: "/tmp", serviceTier: "ultrafast" });
    assert.equal(forked.serviceTier?.accepted, "ultrafast");
    assert.equal(children[0].requests("thread/start")[0].serviceTier, "ultrafast");
    assert.equal(children[0].requests("thread/resume")[0].serviceTier, null);
    assert.equal(children[0].requests("thread/fork")[0].serviceTier, "ultrafast");
  } finally {
    await engine.close();
  }
});

test("turn tiers stick, legacy fastMode overrides a previous tier, and results never borrow thread confirmation", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "thread/start": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: "priority" }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  try {
    const thread = await engine.startThread({ cwd: "/tmp", fastMode: true });
    const run = async (options = {}) => {
      const turn = thread.run("Hi", options);
      const id = await turn.id;
      children[0].notify("turn/completed", { threadId: THREAD, turn: { id, status: "completed", items: [], error: null } });
      return turn.result;
    };
    assert.deepEqual((await run()).serviceTier, { requested: "priority" });
    assert.deepEqual((await run({ serviceTier: "ultrafast", fastMode: false })).serviceTier, { requested: "ultrafast" });
    assert.deepEqual(thread.serviceTier, { requested: "ultrafast" });
    assert.deepEqual((await run()).serviceTier, { requested: "ultrafast" });
    assert.deepEqual((await run({ fastMode: true })).serviceTier, { requested: "priority" });
    assert.deepEqual((await run({ serviceTier: null, fastMode: true })).serviceTier, { requested: null });
    await run();
    await run({ fastMode: false });
    assert.deepEqual(children[0].requests("turn/start").map((p) => p.serviceTier), ["priority", "ultrafast", "ultrafast", "priority", null, null, null]);
  } finally {
    await engine.close();
  }
});

test("missing tier acknowledgments remain unknown, and a runtime default differs from explicit ultrafast", async () => {
  for (const accepted of [undefined, null, "priority"]) {
    const { spawn } = fakeSpawner(handlers({
      "thread/start": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", ...(accepted !== undefined ? { serviceTier: accepted } : {}) }),
    }));
    const engine = new CodexEngine({ spawnProcess: spawn });
    try {
      const thread = await engine.startThread({ cwd: "/tmp", serviceTier: "ultrafast" });
      assert.deepEqual(thread.serviceTier, accepted === undefined ? { requested: "ultrafast" } : { requested: "ultrafast", accepted, mismatch: true });
      const selection = thread.serviceTier!;
      selection.accepted = "changed by consumer";
      assert.notEqual(thread.serviceTier?.accepted, "changed by consumer");
    } finally {
      await engine.close();
    }
  }
});

test("a turn that completes before its start reply still reports the tier once and preserves it for the next turn", async () => {
  let count = 0;
  const { spawn, children } = fakeSpawner(handlers({
    "thread/start": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: "priority" }),
    "turn/start": (_params, server) => {
      const id = `quick-${++count}`;
      queueMicrotask(() => {
        server.notify("turn/started", { threadId: THREAD, turn: { id, status: "inProgress", items: [] } });
        server.notify("turn/completed", { threadId: THREAD, turn: { id, status: "completed", items: [], error: null } });
      });
      return { turn: { id, status: "inProgress", items: [] } };
    },
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  try {
    const thread = await engine.startThread({ cwd: "/tmp", serviceTier: "priority" });
    const turn = thread.run("Hi", { serviceTier: "ultrafast" });
    assert.deepEqual((await turn.result).serviceTier, { requested: "ultrafast" });
    const events = await collect(turn);
    assert.equal(events.filter((event) => event.type === "service-tier.updated").length, 1);
    await thread.run("Again").result;
    assert.equal(children[0].requests("turn/start")[1].serviceTier, "ultrafast");
  } finally {
    await engine.close();
  }
});

test("a model change clears the previous thread's tier acknowledgment", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "thread/start": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: "priority" }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  try {
    const thread = await engine.startThread({ cwd: "/tmp", fastMode: true });
    const turn = thread.run("Hi", { model: "gpt-6.1-sol" });
    const id = await turn.id;
    assert.deepEqual(thread.serviceTier, { requested: "priority" });
    children[0].notify("turn/completed", { threadId: THREAD, turn: { id, status: "completed", items: [], error: null } });
    await turn.result;
  } finally {
    await engine.close();
  }
});

test("reconnection reapplies the latest turn tier and emits a scoped mismatch warning", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "thread/start": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: "priority" }),
    "thread/resume": () => ({ thread: { id: THREAD }, model: "gpt-6-luna", serviceTier: null }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  try {
    const thread = await engine.startThread({ cwd: "/tmp", fastMode: true });
    const turn = thread.run("Hi", { serviceTier: "ultrafast" });
    await turn.id;
    children[0].exit();
    assert.equal((await turn.result).error?.kind, "connection");
    const events: AgentEvent[] = [];
    thread.subscribe((event) => events.push(event));
    const next = thread.run("Try again");
    const id = await next.id;
    assert.equal(children[1].requests("thread/resume")[0].serviceTier, "ultrafast");
    assert.deepEqual(thread.serviceTier, { requested: "ultrafast", accepted: null, mismatch: true });
    assert.ok(events.some((event) => event.type === "service-tier.updated" && event.scope === "thread" && event.serviceTier.mismatch));
    assert.ok(events.some((event) => event.type === "notice" && event.kind === "warning" && event.message.includes("ultrafast")));
    children[1].notify("turn/completed", { threadId: THREAD, turn: { id, status: "completed", items: [], error: null } });
    const result = await next.result;
    assert.deepEqual(result.serviceTier, { requested: "ultrafast" });
    assert.ok(events.some((event) => event.type === "service-tier.updated" && event.scope === "turn" && event.serviceTier.accepted === undefined));
  } finally {
    await engine.close();
  }
});

test("steer adds input to the running turn; after the turn ends it is rejected", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Start");
  await turn.id;
  const { id } = await turn.steer("Also do this");
  const steer = children[0].requests("turn/steer")[0];
  assert.deepEqual(steer, { threadId: THREAD, input: [{ type: "text", text: "Also do this", text_elements: [] }], expectedTurnId: "turn-1", clientUserMessageId: id });
  children[0].notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  await turn.result;
  await assert.rejects(turn.steer("late"), SteerRejectedError);
  await engine.close();
});

test("a steer the runtime refuses throws SteerRejectedError", async () => {
  const { spawn } = fakeSpawner(handlers({ "turn/steer": () => new Error("active turn is not steerable") }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Start");
  await turn.id;
  await assert.rejects(turn.steer("x"), SteerRejectedError);
  await engine.close();
});

test("interrupt ends the turn as interrupted", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Long task");
  await turn.id;
  await turn.interrupt();
  const result = await turn.result;
  assert.equal(result.status, "interrupted");
  assert.deepEqual(children[0].requests("turn/interrupt")[0], { threadId: THREAD, turnId: "turn-1" });
  await engine.close();
});

test("compact runs as its own turn and reports compaction", async () => {
  const { spawn } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.compact();
  const events = await collect(turn);
  assert.deepEqual(events.map((event) => event.type), ["turn.started", "compacted", "turn.completed"]);
  assert.equal((await turn.result).turnId, "compact-1");
  await engine.close();
});

test("ask and accept-edits name the host as the reviewer on start, resume and fork, unless the host picks another", async () => {
  // Codex 0.180+ reviews approvals itself in a workspace sandbox when no reviewer is sent.
  const { spawn, children } = fakeSpawner(handlers({ "thread/fork": () => ({ thread: { id: "fork-1" }, model: "gpt-6-luna" }) }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  for (const access of ["ask", "accept-edits"] as const) {
    await engine.startThread({ cwd: "/tmp", access });
    await engine.resumeThread("thread-1", { cwd: "/tmp", access });
    await engine.forkThread("thread-1", { cwd: "/tmp", access });
  }
  const reviewers = (method: string) => children[0].requests(method).map((params) => params.approvalsReviewer);
  assert.deepEqual(reviewers("thread/start"), ["user", "user"]);
  assert.deepEqual(reviewers("thread/resume"), ["user", "user"]);
  assert.deepEqual(reviewers("thread/fork"), ["user", "user"]);

  await engine.startThread({ cwd: "/tmp", access: "auto" });
  await engine.startThread({ cwd: "/tmp", access: "ask", codex: { approvalsReviewer: "auto_review" } });
  await engine.startThread({ cwd: "/tmp" });
  assert.deepEqual(reviewers("thread/start").slice(2), ["auto_review", "auto_review", undefined]);
  await engine.close();
});

test("approval and question requests surface as events and answer the server", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp", access: "ask" });
  assert.equal(children[0].requests("thread/start")[0].approvalPolicy, "on-request");
  assert.equal(children[0].requests("thread/start")[0].approvalsReviewer, "user");
  const turn = thread.run("Do it");
  await turn.id;
  const seen: AgentEvent[] = [];
  thread.subscribe((event) => {
    seen.push(event);
    if (event.type !== "request") return;
    if (event.request.kind === "approval") void event.request.respond({ decision: "allow" });
    if (event.request.kind === "question") void event.request.respond({ q: ["Yes"] });
  });
  const approval = await children[0].ask("item/commandExecution/requestApproval", { threadId: THREAD, turnId: "turn-1", itemId: "c", command: "npm test" });
  assert.deepEqual(approval, { decision: "accept" });
  children[0].notify("item/started", { threadId: THREAD, turnId: "turn-1", item: { type: "fileChange", id: "f", status: "inProgress", changes: [{ path: "/tmp/x", kind: { type: "add" }, diff: "x" }] } });
  const files = await children[0].ask("item/fileChange/requestApproval", { threadId: THREAD, turnId: "turn-1", itemId: "f" });
  assert.deepEqual(files, { decision: "accept" });
  const fileRequest = seen.find((event) => event.type === "request" && event.request.kind === "approval" && event.request.action === "file-change");
  assert.deepEqual((fileRequest as any).request.changes, [{ path: "/tmp/x", kind: "add", diff: "@@ -0,0 +1,1 @@\n+x" }]);
  const answer = await children[0].ask("item/tool/requestUserInput", { threadId: THREAD, turnId: "turn-1", itemId: "q", isBlocking: true, questions: [{ id: "q", header: "", question: "Go?", isOther: false, isSecret: false, options: null }] });
  assert.deepEqual(answer, { answers: { q: { answers: ["Yes"] } } });
  assert.equal(seen.filter((event) => event.type === "request").length, 3);
  await engine.close();
});

test("an unanswered request is cancelled when the turn ends", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Do it");
  await turn.id;
  const pending = children[0].ask("item/fileChange/requestApproval", { threadId: THREAD, turnId: "turn-1", itemId: "f" });
  await until(() => children[0].received.length > 0 && thread.activeTurn !== undefined);
  children[0].notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "interrupted", items: [], error: null } });
  assert.deepEqual(await pending, { decision: "cancel" });
  await engine.close();
});

test("host tool calls go to onToolCall", async () => {
  const calls: unknown[] = [];
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({
    spawnProcess: spawn,
    onToolCall: async (call) => {
      calls.push(call);
      return { text: "42", success: true };
    },
  });
  await engine.startThread({ cwd: "/tmp", codex: { dynamicTools: [{ name: "answer", description: "The answer", inputSchema: { type: "object" } }] } });
  assert.equal(children[0].requests("thread/start")[0].dynamicTools[0].name, "answer");
  const result = await children[0].ask("item/tool/call", { threadId: THREAD, turnId: "t", callId: "c1", tool: "answer", namespace: null, arguments: { q: 1 } });
  assert.deepEqual(result, { contentItems: [{ type: "inputText", text: "42" }], success: true });
  assert.deepEqual(calls, [{ threadId: THREAD, turnId: "t", callId: "c1", tool: "answer", namespace: null, arguments: { q: 1 } }]);
  await engine.close();
});

test("a host tool can return images and audio as well as text", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({
    spawnProcess: spawn,
    onToolCall: async () => ({
      text: "Here is the chart",
      content: [{ type: "image", url: "data:image/png;base64,AAAA" }, { type: "audio", url: "https://x.test/a.wav" }, { type: "text", text: "and a note" }],
      success: true,
    }),
  });
  await engine.startThread({ cwd: "/tmp", codex: { dynamicTools: [{ name: "chart", description: "Draws", inputSchema: { type: "object" } }] } });
  const result = await children[0].ask("item/tool/call", { threadId: THREAD, turnId: "t", callId: "c1", tool: "chart", namespace: null, arguments: {} });
  assert.deepEqual(result, {
    contentItems: [
      { type: "inputText", text: "Here is the chart" },
      { type: "inputImage", imageUrl: "data:image/png;base64,AAAA" },
      { type: "inputAudio", audioUrl: "https://x.test/a.wav" },
      { type: "inputText", text: "and a note" },
    ],
    success: true,
  });
  await engine.close();
});

test("a turn that can't start because Codex is signed out fails as auth, and one on a hung app-server as connection", async () => {
  let signedIn = true;
  let hang = false;
  const { spawn, children } = fakeSpawner({
    "account/read": () => (signedIn ? { account: { type: "chatgpt", email: "a@b.c", planType: "plus" }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true }),
    "thread/start": () => ({ thread: { id: THREAD }, model: "m" }),
    "thread/resume": (params: any) => ({ thread: { id: params.threadId }, model: "m" }),
    "turn/start": () => (hang ? NO_REPLY : { turn: { id: "turn-1", items: [], status: "inProgress" } }),
  });
  const engine = new CodexEngine({ spawnProcess: spawn, requestTimeoutMs: 100 });
  const thread = await engine.startThread({ cwd: "/tmp" });
  // The sign-in is lost and the child restarts: the next turn can't start.
  signedIn = false;
  children[0].exit();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const signedOut = await thread.run("Hi").result;
  assert.equal(signedOut.status, "failed");
  assert.equal(signedOut.error?.kind, "auth");
  // Signed in again, but the app-server never answers turn/start.
  signedIn = true;
  hang = true;
  const hung = await thread.run("Hi").result;
  assert.equal(hung.status, "failed");
  assert.equal(hung.error?.kind, "connection");
  await engine.close();
});

test("a usage or sign-in check held up by the network fails alone, and running turns carry on", async () => {
  let offline = false;
  const hangs = (answer: () => unknown) => () => (offline ? NO_REPLY : answer());
  const { spawn, children } = fakeSpawner(handlers({
    "account/read": hangs(() => ({ account: { type: "chatgpt", email: "a@b.c", planType: "plus" }, requiresOpenaiAuth: true })),
    "account/rateLimits/read": hangs(() => ({ rateLimits: null, rateLimitsByLimitId: null })),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn, requestTimeoutMs: 40 });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Take your time");
  await turn.id;
  offline = true;
  await assert.rejects(engine.usage(), /timed out: account\/read/);
  assert.equal(children[0].requests("account/rateLimits/read").length, 0, "one timeout, not two in a row");
  await engine.availability();
  assert.equal(children.length, 1, "the same app-server is still serving");
  children[0].notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "m", text: "Done" }], error: null } });
  const result = await turn.result;
  assert.equal(result.status, "completed");
  assert.equal(result.text, "Done");
  // With no turn to protect, an app-server that doesn't answer is replaced, in case it is the one stuck.
  await assert.rejects(engine.usage(), /timed out: account\/read/);
  offline = false;
  assert.equal((await engine.availability()).ready, true);
  assert.equal(children.length, 2);
  await engine.close();
});

test("interrupt() on a turn that failed to start resolves without asking Codex to interrupt nothing", async () => {
  const { spawn, children } = fakeSpawner({
    "thread/start": () => ({ thread: { id: THREAD }, model: "m" }),
    "turn/start": () => new Error("model is not available"),
    "turn/interrupt": (params: any) => (params.turnId ? {} : new Error("invalid turnId")),
  });
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Hi");
  // Asked to stop while turn/start is still pending, as an app's Stop button can.
  await until(() => children[0].requests("turn/start").length === 1);
  const stopping = turn.interrupt();
  assert.equal((await turn.result).status, "failed");
  await assert.doesNotReject(stopping);
  assert.deepEqual(children[0].requests("turn/interrupt"), []);
  await engine.close();
});

test("a usage limit fails the turn with its reset time", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Hi");
  await turn.id;
  children[0].notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: null, rateLimitReachedType: "primary" } });
  children[0].notify("error", { threadId: THREAD, turnId: "turn-1", willRetry: false, error: { message: "Usage limit reached", codexErrorInfo: "usageLimitExceeded" } });
  children[0].notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "failed", items: [], error: null } });
  const result = await turn.result;
  assert.equal(result.status, "failed");
  assert.equal(result.error?.kind, "usage-limit");
  assert.equal(result.error?.resetsAt?.getTime(), 1800000000 * 1000);
  await engine.close();
});

test("a crash fails the running turn; the next turn starts a fresh child and resumes the thread", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp", model: "gpt-6-luna" });
  const turn = thread.run("Hi");
  await turn.id;
  children[0].exit();
  const failed = await turn.result;
  assert.equal(failed.status, "failed");
  assert.equal(failed.error?.kind, "connection");
  const next = thread.run("Again");
  await next.id;
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].requests("thread/resume")[0].threadId, THREAD);
  await engine.close();
});

test("a crash ends the running subagents, and the failed turn says what it had used", async () => {
  const { spawn, children } = fakeSpawner(handlers({ "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }) }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp", model: "gpt-6-luna" });
  const turn = thread.run("Hi");
  const turnId = await turn.id;
  const server = children[0];
  const counts = { inputTokens: 90, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 100 };
  server.notify("item/started", { threadId: THREAD, turnId, item: { type: "subAgentActivity", id: "s", kind: "started", agentThreadId: "child", agentPath: "/root/child" } });
  server.notify("item/completed", { threadId: THREAD, turnId, item: { type: "agentMessage", id: "m", text: "Looking" } });
  server.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId, tokenUsage: { total: counts, last: counts, modelContextWindow: 400_000 } });
  server.exit();
  const events: AgentEvent[] = [];
  for await (const event of turn) events.push(event);
  assert.deepEqual(events.filter((event) => event.type === "subagent.ended"), [
    { threadId: THREAD, turnId, type: "subagent.ended", subagentId: "child", status: "stopped", summary: "The Codex app-server ended." },
  ]);
  const failed = await turn.result;
  assert.equal(failed.error?.kind, "connection");
  assert.equal(failed.usage?.totalTokens, 100);
  assert.deepEqual(await thread.tasks(), []);
  await engine.close();
});

test("a turn cut short by closing the engine or its thread keeps the tokens counted so far", async () => {
  for (const what of ["engine", "thread"] as const) {
    const { spawn, children } = fakeSpawner(handlers({ "thread/unsubscribe": () => ({}) }));
    const engine = new CodexEngine({ spawnProcess: spawn });
    const thread = await engine.startThread({ cwd: "/tmp", model: "gpt-6-luna" });
    const turn = thread.run("Hi");
    const turnId = await turn.id;
    await until(() => thread.activeTurn !== undefined);
    const counts = { inputTokens: 90, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 100 };
    children[0].notify("turn/started", { threadId: THREAD, turn: { id: turnId, items: [], status: "inProgress" } });
    children[0].notify("thread/tokenUsage/updated", { threadId: THREAD, turnId, tokenUsage: { total: counts, last: counts, modelContextWindow: 400_000 } });
    await (what === "engine" ? engine : thread).close();
    const result = await turn.result;
    assert.equal(result.status, "interrupted");
    assert.equal(result.usage?.totalTokens, 100, what);
    await engine.close();
  }
});

test("closing the engine ends the running subagents", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp", model: "gpt-6-luna" });
  const events: AgentEvent[] = [];
  thread.subscribe((event) => events.push(event));
  children[0].notify("item/started", { threadId: THREAD, turnId: "t", item: { type: "subAgentActivity", id: "s", kind: "started", agentThreadId: "child", agentPath: "/root/child" } });
  await until(() => events.some((event) => event.type === "subagent.started"));
  await engine.close();
  assert.deepEqual(events.filter((event) => event.type === "subagent.ended").map((event) => event.status), ["stopped"]);
});

test("resumeThread resumes by ID and a different model is refused", async () => {
  const { spawn } = fakeSpawner(handlers({ "thread/resume": (params: any) => ({ thread: { id: params.threadId }, model: "gpt-6-sol" }) }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  await assert.rejects(engine.resumeThread("saved", { cwd: "/tmp", model: "gpt-6-luna" }), RuntimeModelSubstitutionError);
  const thread = await engine.resumeThread("saved", { cwd: "/tmp", model: "gpt-6-luna", strictModel: false });
  assert.equal(thread.id, "saved");
  await engine.close();
});

test("an API-key sign-in is refused unless allowed, and keys are stripped from the child", async () => {
  const env: NodeJS.ProcessEnv[] = [];
  const { spawn: inner } = fakeSpawner(handlers({ "account/read": () => ({ account: { type: "apiKey" }, requiresOpenaiAuth: true }) }));
  const spawn: typeof inner = (command, args, options) => {
    env.push(options.env);
    return inner(command, args, options);
  };
  const strict = new CodexEngine({ spawnProcess: spawn, env: { PATH: "/bin", OPENAI_API_KEY: "sk-x" } });
  await assert.rejects(strict.startThread({ cwd: "/tmp" }), RuntimeAuthError);
  const availability = await strict.availability();
  assert.equal(availability.ready, false);
  assert.equal(availability.reason, "api-key");
  assert.equal(env[0].OPENAI_API_KEY, undefined);
  const relaxed = new CodexEngine({ spawnProcess: spawn, requireSubscription: false, env: { PATH: "/bin", OPENAI_API_KEY: "sk-x" } });
  assert.equal((await relaxed.availability()).ready, true);
  assert.equal(env.at(-1)!.OPENAI_API_KEY, "sk-x");
  await strict.close();
  await relaxed.close();
});

test("availability reports a signed-in subscription, and signed-out", async () => {
  const { spawn } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const ready = await engine.availability();
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.account, { kind: "subscription", plan: "plus", email: "someone@example.com" });
  await engine.close();
  const { spawn: signedOut } = fakeSpawner(handlers({ "account/read": () => ({ account: null, requiresOpenaiAuth: true }) }));
  const out = new CodexEngine({ spawnProcess: signedOut });
  assert.equal((await out.availability()).reason, "signed-out");
  await out.close();
});

test("deleteThread deletes the thread and the subagents it saw", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const turn = thread.run("Spawn");
  await turn.id;
  children[0].notify("item/completed", {
    threadId: THREAD, turnId: "turn-1",
    item: { type: "collabAgentToolCall", id: "s", tool: "spawnAgent", status: "completed", senderThreadId: THREAD, receiverThreadIds: ["child-9"], prompt: "p", model: null, reasoningEffort: null, agentsStates: {} },
  });
  await until(() => thread.subscribe !== undefined);
  children[0].notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  await turn.result;
  await engine.deleteThread(THREAD, { cwd: "/tmp" });
  assert.deepEqual(children[0].requests("thread/delete").map((params) => params.threadId), ["child-9", THREAD]);
  await engine.close();
});

test("deleteThread finds subagents from earlier runs through thread/list", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "thread/list": (params: any) => ({ data: params.archived ? [{ id: "old-2" }] : [{ id: "old-1" }], nextCursor: null, backwardsCursor: null, readStates: null }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  await engine.deleteThread("saved-thread", { cwd: "/tmp" });
  assert.deepEqual(children[0].requests("thread/list").map((params) => params.ancestorThreadId), ["saved-thread", "saved-thread"]);
  assert.deepEqual(children[0].requests("thread/delete").map((params) => params.threadId), ["old-1", "old-2", "saved-thread"]);
  await engine.close();
});

test("lastTurn reads the latest turn's status and reply from Codex", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "thread/turns/list": () => ({
      data: [{ id: "turn-7", status: "interrupted", items: [{ type: "agentMessage", id: "m1", text: "Partial" }, { type: "commandExecution", id: "c1" }], error: null }],
      nextCursor: null, backwardsCursor: null,
    }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.resumeThread(THREAD, { cwd: "/tmp" });
  assert.deepEqual(await thread.lastTurn(), { turnId: "turn-7", status: "interrupted", text: "Partial" });
  // A summary leaves out what a turn that stopped early said last, so all of it is read.
  const asked = { threadId: THREAD, sortDirection: "desc", limit: 1 };
  assert.deepEqual(children[0].requests("thread/turns/list"), [{ ...asked, itemsView: "summary" }, { ...asked, itemsView: "full" }]);
  await engine.close();
});

test("lastTurn reads a finished turn's reply without its tool output", async () => {
  const answer = { type: "agentMessage", id: "m2", text: "All done." };
  const { spawn, children } = fakeSpawner(handlers({
    "thread/turns/list": (params: any) => ({
      data: [{ id: "turn-8", status: "completed", error: null, items: params.itemsView === "summary" ? [answer] : [{ type: "commandExecution", id: "c1" }, answer] }],
      nextCursor: null, backwardsCursor: null,
    }),
  }));
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.resumeThread(THREAD, { cwd: "/tmp" });
  assert.deepEqual(await thread.lastTurn(), { turnId: "turn-8", status: "completed", text: "All done." });
  assert.deepEqual(children[0].requests("thread/turns/list").map((params: any) => params.itemsView), ["summary"]);
  await engine.close();
});

test("run() while a turn is active throws", async () => {
  const { spawn } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  thread.run("one");
  assert.throws(() => thread.run("two"), /already running/);
  await engine.close();
});

test("the app-server runs in the engine's cwd and reports MCP servers before any thread", async () => {
  const { spawn, children } = fakeSpawner(handlers({
    "mcpServerStatus/list": () => ({ data: [{ name: "geo", tools: { search: {} }, runtimeStatus: "ready" }], nextCursor: null }),
  }));
  const cwds: string[] = [];
  const engine = new CodexEngine({ cwd: "/tmp/job", spawnProcess: (command, args, options) => (cwds.push(options.cwd), spawn(command, args, options)) });
  assert.deepEqual(await engine.mcpStatus(), [{ name: "geo", status: "ready", tools: ["search"] }]);
  assert.deepEqual(cwds, ["/tmp/job"]);
  assert.equal(children[0].requests("mcpServerStatus/list")[0].threadId, undefined);
  assert.equal(children[0].requests("thread/start").length, 0);
  await engine.close();
});

test("networkAccess reasserts the sandbox and approval policy on every turn", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const locked = await engine.startThread({ cwd: "/tmp", access: "read-only", codex: { networkAccess: false } });
  await locked.run("Hi").id;
  const turn = children[0].requests("turn/start")[0];
  assert.deepEqual(turn.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(turn.approvalPolicy, "never");
  await locked.close();
  const plain = await engine.startThread({ cwd: "/tmp", access: "read-only" });
  await plain.run("Hi").id;
  const second = children[0].requests("turn/start")[1];
  assert.equal(second.sandboxPolicy, undefined);
  assert.equal(second.approvalPolicy, undefined);
  await engine.close();
});

test("interruptTurn stops a turn by ID that this thread object did not start", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.resumeThread("saved", { cwd: "/tmp" });
  await thread.interruptTurn("turn-from-before");
  assert.deepEqual(children[0].requests("turn/interrupt")[0], { threadId: "saved", turnId: "turn-from-before" });
  await engine.close();
});

test("live progress reaches the turn, and the reply text stays the final answer", async () => {
  const { spawn, children } = fakeSpawner(handlers());
  const engine = new CodexEngine({ spawnProcess: spawn });
  const thread = await engine.startThread({ cwd: "/tmp" });
  const seen: AgentEvent[] = [];
  thread.subscribe((event) => seen.push(event));
  const turn = thread.run("Build it");
  const events = collect(turn);
  await turn.id;
  await until(() => thread.activeTurn !== undefined);
  const server = children[0];
  server.notify("thread/status/changed", { threadId: THREAD, status: { type: "active", activeFlags: [] } });
  server.notify("turn/plan/updated", { threadId: THREAD, turnId: "turn-1", explanation: null, plan: [{ step: "Build", status: "inProgress" }] });
  server.notify("item/completed", { threadId: THREAD, turnId: "turn-1", item: { type: "agentMessage", id: "c", text: "Building now.", phase: "commentary" } });
  server.notify("item/started", { threadId: THREAD, turnId: "turn-1", item: { type: "commandExecution", id: "cmd", command: "npm run build", cwd: "/tmp", status: "inProgress" } });
  server.notify("item/commandExecution/outputDelta", { threadId: THREAD, turnId: "turn-1", itemId: "cmd", delta: "> tsc\n" });
  server.notify("item/commandExecution/outputDelta", { threadId: THREAD, turnId: "turn-1", itemId: "cmd", delta: "done\n" });
  server.notify("item/completed", { threadId: THREAD, turnId: "turn-1", item: { type: "commandExecution", id: "cmd", command: "npm run build", cwd: "/tmp", status: "completed", aggregatedOutput: "> tsc\ndone\n", exitCode: 0 } });
  server.notify("turn/diff/updated", { threadId: THREAD, turnId: "turn-1", diff: "diff --git a/x b/x\n" });
  server.notify("item/completed", { threadId: THREAD, turnId: "turn-1", item: { type: "agentMessage", id: "a", text: "Built.", phase: "final_answer" } });
  server.notify("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [], error: null } });
  server.notify("thread/status/changed", { threadId: THREAD, status: { type: "idle" } });
  const result = await turn.result;
  assert.equal(result.text, "Built.");
  const types = (await events).map((event) => event.type);
  assert.deepEqual(types, [
    "turn.started", "status", "plan.updated", "text.done", "tool.started", "tool.output.delta", "tool.output.delta",
    "tool.completed", "diff.updated", "text.done", "turn.completed",
  ]);
  // The idle status arrives after the turn, so only thread subscribers see it.
  await until(() => seen.at(-1)?.type === "status");
  assert.deepEqual(seen.at(-1), { threadId: THREAD, turnId: "", type: "status", status: { state: "idle" } });
  await engine.close();
});
