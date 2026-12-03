// Start a task on one runtime and finish it on another. Claude reads the
// project and returns a structured list of findings; Codex picks up the same
// conversation and explains how it would fix the first one. Both are read-only.
//
//   node --import tsx examples/handoff.ts /path/to/project

import { createEngine } from "agent-engines";

const cwd = process.argv[2] ?? process.cwd();
const claude = createEngine("claude");
const codex = createEngine("codex");

for (const engine of [claude, codex]) {
  const ready = await engine.availability();
  if (!ready.ready) throw new Error(ready.message);
}

// 1. Structured output: the reply is parsed into result.output.
const first = await claude.startThread({ cwd, model: "haiku", effort: "low", access: "read-only" });
const findings = await first.run("List up to three small problems in this project's README.", {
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
}).result;

if (findings.status !== "completed") throw new Error(findings.error?.message ?? findings.status);
console.log("Claude found:", JSON.stringify(findings.output, null, 2));

// 2. Handoff: export the conversation and seed a thread on the other runtime.
const transcript = await first.export();
const second = await codex.startThread({ cwd, effort: "low", access: "read-only", seed: transcript });
const turn = second.run("Take the first problem from the list above and say how you would fix it.");
for await (const event of turn) {
  if (event.type === "text.delta") process.stdout.write(event.delta);
}
const result = await turn.result;
console.log(`\n${result.status}`);

await Promise.all([claude.close(), codex.close()]);
