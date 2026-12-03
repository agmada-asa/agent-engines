// A small web UI for one agent: send messages from a browser page, watch the
// reply and tool calls stream in, and allow or deny the approvals the runtime
// asks for, with buttons.
//
//   node --import tsx examples/web-ui/server.ts claude /path/to/project
//
// Then open the address it prints. Uses only node:http, so it ports to any
// framework: one POST to send, one Server-Sent Events stream, one POST to answer.
//
// Whoever can call this server can run the agent and approve its commands, so
// it listens on 127.0.0.1 only, checks Host and Origin (against DNS rebinding
// and other sites' pages), and wants a token that is printed once at start.

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createEngine, type AgentEvent, type ApprovalDecision, type ApprovalRequest } from "agent-engines";

const [runtime = "claude", cwd = process.cwd()] = process.argv.slice(2);
if (runtime !== "claude" && runtime !== "codex") throw new Error("Use claude or codex.");
const port = Number(process.env.PORT ?? 3000);
const token = randomBytes(16).toString("hex");
const origins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);

// One engine for the life of the server, one thread for this demo. A real app
// keeps a thread per conversation and stores thread.id to resume it later.
const engine = createEngine(runtime);
const ready = await engine.availability();
if (!ready.ready) throw new Error(ready.message);
const thread = await engine.startThread({ cwd, access: "ask" });

const browsers = new Set<ServerResponse>();
// Approvals waiting on the person, kept so a reloaded page can show them again.
const pending = new Map<string, { request: ApprovalRequest; shown: unknown }>();
let busy = false;

function sendTo(res: ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcast(data: unknown): void {
  for (const res of browsers) sendTo(res, data);
}

// What the page needs to decide on an approval. Requests also carry respond()
// and the runtime's raw message, which stay on the server.
function describe(r: ApprovalRequest): unknown {
  // The decisions this request allows (Codex says). Otherwise allow or deny,
  // plus "always" on Codex only: on Claude it also saves the rule suggestions
  // Claude sends, which this page doesn't show.
  // Cancel is left out unless it's the only one, so a request always has a button.
  const offered = r.decisions ?? (runtime === "codex" ? ["allow", "allow-session", "deny"] : ["allow", "deny"]);
  const withoutCancel = offered.filter((d) => d !== "cancel");
  const decisions = withoutCancel.length ? withoutCancel : offered;
  return {
    type: "approval",
    id: r.id,
    action: r.action,
    title: r.title,
    command: r.command,
    cwd: r.cwd,
    reason: r.reason,
    network: r.network?.host,
    plan: r.plan,
    changes: r.changes?.map((c) => ({ path: c.path, movedTo: c.movedTo, kind: c.kind, diff: c.diff })),
    // Claude's file edits come with the tool's input (path and new text) rather than a diff.
    input: r.changes || r.command ? undefined : r.input,
    decisions,
  };
}

function forBrowser(event: AgentEvent): unknown {
  switch (event.type) {
    case "text.delta":
      return { type: "text", delta: event.delta };
    case "tool.started":
      return { type: "tool", name: event.tool.name };
    case "file.changed":
      return { type: "files", paths: event.changes.map((c) => c.path) };
    case "request": {
      const r = event.request;
      if (r.kind === "approval") {
        const shown = describe(r);
        pending.set(r.id, { request: r, shown });
        return shown;
      }
      // This page only handles approvals. Decline questions and MCP forms
      // rather than leave the turn waiting; chat.ts shows how to answer them.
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

async function runTurn(text: string): Promise<void> {
  try {
    const turn = thread.run(text);
    for await (const event of turn) {
      const data = forBrowser(event);
      if (data) broadcast(data);
    }
    const result = await turn.result;
    broadcast({ type: "done", status: result.status, error: result.error?.message });
  } catch (error) {
    broadcast({ type: "done", status: "failed", error: error instanceof Error ? error.message : String(error) });
  } finally {
    // An unanswered request is cancelled when its turn ends.
    for (const id of pending.keys()) broadcast({ type: "resolved", id });
    pending.clear();
    busy = false;
  }
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Reads the whole body, keeping at most 64 kB, so the reply is always sent on
// an intact connection, whatever the client sent.
function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const type = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 64_000) chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (type !== "application/json") return reject(new HttpError(415, "Send JSON."));
      if (size > 64_000) return reject(new HttpError(413, "Too large."));
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body && typeof body === "object" && !Array.isArray(body)) return resolve(body);
      } catch {}
      reject(new HttpError(400, "Send a JSON object."));
    });
  });
}

function allowed(req: IncomingMessage, url: URL): boolean {
  if (!origins.has(`http://${req.headers.host}`)) return false;
  if (req.headers.origin && !origins.has(req.headers.origin)) return false;
  if (url.pathname === "/") return true; // The page itself holds no secrets.
  return (req.headers["x-token"] ?? url.searchParams.get("token")) === token;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!allowed(req, url)) throw new HttpError(403, "Forbidden.");

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(await readFile(new URL("index.html", import.meta.url)));
    return;
  }

  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders();
    browsers.add(res);
    req.on("close", () => browsers.delete(res));
    // Everything still waiting, so a page that reconnects shows exactly these.
    sendTo(res, { type: "pending", approvals: [...pending.values()].map((p) => p.shown) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/messages") {
    // Claim the thread before awaiting the body, so two requests can't both start a turn.
    if (busy) throw new HttpError(409, "A turn is already running.");
    busy = true;
    let text: unknown;
    try {
      text = (await jsonBody(req)).text;
      if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "Send { text }.");
    } catch (error) {
      busy = false;
      throw error;
    }
    void runTurn(text);
    res.writeHead(202).end();
    return;
  }

  // Answer an approval: { decision: "allow" | "allow-session" | "deny" }.
  const match = url.pathname.match(/^\/requests\/(.+)$/);
  if (req.method === "POST" && match) {
    const { decision } = await jsonBody(req);
    const entry = pending.get(decodeURIComponent(match[1]));
    if (!entry) throw new HttpError(404, "No such request.");
    const offered = (entry.shown as { decisions: string[] }).decisions;
    if (typeof decision !== "string" || !offered.includes(decision)) throw new HttpError(400, `Use one of ${offered.join(", ")}.`);
    pending.delete(entry.request.id);
    await entry.request.respond({ decision: decision as ApprovalDecision });
    // Not every runtime sends request.resolved, so tell every open page here.
    broadcast({ type: "resolved", id: entry.request.id });
    res.writeHead(204).end();
    return;
  }

  throw new HttpError(404, "Not found.");
}

createServer((req, res) => {
  handle(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    if (!res.headersSent) res.writeHead(status, { "content-type": "text/plain" });
    res.end(error instanceof Error ? error.message : "Error.");
  });
}).listen(port, "127.0.0.1", () => console.log(`Open http://localhost:${port}/#${token}`));

process.on("SIGINT", async () => {
  await engine.close();
  process.exit(0);
});
