---
description: Steps for a coding agent that is adding agent-engines to someone's project, from checking the machine to a first test turn.
outline: [2, 3]
---

# Set up with a coding agent

You can ask the coding agent you already use to add agent-engines to your project. Paste this into Claude Code, Codex, Cursor or any agent that can read a web page and run commands:

```text
Add agent-engines to this project. Follow the steps at
https://agent-engines.allenasa.com/guide/agent-setup.md
The full docs are at
https://agent-engines.allenasa.com/llms-full.txt
```

The rest of this page is written for that agent.

## For agents

Work through these steps in order. Stop and ask the person where a step says so: those are choices about their accounts and money, not yours to make.

### 1. Check the project

- Node 22 or later: `node --version`.
- agent-engines is ESM only. The project needs `"type": "module"` in `package.json`, `.mjs` files, or a TypeScript setup that outputs ESM. If it's CommonJS, use `await import("agent-engines")` rather than converting the project.
- It runs agents as child processes, so it belongs in server-side or desktop code (Node, Electron's main process, a CLI). It doesn't run in a browser or on an edge runtime.

### 2. Pick the runtimes

Ask the person which agents their app should drive if it isn't clear from the request. Then check what's on the machine:

| Runtime | Check | Needs |
| --- | --- | --- |
| Claude | Nothing to install | The Agent SDK bundles Claude Code |
| Codex | `codex --version` | The `codex` CLI on `PATH` |
| OpenCode | `opencode --version` | `opencode` on `PATH` |
| Gemini CLI | `gemini --version` | `gemini` on `PATH` |
| Antigravity | `agy --version` | `agy` 1.5 or later on `PATH` |

Don't install a missing CLI globally without asking. Tell the person what's missing and the command to install it.

### 3. Install

```sh
npm install agent-engines
```

Use the project's own package manager (`pnpm add`, `yarn add`, `bun add`) if it has a lockfile for one.

### 4. Check sign-in

Run this from the project folder for each runtime, swapping `"claude"` for `"codex"`:

```sh
node --input-type=module -e '
import { createEngine } from "agent-engines";
const engine = createEngine("claude");
console.log(await engine.availability());
await engine.close();
'
```

`reason` says what to do next for Claude and Codex:

| `reason` | What to do |
| --- | --- |
| `ready` | Go on to step 5. |
| `signed-out` | Ask the person to sign in themselves: `claude` then `/login`, or `codex login`. Don't sign in for them. |
| `api-key` | The runtime is signed in with an API key, which agent-engines refuses by default so turns aren't billed per token. Ask the person whether to sign in with their subscription instead or allow API keys. Only set `requireSubscription: false` if they choose API keys. |
| `missing-executable` | The CLI isn't installed or isn't on `PATH`. See step 2. |
| `unsupported-version` | The CLI is too old or too new for this version of agent-engines. Show the person `message`. |
| `probe-failed` | Show the person `message`. |

**ACP agents are different.** For `createEngine("acp", ACP_AGENTS.opencode)` (or `.gemini`, `.antigravity`; import `ACP_AGENTS` too), `availability()` only checks that the agent starts and answers the protocol handshake. It doesn't see the agent's sign-in or how it bills, and `requireSubscription` doesn't apply. Ask the person to sign in with the agent's own CLI (for example `opencode auth login`) and to say which provider and plan it should use. The test turn in step 5 is what shows the sign-in works.

### 5. Run a test turn

Run one small turn in a scratch folder, read-only, on a cheap model, to prove the setup end to end:

```sh
mkdir -p /tmp/agent-engines-check && node --input-type=module -e '
import { createEngine } from "agent-engines";
const engine = createEngine("claude");
const thread = await engine.startThread({ cwd: "/tmp/agent-engines-check", model: "haiku", effort: "low", access: "read-only" });
const turn = thread.run("Reply with the word ready.");
for await (const event of turn) {
  if (event.type === "text.delta") process.stdout.write(event.delta);
  if (event.type === "request") {
    // Decline anything the agent asks, so the turn never waits on an answer.
    const r = event.request;
    if (r.kind === "approval") await r.respond({ decision: "deny" });
    else if (r.kind === "question") await r.respond({});
    else await r.respond({ action: "decline" });
  }
}
const result = await turn.result;
console.log("\n", result.status, result.error ?? "");
await engine.close();
'
```

For Codex or an ACP agent, swap the `createEngine` call and leave out `model` to use the default, or pick one from `await engine.models()`. This spends a little of the person's plan, so say so before running it.

### 6. Wire it into the app

Follow the patterns in [Getting started](https://agent-engines.allenasa.com/guide/getting-started.md), and start from the closest app in `node_modules/agent-engines/examples/` where one fits. The ones that are easy to get wrong:

- **One engine per runtime, kept for the life of the app.** `createEngine` starts nothing until first use. Call `engine.close()` on shutdown; a Codex or ACP agent that has stopped answering is stopped after five seconds.
- **Save `thread.id`** and use `engine.resumeThread(id, { cwd })` to continue a conversation later, with the same `cwd`.
- **Close threads you're not using.** Each Claude thread holds its own process.
- **`turn.result` never rejects.** Check `result.status` and `result.error.kind` rather than wrapping it in `try`.
- **Answer `request` events.** With `access: "ask"`, a turn waits until the app answers each approval or question. Route them to the person through the app's UI. Don't auto-allow them unless the person asked for that.
- **Check `capabilities()`** before using a feature that not every runtime has, such as goals, compaction or structured output. A missing one throws `UnsupportedFeatureError`.
- **Untrusted input** (a public chatbot, text from the web) should use the [presets](https://agent-engines.allenasa.com/reference/api.md), such as `lockedDownThread()`.

### 7. Before you finish

- If the app will be used by people other than its developer, point the person to [Sign-in and billing](https://agent-engines.allenasa.com/guide/sign-in.md). Providers' terms on subscription sign-ins in third-party products differ, and it's their decision.
- Tell the person which runtimes are set up, which aren't and why, and where the engine is created in their code.

## Docs for agents

- **In the package.** `node_modules/agent-engines/` has these docs as Markdown in `docs/`, runnable apps in `examples/` (a terminal chat, a web UI with approval buttons, a Claude-to-Codex handoff), and doc comments on every type in `dist/*.d.ts`. They match the installed version, so prefer them.
- **A skill.** [skills/agent-engines/SKILL.md](https://github.com/agmada-asa/agent-engines/blob/main/skills/agent-engines/SKILL.md) gives an agent the core pattern and the rules that are easy to get wrong. For Claude Code, copy the `skills/agent-engines` folder into the project's `.claude/skills/`. Other agents that read Agent Skills take the same folder.
- [llms.txt](https://agent-engines.allenasa.com/llms.txt): an index of every page.
- [llms-full.txt](https://agent-engines.allenasa.com/llms-full.txt): all the docs in one file.
- Add `.md` to any page's address for its Markdown, such as [this page](https://agent-engines.allenasa.com/guide/agent-setup.md).
