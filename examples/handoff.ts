// Start a task on one runtime and finish it on another. Claude reads the
// project and returns a structured list of problems; Codex picks up the same
// conversation and explains how it would fix the first one. Both are
// read-only, and any approval or question is declined.
//
//   node --import tsx examples/handoff.ts /path/to/project

import { createEngine, type AgentRequest, type Turn } from "agent-engines";

const cwd = process.argv[2] ?? process.cwd();
const claude = createEngine("claude");
const codex = createEngine("codex");

// Read-only threads can still ask a question or open an MCP form, and a
// request left unanswered holds the turn until it ends. Decline them all.
async function decline(request: AgentRequest): Promise<void> {
  if (request.kind === "approval") await request.respond({ decision: "deny" });
  else if (request.kind === "question") await request.respond({});
  else await request.respond({ action: "decline" });
}

async function finish(turn: Turn, print: boolean) {
  for await (const event of turn) {
    if (event.type === "request") await decline(event.request);
    if (print && event.type === "text.delta") process.stdout.write(event.delta);
  }
  const result = await turn.result;
  if (result.status !== "completed") throw new Error(result.error?.message ?? `The turn was ${result.status}.`);
  return result;
}

try {
  for (const engine of [claude, codex]) {
    const ready = await engine.availability();
    if (!ready.ready) throw new Error(ready.message);
  }

  // 1. Structured output: the reply is parsed into result.output.
  const first = await claude.startThread({ cwd, model: "haiku", effort: "low", access: "read-only" });
  const findings = await finish(
    first.run("List up to three small problems in this project's README.", {
      outputSchema: {
        type: "object",
        properties: {
          problems: {
            type: "array",
            items: {
              type: "object",
              properties: { summary: { type: "string" }, line: { type: "number" } },
              required: ["summary"],
            },
          },
        },
        required: ["problems"],
      },
    }),
    false,
  );

  // output is undefined when the reply wasn't valid JSON, so check its shape.
  const problems = (findings.output as { problems?: unknown } | undefined)?.problems;
  if (!Array.isArray(problems)) throw new Error("Claude's reply didn't match the schema.");

  if (problems.length === 0) {
    console.log("Claude found no problems, so there's nothing to hand off.");
  } else {
    const summary = (problems[0] as { summary?: unknown } | null)?.summary;
    if (typeof summary !== "string") throw new Error("Claude's first problem has no summary.");
    console.log("Claude found:", JSON.stringify(problems, null, 2));

    // 2. Handoff: export the conversation and seed a thread on the other runtime.
    const transcript = await first.export();
    const second = await codex.startThread({ cwd, effort: "low", access: "read-only", seed: transcript });
    await finish(second.run(`Say how you would fix this problem from the list above: ${summary}`), true);
    console.log();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await Promise.all([claude.close(), codex.close()]);
}
