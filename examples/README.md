# Examples

Small apps that run, each in one file you can copy. They use your own Codex and Claude sign-ins and spend a little of your plan.

| Example | What it shows |
| --- | --- |
| [chat.ts](chat.ts) | A terminal chat with any runtime. Streams the reply, shows tool calls, and asks you in the terminal whenever the runtime asks for an approval or has a question. |
| [web-ui/](web-ui/server.ts) | A browser page for one agent: Server-Sent Events for the stream, and the approvals the runtime asks for shown with their command or diff and buttons to answer. Plain `node:http`, so it moves to any framework. Local only, with a token printed at start. |
| [handoff.ts](handoff.ts) | Structured output on Claude, then the same conversation carried on by Codex. |

What needs an approval is the runtime's call, not the example's. With `access: "ask"`, Claude asks before edits and commands, while Codex still edits files inside the workspace without asking. See [access levels](../docs/reference/thread-options.md#access-levels).

## Running them

From a clone of this repo:

```sh
npm install
node --import tsx examples/chat.ts claude /path/to/project
node --import tsx examples/web-ui/server.ts codex /path/to/project
node --import tsx examples/handoff.ts /path/to/project
```

In your own project, copy the file and run it the same way with `tsx` installed, or with plain `node` on Node 23.6 or later. For the web UI, copy `index.html` into the same folder as `server.ts`.
