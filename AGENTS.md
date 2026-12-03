# Working on agent-engines

This file is for coding agents working on the library itself. If you're using the library in another project, read [skills/agent-engines/SKILL.md](skills/agent-engines/SKILL.md) instead.

agent-engines is a TypeScript library (Node 22+, ESM only) that runs Codex, Claude and Agent Client Protocol agents through one API of engines, threads, turns and events. It's published to npm as `agent-engines` and is pre-1.0.

## Layout

- `src/types.ts`: the public contract (`Engine`, `Thread`, `Turn`, `AgentEvent`, `ThreadOptions`, capabilities). Change it deliberately; it's what users code against.
- `src/index.ts`: the public exports. `src/internals.ts`: the `agent-engines/internals` entry point, which has no stability promise.
- `src/codex/`, `src/claude/`, `src/acp/`: one engine per runtime, each with a client or SDK wrapper and a normaliser that turns the runtime's messages into `AgentEvent`s.
- `src/codex/protocol/`: generated from the Codex CLI pinned in `version.ts`. Regenerate with `npm run generate:protocol`; don't edit it by hand.
- `test/`: unit tests against fake transports (`fake-app-server.ts`, `fake-claude-sdk.ts`, `fake-acp-agent.ts`). `test/live/`: real turns.
- `docs/`: the VitePress site, with its own `package.json`. It also ships in the npm package as Markdown.
- `examples/`: small apps that run, type-checked against `src` by `npm run typecheck`.
- `skills/agent-engines/`: an Agent Skill for people using the library.

## Commands

```sh
npm test            # unit tests, no sign-in needed
npm run typecheck   # src, tests, scripts and examples
npm run build
AGENT_ENGINES_LIVE=1 npm run test:live   # real turns on cheap models; uses your sign-ins
npm run check:runtimes                   # installed Codex and Claude Code against what the engines use
cd docs && npm ci && npm run build       # docs site, including llms.txt
```

Run `npm test` and `npm run typecheck` before every commit. Run the live tests for anything that changes how an engine talks to its runtime; say in the PR if you couldn't.

## Rules

- **Same behaviour on every runtime, or say so.** A feature a runtime can't do is `false` in its capabilities and its method throws `UnsupportedFeatureError`. Never quietly drop an option or fake a result.
- **`turn.result` never rejects.** Failures become `status: "failed"` with a classified `error.kind`.
- **Subscription first.** API keys are refused unless `requireSubscription: false`. Don't change that default.
- **The `AgentEvent` union only grows** in minor releases. Removing or renaming a member is a breaking change.
- **Docs move with the code.** A change to behaviour or options updates the page in `docs/` that describes it, and the skill if it changes a rule there.

## Commits and releases

- Work on a branch and open a PR; `main` deploys the docs.
- Conventional commit titles, with the new version in brackets when the PR releases one: `feat: … (0.12.0) (#20)`. The body says what changed for users and why, in plain sentences.
- A release bumps `version` in `package.json` and `package-lock.json` in the same PR. Publishing to npm is done by hand after merging.

## This repo is public

Keep personal details out of code, docs, tests, fixtures and commit messages: no names of private projects or companies, no home-directory paths, no email addresses or account names. Use generic words such as "the host app".
