# Examples

Small apps that run, each in one file you can copy. They use your own Codex and Claude sign-ins and spend a little of your plan.

| Example | What it shows |
| --- | --- |
| [chat.ts](chat.ts) | A terminal chat with any runtime. Streams the reply, shows tool calls, and asks you before commands and edits. Answers the agent's questions. |
| [web-ui/](web-ui/server.ts) | A browser page for one agent: Server-Sent Events for the stream, buttons to allow or deny each approval. Plain `node:http`, so it moves to any framework. |
| [handoff.ts](handoff.ts) | Structured output on Claude, then the same conversation carried on by Codex. |

## Running them

From a clone of this repo:

```sh
npm install
node --import tsx examples/chat.ts claude /path/to/project
node --import tsx examples/web-ui/server.ts codex /path/to/project
node --import tsx examples/handoff.ts /path/to/project
```

In your own project, copy the file and run it the same way, with `tsx` installed, or on Node 23.6 or later with plain `node`.
