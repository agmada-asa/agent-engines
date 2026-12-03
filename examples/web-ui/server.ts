// A small web UI for one agent: send messages from a browser page, watch the
// reply and tool calls stream in, and allow or deny each command and edit
// with buttons.
//
//   node --import tsx examples/web-ui/server.ts claude /path/to/project
//
// Then open http://localhost:3000. Uses only node:http, so it ports to any
// framework: one POST to send, one Server-Sent Events stream, one POST to answer.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { createEngine, type AgentEvent, type ApprovalDecision, type ApprovalRequest } from "agent-engines";

const [runtime = "claude", cwd = process.cwd()] = process.argv.slice(2);
if (runtime !== "claude" && runtime !== "codex") throw new Error("Use claude or codex.");
const port = Number(process.env.PORT ?? 3000);

// One engine for the life of the server, one thread for this demo. A real app
// keeps a thread per conversation and stores thread.id to resume it later.
const engine = createEngine(runtime);
const ready = await engine.availability();
if (!ready.ready) throw new Error(ready.message);
const thread = await engine.startThread({ cwd, access: "ask" });

const browsers = new Set<ServerResponse>();
const pending = new Map<string, ApprovalRequest>();

function broadcast(data: unknown): void {
  const line = `data: ${JSON.stringify(data)}\n\n`;
  for (const res of browsers) res.write(line);
}

// What the page needs from each event. Requests carry a respond() function
// and the runtime's raw message, so they're kept here and only described.
function forBrowser(event: AgentEvent): unknown {
  switch (event.type) {
    case "text.delta":
      return { type: "text", delta: event.delta };
    case "tool.started":
      return { type: "tool", name: event.tool.name, input: event.tool.input };
    case "file.changed":
      return { type: "files", paths: event.changes.map((c) => c.path) };
    case "request": {
      const r = event.request;
      if (r.kind === "approval") {
        pending.set(r.id, r);
        return { type: "approval", id: r.id, action: r.action, title: r.title, command: r.command };
      }
      // This page only shows approvals. Decline questions and MCP forms rather
      // than leave the turn waiting; see chat.ts for answering questions.
      void (r.kind === "question" ? r.respond({}) : r.respond({ action: "decline" }));
      return { type: "tool", name: `declined a ${r.kind}` };
    }
    case "request.resolved":
      pending.delete(event.requestId);
      return { type: "resolved", id: event.requestId };
    default:
      return undefined;
  }
}

async function send(text: string): Promise<void> {
  const turn = thread.run(text);
  for await (const event of turn) {
    const data = forBrowser(event);
    if (data) broadcast(data);
  }
  const result = await turn.result;
  broadcast({ type: "done", status: result.status, error: result.error?.message });
}

async function body(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || "{}");
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(await readFile(new URL("index.html", import.meta.url)));
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    browsers.add(res);
    req.on("close", () => browsers.delete(res));
    return;
  }

  if (req.method === "POST" && url.pathname === "/messages") {
    if (thread.activeTurn) {
      res.writeHead(409).end("A turn is already running.");
      return;
    }
    const { text } = await body(req);
    void send(String(text));
    res.writeHead(202).end();
    return;
  }

  // Answer an approval: { decision: "allow" | "allow-session" | "deny" }.
  const match = url.pathname.match(/^\/requests\/(.+)$/);
  if (req.method === "POST" && match) {
    const request = pending.get(decodeURIComponent(match[1]));
    if (!request) {
      res.writeHead(404).end("No such request.");
      return;
    }
    pending.delete(request.id);
    const { decision } = await body(req);
    await request.respond({ decision: decision as ApprovalDecision });
    res.writeHead(204).end();
    return;
  }

  res.writeHead(404).end();
  // Anyone who can reach this server can approve commands, so keep it local.
}).listen(port, "127.0.0.1", () => console.log(`Open http://localhost:${port}`));

process.on("SIGINT", async () => {
  await engine.close();
  process.exit(0);
});
