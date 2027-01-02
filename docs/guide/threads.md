---
description: History, fork and rewind, plan mode and access per turn, structured output, and moving a conversation to another runtime.
---

# Threads and history

## History, fork and rewind

A turn's ID is the one the runtime stores (on Claude, the prompt's UUID), so `history()` and `readThread()` give turns whose IDs `forkThread`, `rewind` and `interruptTurn` accept.

```ts
const turns = await thread.history(); // [{ id, status, entries: TranscriptEntry[] }]
const branch = await engine.forkThread(thread.id, { cwd, throughTurnId: turns[0].id });

// Edit an earlier prompt: rewind to before it, then send the new text.
await thread.rewind(turns[1].id, { files: true });
await thread.run("The edited prompt");
```

`listThreads({ cwd, search, limit, archived })` lists threads newest first, including ones started outside this library. `limit` defaults to 50, and `archived: true` lists archived threads instead of active ones. `archiveThread` and `unarchiveThread` move a thread between the two, on Codex and Claude. Codex leaves subagents out, and answers from its thread database, as its own client does, so a list or a search is quick however many threads are stored. It reads the session files themselves, which can take seconds, for archived threads, and when the database can't be read or has no thread to list. So a session file copied in by hand, while Codex has other threads for that folder, is not listed until Codex next reads the files; `resumeThread` opens it either way. A search can also miss a title that only an old Codex's session files hold. A thread's `cwd` is the one you listed by. In a list of every folder it can be the resolved path (on macOS, `/private/tmp` for `/tmp`), so resolve both before comparing it with a folder.

A long Codex history is read in pages, with fewer turns in each when they're large. Codex sends a page as one message, and the engine reads messages up to 32 MB. If a single turn is larger than that, `history()` and `readThread()` reject for that thread, and turns running on other threads carry on. `rewind()` doesn't read the turns it keeps, and reads the ones it drops only to undo their edits (`files: true` with no snapshot), so it rejects only when one of those is over the limit. `lastTurn()` rejects when the newest turn's reply is over it, or when the turn has no final reply yet (it stopped early, say) and is over it as a whole. The error is a `CodexResponseTooLargeError`.

### How files come back

`rewind` reports how it restored files as `files.method`:

- **`checkpoint`**: Claude's own file checkpoints (`fileCheckpoints: true`), or on Codex a git snapshot the engine takes before each turn when the thread has `fileCheckpoints` and its folder is in a git repository. The snapshot goes into git's object store through a temporary index, so branches, the index and the working tree are not touched, and its ID is kept under the repository's git folder. Only files whose size or times differ from git's record are read, so a snapshot of a large repository is quick. That makes it as reliable as `git status`: an edit that keeps a file's size and puts its old time back can be missed, mostly under settings that weaken git's own check (`core.checkStat=minimal`, `core.trustctime=false`), and a filter added to `.gitattributes` applies to a file once it changes. A rewind restores whatever changed in the thread's folder since then, including files a shell command wrote, and anyone else's edits there in the meantime. Untracked files over 10 MB are left out. A repository made inside the folder since the snapshot (a `git clone`, say) is not deleted: it stays where it is and is listed in `files.skipped`.
  When Claude couldn't back a file up, it leaves that file, and any created after it, as they are. It says only how many, so the thread sends a `warning` notice with the count.
- **`edits`** (Codex without a snapshot): the edits Codex recorded in the dropped turns are undone, newest first. Files a shell command wrote are left as they are. A file that has changed since is left alone and listed in `files.skipped`: one the turn edited or added whose text is different now, or one it deleted that is back at its path.

Files are put back before the conversation is rewound. If Codex then fails to drop the turns, `rewind` throws `ConversationRevertError`. Its `files` says what was put back, and the turns are still in the conversation, so tell the agent in the next prompt. Don't try again with `files: true` on a thread without a snapshot: the edits would be undone twice, which can remove the same text from a turn you keep. Rewinds already waiting on that thread that would do so are rejected and change nothing.

### Limits

- Codex itself only rewinds the conversation, and turns the agent starts on its own (a goal's follow-on turns) get no snapshot.
- Claude can't rewind past its first turn. Start a new thread instead.

## Plan mode and access per turn

`mode` and `access` work on the thread and on any turn, and a turn's choice sticks:

```ts
await thread.run("Plan the migration", { mode: "plan" }).result;
await thread.run("Go ahead", { mode: "default", access: "accept-edits" }).result;
```

Claude Code switches mode, and most access levels, while it runs. It takes two things only at launch: permission to skip approvals, and which tools are off. So going to `full` on a thread that didn't start with it, or going to or from `read-only`, restarts the thread's process. The session is kept.

A restart would stop the thread's background work, such as a dev server or a subagent still running. While there is any, a turn that needs a restart fails, its message names the work, and nothing changes. Something Claude has scheduled to do once counts too, because a restart would cancel it. Wait for the work to end, or stop it with `stopTask()`, then send the turn again. [`planChange()`](/guide/steer-and-stop#changing-a-thread-s-options) says beforehand whether a change needs a restart. A rewind restarts the process too, and does stop that work.

The two runtimes end plan mode differently:

- **Claude** ends it with a `request` whose `action` is `plan` and whose `plan` is the proposal. Allow it to leave plan mode and carry the plan out, or deny it with a `message` to keep planning.
- **Codex** ends the turn with `plan.proposal.done`. Send the next turn with `mode: "default"` to go ahead.

## Structured output

```ts
const result = await thread.run("Classify this message", {
  outputSchema: {
    type: "object",
    properties: { kind: { enum: ["answer", "done", "blocked"] } },
    required: ["kind"],
  },
}).result;

result.output; // { kind: "answer" }, or undefined if the reply was not valid JSON
```

A schema on the thread applies to every turn. A turn's own schema wins, and `outputSchema: null` turns it off for one turn. Claude takes a schema per process, so changing it restarts the process before the turn. Like [a change of access](#plan-mode-and-access-per-turn) that needs a restart, the turn fails while background work is running.

## Files

`run({ text, images, files })` takes files by path or as base64.

- **Claude** reads PDFs and text files as documents.
- **Codex**, and anything Claude can't read, gets the paths named at the end of the message. Base64 files are saved to a temporary folder first.
- **ACP agents** get the content embedded where they accept it, otherwise a link.

Images go by path or base64 to every runtime. Claude's are read and sent as base64.

## Moving a conversation between runtimes

```ts
const transcript = await claudeThread.export();
const codexThread = await codex.startThread({ cwd, seed: transcript });
```

Codex adds the earlier conversation to the thread's history. Claude and ACP agents get it before the first message. Reasoning is left out, and a tool call's input and output are each shortened to their first 2,000 characters, so a turn that wrote large files doesn't make the seed larger than the next runtime can take.
