---
description: What became of a steer, how far Stop reaches and when it forces, whether a prompt is safe to send again, and what closing or changing a thread would cost.
---

# Steer, stop and carry on

## Steering

`turn.steer()` resolves once the runtime has taken the message. The model reads it later, between steps: after the tool that's running, or after the reply it's writing.

```ts
const steer = await turn.steer("Also update the changelog.");
const outcome = await steer.outcome; // "read" | "held" | "dropped" | "unknown"
```

`outcome` settles by the time the turn ends, and never rejects. The same steps arrive as `steer.updated` events, with the steer's `id`.

| Outcome | Meaning | What to do |
| --- | --- | --- |
| `read` | The model has been given it | Nothing |
| `held` | Not read, but the runtime kept it and will run it later, as a turn of its own | Don't send it again |
| `dropped` | Not read, and it won't be | Send it again if it still matters |
| `unknown` | The runtime took it and can't say more | Your choice |

- **A steer never cuts a reply short.** To redirect the agent at once, `interrupt()` and then `run()`.
- **Claude** answers a steer that came too late for its reply straight after that reply, in the same turn. The turn's `text` is then the last answer. Each reply still arrives as its own `text.done`.
- **Codex** loads a skill only at the start of a turn. A steer that names one of the thread's skills as `$name` throws `SteerRejectedError`, so send it with `run()` next.
- `SteerRejectedError` always means nothing was delivered: the turn has ended or is being stopped, or the runtime can't steer. ACP agents can't.

## Stopping

`turn.interrupt()` resolves once the turn has ended. Set an app's defaults on the thread, and override them for one call:

```ts
const thread = await engine.startThread({ cwd, interrupt: { forceAfterMs: 5_000, scope: "all" } });
await turn.interrupt({ scope: "turn" }); // just this turn, this once
```

### How far it reaches

| `scope` | What stops | Codex | Claude | ACP |
| --- | --- | --- | --- | --- |
| `turn` | Only the turn. Codex's subagents and commands carry on, and so do Claude's background subagents | Yes | Yes | No |
| `work` (default) | The turn, the thread's subagents (and Claude's workflows) and, on Codex, the commands the turn started | Yes | Yes | Yes, as far as the agent's own cancel goes |
| `all` | Every background task too, such as a dev server an earlier turn started | Yes | Yes | No |

`capabilities().stopScopes` lists what a runtime can do. Another scope throws `UnsupportedFeatureError`.

To stop one subagent or command and let the turn go on, use `thread.stopTask(id)`. Claude may start a turn to react to that.

### When the runtime doesn't stop

After `forceAfterMs` (10 seconds by default) the turn ends as `interrupted` anyway, with a `warning` notice, and the runtime's process is replaced. The next call reopens the thread. Background work in that process ends with it, and a command it was running can carry on by itself.

`0` forces at once, for a "force stop" button while an earlier stop still waits. `Infinity` never forces. If the runtime refuses such a stop, `interrupt()` throws and the turn goes on.

Codex and ACP threads share a process. When other threads are busy on it, it's replaced only if it has stopped responding, and their turns then fail with a retryable `connection` error. If it does respond, only this turn ends, and its `threadState` is `broken`.

## After a turn ends

`turn.result`, `turn.completed` and `turn.failed` say what you need to carry on:

- **`threadState`**: with `reusable`, the next `run()` works, reopening the runtime's process if it has to. With `broken`, the runtime is still holding a turn that was stopped by force, so turns on this thread fail until it lets go. The thread then sends a `status` event with `idle`. To carry on at once, close the engine and resume the thread on a new one.
- **`prompt`**: whether your message is in the thread's history. After `dropped` you can send it again without repeating it. After `kept`, send something like "carry on" instead. With `unknown`, the runtime doesn't say.
- **`error.retryable`**: whether the same message could work later with nothing else changed. Wait for `error.resetsAt` when it's set.

```ts
const { status, error, prompt } = await turn.result;
if (status === "failed" && error?.retryable) retryLater(prompt === "kept" ? "Carry on." : message, error.resetsAt);
```

## Before closing a thread

`thread.pendingWork()` lists what's still going on a thread: a running turn, a `held` steer, background commands, subagents, and what the agent has scheduled for itself. An empty list means closing is safe. It makes no model call. Each entry has:

- `kind`: `turn`, `steer`, `wakeup`, `goal`, or a task's kind, such as `shell` or `subagent`
- `lostOnClose`: whether closing the thread loses it. It's `false` for a Codex goal and Claude's repeating schedules, which wait for the thread to be opened again, and for Codex's subagents and their commands, which carry on without it
- `due`: when a `wakeup` runs next, if the runtime says

Claude says what it has scheduled when it finishes a turn. So on a resumed thread, a repeating schedule shows only after its first turn.

Background work on Codex runs in the app-server that all its threads share. Codex ends a closed thread's own commands when it unloads the thread: after 1 minute on Codex 0.180 and 30 on 0.164, or at once if you resume it with other options. Its subagents and their commands carry on until the engine closes. ACP agents can't say what they have running, so `pendingWork()` throws `UnsupportedFeatureError` there.

## Changing a thread's options

`thread.planChange(options)` says what moving the thread to those options would take, and changes nothing. Give it everything you would resume with.

```ts
const { how, because, blockedBy } = await thread.planChange(next);
if (how === "live") await thread.run(message, { model: next.model }).result;
if (how === "reopen" && !blockedBy.length) {
  await thread.close();
  thread = await engine.resumeThread(thread.id, next);
}
```

| `how` | Meaning |
| --- | --- |
| `none` | Nothing differs |
| `live` | Pass the change to `run()` |
| `restart` | Pass it to `run()`, which restarts the runtime's process first |
| `reopen` | Close the thread and resume it with the new options |
| `new-thread` | The runtime can't change it on a saved thread. Start one with `seed: await thread.export()` |
| `refused` | The runtime can't do it at all |

`because` names only the options that decided `how`. Others can differ too and need less, such as a new `model` next to a new `outputSchema`, so pass every change on, not just those. `blockedBy` lists the work the change would end. What usually decides it:

| Option | Codex | Claude | ACP |
| --- | --- | --- | --- |
| `model`, `effort`, `mode` | `live` | `live` | `live` when the agent offers the value, otherwise `refused` |
| `access` | `live` | `live`, or `restart` for `full` and `read-only` | `live` |
| `outputSchema` | `live` | `restart` | `refused` |
| `instructions` | `new-thread` | `new-thread` | `refused` |
| `claude.systemPrompt` | Ignored | `new-thread` | Ignored |
| `mcpServers`, `additionalDirectories` | `reopen` | `reopen` | `reopen` if the agent takes them |
| `cwd` | `new-thread` | `new-thread` | `new-thread` |

Instructions stay with the thread on Codex and Claude. `resumeThread()` and `forkThread()` don't apply new ones, and can't tell that they differ. Claude Code records the system prompt with the first request and keeps it until the conversation is compacted, though on accounts where that isn't switched on yet, new ones do apply. To change the prompt of a saved Claude thread anyway, resume it with the whole prompt in `claude.extra`. That costs the prompt cache and Claude's earlier reasoning. Claude doesn't record this prompt, so pass it every time you resume the thread, or the first one comes back:

```ts
const systemPrompt = { type: "preset", preset: "claude_code", append: "Be brief.", snapshot: false };
thread = await engine.resumeThread(thread.id, { ...options, claude: { ...options.claude, extra: { ...options.claude?.extra, systemPrompt } } });
```

## Opening a thread

- **Opening has a time limit.** Starting, resuming or forking fails with `RuntimeConnectionError` after `openTimeoutMs`, 60 seconds by default. Signing in to an ACP agent doesn't count, and a long history keeps going for as long as the agent is still sending it.
- **One program at a time has a Codex thread open.** If another program has it, opening throws `ThreadInUseError`, and a `run()` that has to reopen it fails with `error.kind: "thread-in-use"`. Codex keeps a thread after `thread.close()`, so to hand one to another program, close the engine.
- **Codex unloads threads nobody uses.** The next call loads the thread again, so there's nothing to do.
