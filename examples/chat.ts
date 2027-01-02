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
import { ACP_AGENTS, createEngine, type AgentRequest, type ApprovalDecision, type ApprovalRequest, type Engine, type Turn } from "agent-engines";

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

function stopTurn(): void {
  asking?.abort();
  running?.interrupt().catch((error) => console.error(`\nCouldn't stop the turn: ${error}`));
}

// Ctrl+C during a turn stops it and drops any question it was waiting on.
// Ctrl+D also stops it, then quits.
rl.on("SIGINT", () => (running ? stopTurn() : rl.close()));
rl.on("close", () => {
  closed = true;
  stopTurn();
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

// The words that pick each decision, and its label in the prompt.
const choices: Array<[ApprovalDecision, string[], string]> = [
  ["allow", ["y", "yes"], "[y]es"],
  ["allow-session", ["a", "always"], "[a]lways"],
  ["deny", ["n", "no"], "[n]o"],
  ["cancel", ["c", "cancel"], "[c]ancel"],
];

// Text from the agent is shown with control characters escaped, so a title or
// diff can't move the cursor and overwrite what's being approved.
function printable(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// What an approval would allow, so it can be judged before answering: the
// command, the diff (or the tool's input when there's none), the host, the plan.
function details(request: ApprovalRequest): string {
  const lines = [request.title];
  if (request.command) lines.push(`$ ${request.command}${request.cwd ? `   (in ${request.cwd})` : ""}`);
  if (request.network) lines.push(`network: ${request.network.host}`);
  if (request.reason) lines.push(`why: ${request.reason}`);
  if (request.plan) lines.push(request.plan);
  for (const c of request.changes ?? []) lines.push(`${c.kind} ${c.path}${c.movedTo ? ` -> ${c.movedTo}` : ""}`, c.diff ?? "");
  if (!request.command && !request.changes && request.input !== undefined) lines.push(JSON.stringify(request.input, null, 2));
  return `${printable(lines.filter(Boolean).join("\n"))}\n`;
}

// Decisions to offer when the request doesn't list them. Only Codex's
// "always" is limited to what's shown: on Claude it also saves the rule
// suggestions Claude sends, which this example doesn't display, so it isn't offered.
const defaultDecisions: ApprovalDecision[] = runtime === "codex" ? ["allow", "allow-session", "deny"] : ["allow", "deny"];

// Approvals and questions wait until respond() is called, so the turn pauses
// here until you answer. One left unanswered is cancelled when the turn ends.
async function answer(request: AgentRequest): Promise<void> {
  switch (request.kind) {
    case "approval": {
      stdout.write(`\n${details(request)}`);
      // Offer only what this request allows (Codex says; otherwise the defaults above).
      const offered = choices.filter(([d]) => (request.decisions ?? defaultDecisions).includes(d));
      const prompt = `\nAllow ${request.action}: ${printable(request.command ?? request.title)}? ${offered.map(([, , label]) => label).join(" / ")} `;
      let decision: ApprovalDecision | undefined;
      while (!decision) {
        const reply = await ask(prompt);
        if (reply === undefined) return;
        decision = offered.find(([, words]) => words.includes(reply.trim().toLowerCase()))?.[0];
      }
      await request.respond({ decision });
      break;
    }
    case "question": {
      // This example reads answers in plain sight, so it won't take secrets.
      if (request.questions.some((q) => q.secret)) {
        stdout.write("\n(The agent asked for a secret; this example declines those.)\n");
        await request.respond({});
        break;
      }
      const answers: Record<string, string[]> = {};
      for (const q of request.questions) {
        const options = q.options.map((o, i) => `  ${i + 1}. ${o.label}`).join("\n");
        const reply = await ask(`\n${printable(`${q.question}\n${options}`)}\n> `);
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
    if (result.status === "failed") console.error(`\n${result.error?.kind}: ${result.error?.message}${result.error?.retryable ? " It may work if you send it again." : ""}`);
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
