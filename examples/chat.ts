// A terminal chat with one agent. It streams the reply, shows tool calls, and
// asks you in the terminal whenever the runtime asks for an approval or has a
// question. What needs approval is the runtime's call: on Codex, "ask" still
// lets the agent edit files inside the workspace without asking.
//
//   node --import tsx examples/chat.ts claude /path/to/project
//   node --import tsx examples/chat.ts codex /path/to/project
//   node --import tsx examples/chat.ts opencode /path/to/project
//
// Type a message and press Enter. Ctrl+C stops the running turn; Ctrl+C when
// nothing is running, Ctrl+D, or an empty line quits.

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { ACP_AGENTS, createEngine, type AgentRequest, type ApprovalDecision, type Engine, type Turn } from "agent-engines";

const [runtime = "claude", cwd = process.cwd()] = process.argv.slice(2);

function engineFor(name: string): Engine {
  if (name === "claude" || name === "codex") return createEngine(name);
  if (name in ACP_AGENTS) return createEngine("acp", ACP_AGENTS[name as keyof typeof ACP_AGENTS]);
  throw new Error(`Unknown runtime "${name}". Use claude, codex, ${Object.keys(ACP_AGENTS).join(", ")}.`);
}

const engine = engineFor(runtime);
const rl = createInterface({ input: stdin, output: stdout });
let running: Turn | undefined;
let asking: AbortController | undefined;
let closed = false;

// Ctrl+C during a turn stops it and drops any question it was waiting on.
rl.on("SIGINT", () => {
  if (running) {
    asking?.abort();
    void running.interrupt();
  } else {
    rl.close();
  }
});
rl.on("close", () => {
  closed = true;
  asking?.abort();
});

async function ask(prompt: string): Promise<string | undefined> {
  if (closed) return undefined;
  asking = new AbortController();
  try {
    return await rl.question(prompt, { signal: asking.signal });
  } catch {
    return undefined; // Stopped with Ctrl+C or Ctrl+D.
  } finally {
    asking = undefined;
  }
}

const choices: Record<string, ApprovalDecision> = { y: "allow", yes: "allow", a: "allow-session", always: "allow-session", n: "deny", no: "deny" };

// Approvals and questions wait until respond() is called, so the turn pauses
// here until you answer. One left unanswered is cancelled when the turn ends.
async function answer(request: AgentRequest): Promise<void> {
  switch (request.kind) {
    case "approval": {
      let decision: ApprovalDecision | undefined;
      while (!decision) {
        const reply = await ask(`\nAllow ${request.action}: ${request.command ?? request.title}? [y]es / [a]lways / [n]o `);
        if (reply === undefined) return;
        decision = choices[reply.trim().toLowerCase()];
      }
      await request.respond({ decision });
      break;
    }
    case "question": {
      const answers: Record<string, string[]> = {};
      for (const q of request.questions) {
        const options = q.options.map((o, i) => `  ${i + 1}. ${o.label}`).join("\n");
        const reply = await ask(`\n${q.question}\n${options}\n> `);
        if (reply === undefined) return;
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

try {
  // Check sign-in before anything else, and say what to do if it isn't ready.
  const ready = await engine.availability();
  if (!ready.ready) throw new Error(ready.message);
  const thread = await engine.startThread({ cwd, access: "ask" });

  while (true) {
    const prompt = await ask("\n> ");
    if (!prompt?.trim()) break;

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
    if (closed) break;
  }

  console.log(`Thread ${thread.id}. Resume it later with engine.resumeThread(id, { cwd }).`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rl.close();
  await engine.close();
}
