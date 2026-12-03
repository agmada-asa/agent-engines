// A terminal chat with one agent. It streams the reply, shows tool calls and
// asks you in the terminal before the agent runs a command or edits a file.
//
//   node --import tsx examples/chat.ts claude /path/to/project
//   node --import tsx examples/chat.ts codex /path/to/project
//   node --import tsx examples/chat.ts opencode /path/to/project
//
// Type a message and press Enter. Ctrl+C stops the running turn; a second
// Ctrl+C, or an empty line, quits.

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { ACP_AGENTS, createEngine, type AgentRequest, type Engine, type Turn } from "agent-engines";

const [runtime = "claude", cwd = process.cwd()] = process.argv.slice(2);

function engineFor(name: string): Engine {
  if (name === "claude" || name === "codex") return createEngine(name);
  if (name in ACP_AGENTS) return createEngine("acp", ACP_AGENTS[name as keyof typeof ACP_AGENTS]);
  throw new Error(`Unknown runtime "${name}". Use claude, codex, ${Object.keys(ACP_AGENTS).join(", ")}.`);
}

const engine = engineFor(runtime);
const rl = createInterface({ input: stdin, output: stdout });

// Check sign-in before anything else, and say what to do if it isn't ready.
const ready = await engine.availability();
if (!ready.ready) {
  console.error(ready.message);
  await engine.close();
  process.exit(1);
}

const thread = await engine.startThread({ cwd, access: "ask" });
let running: Turn | undefined;

rl.on("SIGINT", () => {
  if (running) {
    void running.interrupt();
    return;
  }
  rl.close();
});

// Approvals and questions wait until respond() is called, so the turn pauses
// here until you answer.
async function answer(request: AgentRequest): Promise<void> {
  switch (request.kind) {
    case "approval": {
      const what = request.command ?? request.title;
      const reply = await rl.question(`\nAllow ${request.action}: ${what}? [y]es / [a]lways / [n]o `);
      const decision = reply.startsWith("a") ? "allow-session" : reply.startsWith("y") ? "allow" : "deny";
      await request.respond({ decision });
      break;
    }
    case "question": {
      const answers: Record<string, string[]> = {};
      for (const q of request.questions) {
        const choices = q.options.map((o, i) => `  ${i + 1}. ${o.label}`).join("\n");
        const reply = await rl.question(`\n${q.question}\n${choices}\n> `);
        const picked = q.options[Number(reply) - 1];
        answers[q.id] = [picked ? picked.label : reply];
      }
      await request.respond(answers);
      break;
    }
    case "elicitation":
      // An MCP server asking for input. This example doesn't handle forms.
      await request.respond({ action: "decline" });
      break;
  }
}

while (true) {
  const prompt = await rl.question("\n> ").catch(() => "");
  if (!prompt.trim()) break;

  running = thread.run(prompt);
  for await (const event of running) {
    switch (event.type) {
      case "text.delta":
        stdout.write(event.delta);
        break;
      case "tool.started":
        stdout.write(`\n[${event.tool.name}]\n`);
        break;
      case "request":
        await answer(event.request);
        break;
      default:
        // The event union grows in minor releases, so always keep a default.
        break;
    }
  }

  // turn.result never rejects: check status instead of using try/catch.
  const result = await running.result;
  running = undefined;
  if (result.status === "failed") console.error(`\n${result.error?.kind}: ${result.error?.message}`);
  if (result.status === "interrupted") console.error("\n(stopped)");
}

rl.close();
console.log(`Thread ${thread.id}. Resume it later with engine.resumeThread(id, { cwd }).`);
await engine.close();
