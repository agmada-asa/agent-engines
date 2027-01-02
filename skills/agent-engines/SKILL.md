---
name: agent-engines
description: Use when writing or changing code that uses the agent-engines npm package to run Codex, Claude or ACP agents (OpenCode, Gemini CLI, Antigravity) from a Node app, or when adding it to a project. Covers setup, the thread/turn/event API, approvals, failures and the mistakes that are easy to make.
---

# agent-engines

agent-engines runs Codex, Claude and Agent Client Protocol agents from a Node app through one API: an `Engine` per runtime, `Thread`s that hold a conversation, and `Turn`s that stream `AgentEvent`s.

## Where the docs are

Read these before guessing at an API. Prefer the copy in `node_modules`, which matches the installed version.

- `node_modules/agent-engines/docs/`: the user docs as Markdown (`guide/`, `runtimes/`, `reference/`). Links like `/guide/events` mean `docs/guide/events.md`.
- `node_modules/agent-engines/dist/*.d.ts`: every type, with doc comments. `types.d.ts` has `AgentEvent`, `ThreadOptions` and the request types.
- `node_modules/agent-engines/examples/`: a terminal chat, a web UI with approval buttons, and a Claude-to-Codex handoff.
- Online: https://agent-engines.allenasa.com/llms-full.txt (all docs in one file).

## Adding it to a project

Follow https://agent-engines.allenasa.com/guide/agent-setup.md (also `docs/guide/agent-setup.md` in the package). In short: Node 22+, ESM only, server-side only; `npm install agent-engines`; check `await engine.availability()` before anything else.

Leave these to the person, and ask:

- Signing in. Tell them to run `claude` then `/login`, or `codex login`. ACP agents sign in through their own CLI, and their `availability()` only checks that the agent starts, so a test turn is what proves it.
- Allowing API keys on Claude or Codex (`requireSubscription: false`). The default refuses them so turns aren't billed per token. It doesn't apply to ACP agents, which bill through whatever provider they're set up with.
- Installing a missing CLI globally.
- Auto-allowing approvals.

## The core pattern

```ts
import { createEngine } from "agent-engines";

const engine = createEngine("claude"); // "codex", or createEngine("acp", ACP_AGENTS.opencode)
const ready = await engine.availability();
if (!ready.ready) throw new Error(ready.message); // ready.reason says why

const thread = await engine.startThread({ cwd, access: "ask" });
const turn = thread.run("…");
for await (const event of turn) {
  switch (event.type) {
    case "text.delta": show(event.delta); break;
    case "request": await askTheUser(event.request); break; // call request.respond() once
    default: break; // the union grows in minor releases
  }
}
const result = await turn.result; // never rejects
if (result.status === "failed") handle(result.error?.kind);
```

## Rules that are easy to get wrong

- **Model IDs differ by runtime.** `"haiku"` is a Claude model. Read `await engine.models()` rather than hard-coding a model for another runtime.
- **`turn.result` never rejects.** Branch on `status` (`completed`, `interrupted`, `failed`) and `error.kind` (`usage-limit`, `rate-limit`, `auth`, `model`, `connection`, `context-window`, `limit`, `policy`, `deadline`, `thread-in-use`, `other`). Retry the same message only when `error.retryable`, after `error.resetsAt` if it's set. `result.prompt` says whether the message is already in the history: send it again after `dropped`, and something like "carry on" after `kept`.
- **A steer that resolved hasn't been read yet.** `steer()` returns `{ id, outcome }`. Await `outcome` before telling the user the agent saw it, and send the message again only when it's `dropped`, never when it's `held`.
- **`await turn.interrupt()` waits for the turn to end.** It ends by itself after 10 seconds even if the runtime is stuck, and also stops the thread's subagents and, on Codex, the turn's commands. Change that with `interrupt: { forceAfterMs, scope }` on the thread or the call.
- **Before closing an idle thread, check `await thread.pendingWork()`.** It lists background commands, subagents and wakeups, with `lostOnClose` on what closing would lose. ACP agents can't say.
- **Before changing a thread's options, ask `await thread.planChange(options)`** whether `run()` takes the change, or the thread has to be reopened or started again, and what work that would end.
- **Requests block the turn.** With `access: "ask"`, every `request` event (approval, question or MCP elicitation) waits until its `respond()` is called. Unanswered ones are cancelled when the turn ends.
- **Keep one engine per runtime** for the app's lifetime and call `engine.close()` on shutdown. `createEngine` starts nothing until first use.
- **Each Claude thread is its own process.** Close threads you're done with (`thread.close()`).
- **`usage` is per turn** on every runtime. Add turns up for a thread's total; don't subtract one from the next.
- **Changing `access` or `outputSchema` can need a restart on Claude.** While background work is running, such a turn fails instead of stopping it. Wait for the work, or call `thread.stopTask(id)`, then send the turn again. Something Claude has scheduled counts as work too.
- **Resume with the same `cwd`:** `engine.resumeThread(id, { cwd })`. Store `thread.id`.
- **Check `await engine.capabilities()`** before optional features (goals, compaction, rewind, structured output, steering). Unsupported methods throw `UnsupportedFeatureError`; ACP's `steer` throws `SteerRejectedError`.
- **Some options are runtime-specific.** A "Not supported" option in `docs/reference/thread-options.md` throws rather than being ignored. Runtime-only settings go in `codex: {…}` or `claude: {…}`.
- **Untrusted input** (public users, web content) should start from `lockedDownThread()` and the other presets, not `access: "full"`.
- **Use `thread.subscribe()`** for events outside a turn's own iterator, such as a background subagent reporting back after the turn ended.
- **To move a conversation to another runtime:** `const t = await thread.export()`, then `otherEngine.startThread({ cwd, seed: t })`.

## What it doesn't do

Which tools an agent may use, who approves what, retries, job queues and UI are the app's job. agent-engines covers the runtimes' mechanics only.
