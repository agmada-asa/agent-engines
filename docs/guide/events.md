---
description: Every AgentEvent a turn emits, from text and tool calls to file changes, plans, subagents, usage and approval requests.
---

# Events

A turn is an async iterable of `AgentEvent`s. `thread.subscribe()` sees every event on the thread, including turns the agent starts by itself, as Claude does when a background subagent reports back. Claude runs subagents in the background unless told otherwise, and with the Claude Code 2.1.332 bundled from 0.11.1 a turn can end before a subagent it started does. The subagent's own events, including its `model.confirmed`, and Claude's answer to its report then arrive only through `subscribe()`.

## All event types

| Area | Events |
| --- | --- |
| Turn | `turn.started`, `turn.completed`, `turn.failed`, `steer.updated` |
| Text | `text.delta`, `text.done`, `reasoning.delta`, `reasoning.done` |
| Tools | `tool.input.progress`, `tool.started`, `tool.output.delta`, `tool.progress`, `tool.completed` |
| Files | `file.changed`, `diff.updated` |
| Plans | `plan.updated`, `plan.proposal.delta`, `plan.proposal.done` |
| Background work | `status`, `task.started`, `task.progress`, `task.ended`, `subagent.started`, `subagent.ended` |
| Requests | `request`, `request.resolved` |
| Usage and models | `usage`, `rate-limit`, `compacted`, `model.rerouted`, `model.confirmed`, `service-tier.updated` |
| Runtime | `notice`, `hook.started`, `hook.completed`, `goal.updated`, `mcp.status`, `thread.renamed`, `settings.updated`, `prompt.suggestion`, `realtime.*` |

`engine.subscribe()` gets the events that belong to no thread: `account.changed` and `notice` (a config warning, a deprecation). Only Codex sends these today. Claude and ACP engines accept a listener, but it never fires.

The union grows in minor releases. A `switch` on `event.type` should have a default branch rather than an exhaustive check that fails to compile when a new member arrives.

Events from a subagent carry its `agentId`.

`steer.updated` follows one [steer](/guide/steer-and-stop#steering) by its `steerId`: `accepted`, then what became of it. `turn.completed` and `turn.failed` carry the same `threadState` and `prompt` as the turn's result. See [After a turn ends](/guide/steer-and-stop#after-a-turn-ends).

## Requests

A `request` is an approval, a question (Claude's AskUserQuestion, Codex's user-input request, an ACP agent's multiple-choice question) or an MCP elicitation. Call its `respond` once. An unanswered request is cancelled when the turn ends.

A Codex file-change approval carries the proposed `changes`, with diffs, so the user can review them before allowing.

Codex approvals can carry more:

- `decisions` lists the plain answers Codex offers for this request. When it's missing, all four are fine.
- `network` names the host when the command needs network access.
- `rules` are lasting rules Codex offers to save: allow later commands that start with a prefix, or allow or block a host. Answer with one of them as `rule`: `{ decision: "allow", rule }`, or `{ decision: "deny", rule }` for a rule that blocks a host. A rule Codex didn't offer, or with the other decision, is refused.
- A `permissions` request can be granted in part: `{ decision: "allow", grant: { network: true } }` grants the network and refuses the file-system access. `strictReview: true` has Codex review every later command in the turn.

## File changes

`file.changed` lists the files one tool call changed, from the main agent or a subagent (tagged with its `agentId`): Codex's `apply_patch` edits, and Claude's Edit, MultiEdit, Write and NotebookEdit.

Each `diff` is unified hunks with no `---`/`+++` header, the same from both runtimes. A new file is all `+` lines, a deleted one all `-`, and a Codex move names the new path in `movedTo`. Neither runtime reports files a shell command writes.

## Token usage

`usage` on a turn's result, and on its `turn.completed` or `turn.failed` event, is what that turn used on every runtime, not the thread's running total. Add turns up for a thread's total. `inputTokens` includes cached input, and `outputTokens` includes reasoning.

- It counts the turn's subagents. Tokens a subagent uses after its turn ended count towards the next one. On Claude it also counts small calls Claude Code makes for itself, such as naming the session.
- It's missing, rather than zero, when the runtime didn't say. That's so for a Claude turn cut short because its process died, its thread was closed or Claude answered with another model, a Codex turn stopped before its first model call finished, and an ACP agent that doesn't report usage. It's also so, rarely, for the first turn of a Claude process that carries on a session, if Claude Code doesn't say within three seconds what the session had used before.
- Codex also sends `usage` events while a turn runs. Each has the turn's tokens so far and replaces the last. The first turn after a fork or a rewind sends none for its first model call, because Codex could be repeating an old count there; the turn's own `usage` is complete. Claude and ACP agents send none.

For how full the context window is, use `thread.contextUsage()`.

## Text phases

Codex marks each agent message's `phase` on `text.delta` and `text.done`: `commentary` for a progress note between tool calls, `answer` for the reply. Claude's text events have no phase. A turn's result text is never a progress note.

## Live progress

These events are for showing work as it happens. None of them changes a turn's result: `tool.completed` still carries the whole output and `turn.completed` the reply.

| Event | Codex | Claude |
| --- | --- | --- |
| `tool.input.progress` | Not sent | A tool call's `name` as the model starts writing it, then the running `characters` of its input about every 2,000 characters. `tool.started` follows with the same `itemId` once the input is complete, which for a large Write can be minutes later |
| `tool.output.delta` | Command output as it streams | Not sent; the SDK doesn't stream command output |
| `tool.progress` | MCP tool progress `message` | `elapsedSeconds` of a running tool |
| Tool times | `startedAtMs` on `tool.started`, and `startedAtMs` and `completedAtMs` on `tool.completed`, as Unix milliseconds, from Codex 0.177 | Not sent |
| `diff.updated` | The turn's whole unified diff so far, replacing the last one | Not sent; use `file.changed` |
| `plan.updated` | The checklist, whole each time, with an optional `explanation` | Each TodoWrite list, with `itemId` of the call |
| `plan.proposal.delta` / `.done` | A plan streamed in plan mode; `.done` has the final text | `.done` with the plan when Claude asks to leave plan mode |
| `status` | From the thread status: `working`, `waiting` (with `waitingOn`), `idle`; also `compacting` and `retrying` | `working`, `compacting`, `retrying` with attempt and delay |
| `task.started` / `task.ended` | Not sent | Background shells, monitors, workflows and MCP tasks |
| `task.progress` | Not sent | The same tasks, and subagents (`taskId` is the `subagentId`) |

```ts
thread.subscribe((event) => {
  switch (event.type) {
    case "tool.output.delta": appendToTerminal(event.itemId, event.delta); break;
    case "plan.updated": showChecklist(event.steps); break; // { step, status: "pending" | "in-progress" | "completed" }
    case "status": showStatus(event.status.state); break;
    case "task.progress": showTask(event.taskId, event.summary ?? event.description); break;
    default: break;
  }
});
```

### Limits worth knowing

- `status` is a hint for a status line, not a turn lifecycle. Use `turn.completed` and `turn.failed` for that. A Codex `idle` usually arrives after `turn.completed`, so it reaches `thread.subscribe` but not the turn's iterator.
- Claude reports `idle` and `waiting` only through session-state events, which the SDK sends when a session opts in. The engine doesn't opt in, so from Claude expect `working`, `compacting` and `retrying`. A pending `request` is the sign it's waiting.
- `retrying` means the runtime will try the model request again. The turn has not failed.
- When Stop ends Claude's background work, Claude would wake to say so. The engine stops that turn as it starts and sends no events for it. Claude's own transcript has a short interrupted turn there.
- When a finished subagent begins another turn, it reports `subagent.started` again with the same `subagentId`, then its own `subagent.ended`. Queuing a Codex message without waking the subagent doesn't start it. From Claude, `prompt` on that second start is the new message, and older run IDs can't change the current run.
- A task a subagent launched carries that subagent's `agentId`. `task.ended` needs the `task.started` from the same thread handle, so a task begun before a resume doesn't end on the new handle.
- When the runtime's process ends, every task and subagent it was running gets its `task.ended` or `subagent.ended` with `status: "stopped"`, since nothing will report on it again. Closing a Claude thread ends its process, and its background commands with it. Codex threads share one process, which ends when you close the engine. A Claude Code process that was killed, or crashed, can leave a shell command running on its own, which the thread no longer tracks.
