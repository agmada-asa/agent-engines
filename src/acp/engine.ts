/**
 * @file An engine for any agent that speaks the Agent Client Protocol (ACP):
 * OpenCode, Gemini CLI and others. One agent child per engine, shared by every
 * thread; a thread is an ACP session, a turn is one `session/prompt`.
 *
 * What an agent can do varies, so `capabilities()` reads the agent's own
 * `initialize` answer. ACP has no steering, so `Turn.steer` always refuses.
 * Approvals arrive as `session/request_permission` and surface as `request`
 * events, answered automatically where the thread's access level decides. Some
 * agents ask multiple-choice questions the same way; those always reach the caller.
 */

import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { AgentEngineError, RuntimeConnectionError, SteerRejectedError, UnsupportedFeatureError, turnError, turnFailure } from "../errors.ts";
import { isTextMedia, localFileSearch, readFileInput } from "../files.ts";
import { seedPreamble } from "../handoff.ts";
import { reviewPrompt } from "../review.ts";
import { acpRuntimeVersion, acpUpdateRuntime, type AcpUpdater } from "../runtime-updates.ts";
import { OpenDeadline, costliest, endWithin, goneBy, keepsProcess, optionChanged, optionKeys, stillHeld, stopSettings } from "../lifecycle.ts";
import { TurnHandle, closeThreads, emitTo, inputParts, prefixInput } from "../turn.ts";
import type {
  AgentEvent,
  AgentRequest,
  Availability,
  Capabilities,
  ChangePlan,
  CommandInfo,
  ContextUsage,
  EffectiveConfig,
  Engine,
  EngineEvent,
  FileMatch,
  ForkOptions,
  Goal,
  HistoryTurn,
  InterruptOptions,
  LastTurn,
  ListThreadsOptions,
  LoginFlow,
  McpChangeResult,
  McpResourceContent,
  McpServer,
  McpServerState,
  ModelInfo,
  RuntimeCheckOptions,
  RuntimeUpdateOptions,
  RuntimeUpdateResult,
  RuntimeVersionStatus,
  PendingWork,
  PluginInfo,
  PortableTranscript,
  RealtimeSession,
  ReviewTarget,
  RewindResult,
  TaskInfo,
  Thread,
  ThreadHistory,
  ThreadMode,
  ThreadOptions,
  ThreadSetting,
  ThreadSummary,
  TokenUsage,
  TranscriptEntry,
  Turn,
  TurnError,
  TurnInput,
  TurnOptions,
  TurnResult,
  UsageReport,
} from "../types.ts";
import { addUsage } from "../usage.ts";
import { ACP_PROTOCOL_VERSION, AcpClient, AcpRpcError, type SpawnAcpProcess } from "./client.ts";
import { AcpNormalizer, acpSettings, acpUsage, isQuotaError, namesNoOperation } from "./normalize.ts";

type Json = Record<string, any>;

/** ACP agents this library knows how to start. Any other is `{ command, args }`. */
export const ACP_AGENTS = {
  opencode: { name: "OpenCode", command: "opencode", args: ["acp"], updater: "opencode" },
  antigravity: { name: "Antigravity", command: "agy", args: ["acp"], updater: "antigravity" },
  gemini: { name: "Gemini CLI", command: "gemini", args: ["--acp"] },
} as const;

/** Engine-wide settings for an ACP agent. */
export interface AcpEngineOptions {
  /** The agent's executable, e.g. `opencode`. */
  command: string;
  /** Arguments that start it in ACP mode, e.g. `["acp"]`. */
  args?: readonly string[];
  /** The agent's name for messages; defaults to the one it reports, else the command. */
  name?: string;
  /** Working directory of the agent process; defaults to the home directory. Threads set their own. */
  cwd?: string;
  /** Environment for the agent; defaults to the current one. */
  env?: Readonly<Record<string, string | undefined>>;
  /** An `agent`-type auth method to use when a session needs sign-in. */
  authMethod?: string;
  /** Requests other than prompts time out after this long. */
  requestTimeoutMs?: number;
  /** Client name the agent records. */
  clientName?: string;
  /**
   * The agent's own updater, which `runtimeVersion` and `updateRuntime` drive:
   * `opencode` (`opencode upgrade`) or `antigravity` (`agy update`). Without one they
   * only say whether the command is there.
   */
  updater?: AcpUpdater;
  /** Injectable process factory for tests. */
  spawnProcess?: SpawnAcpProcess;
}

/** The `initialize` answer, as far as this engine reads it. */
interface AcpInit {
  protocolVersion: number;
  agentCapabilities?: Json;
  authMethods?: Json[];
  agentInfo?: { name?: string; title?: string; version?: string };
}

/** Thread MCP servers in ACP's shape. In-process SDK servers cannot cross a process boundary. */
function acpMcpServers(servers: Record<string, McpServer> | undefined, http: boolean): Json[] {
  return Object.entries(servers ?? {}).map(([name, server]) => {
    if (server.type === "sdk") throw new AgentEngineError(`MCP server ${name} is an in-process Claude SDK server; ACP agents need a command or URL.`);
    if (server.type === "http") {
      if (!http) throw new AgentEngineError(`This ACP agent does not take HTTP MCP servers (${name}).`);
      return { type: "http", name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([key, value]) => ({ name: key, value })) };
    }
    if (server.cwd) throw new AgentEngineError(`ACP cannot set a working directory for MCP server ${name}; wrap the command instead.`);
    return { name, command: server.command, args: server.args ?? [], env: Object.entries(server.env ?? {}).map(([key, value]) => ({ name: key, value })) };
  });
}

/** A config option's choices, flattened out of any groups. */
function optionValues(option: Json | undefined): Array<{ value: string; name: string; description?: string }> {
  const options: Json[] = Array.isArray(option?.options) ? option.options : [];
  return options.flatMap((entry) => (Array.isArray(entry.options) ? entry.options : [entry])).map((entry: Json) => ({
    value: String(entry.value),
    name: String(entry.name ?? entry.value),
    ...(entry.description ? { description: String(entry.description) } : {}),
  }));
}

/** The config option in one category (`model`, `mode`, `thought_level`). */
function optionIn(options: readonly Json[], category: string): Json | undefined {
  return options.find((option) => option?.category === category);
}

/** A mode ID for a neutral mode: one called plan for `plan`; the session's first mode for `default`. */
function modeId(modes: Json | undefined, options: readonly Json[], mode: ThreadMode, initial: string | undefined): string | undefined {
  const candidates = [
    ...(Array.isArray(modes?.availableModes) ? modes.availableModes.map((entry: Json) => ({ id: String(entry.id), name: String(entry.name ?? entry.id) })) : []),
    ...optionValues(optionIn(options, "mode")).map((entry) => ({ id: entry.value, name: entry.name })),
  ];
  if (mode === "plan") return candidates.find((entry) => /plan/iu.test(entry.id) || /plan/iu.test(entry.name))?.id;
  return initial ?? candidates[0]?.id;
}

/** ACP has one stop, for the turn and all the agent runs for it. What that reaches is the agent's choice. */
const STOP_SCOPES = ["work"] as const;

/** Longest between two looks at whether a silent agent has said something. */
const LISTEN_MS = 50;

/** An agent through ACP. */
export class AcpEngine implements Engine {
  readonly provider = "acp" as const;
  private client?: Promise<AcpClient>;
  /** The newest agent process, whether or not it has finished starting. */
  private newest?: AcpClient;
  /** Settles when the last agent process is gone, so the next one doesn't share its sessions with it. */
  private leaving?: Promise<void>;
  private init?: AcpInit;
  private readonly threads = new Set<AcpThread>();
  /** How many sessions are being opened. */
  private openings = 0;
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly seenModes = new Set<ThreadMode>(["default"]);
  private probed?: Promise<{ models: ModelInfo[]; commands: CommandInfo[] }>;
  private closed = false;

  constructor(readonly options: AcpEngineOptions) {
    if (!options?.command) throw new AgentEngineError("An ACP engine needs the agent's command, e.g. { command: \"opencode\", args: [\"acp\"] }.");
  }

  /** The agent's name, for messages. */
  get name(): string {
    return this.options.name ?? this.init?.agentInfo?.title ?? this.init?.agentInfo?.name ?? this.options.command;
  }

  /** @internal The agent's capabilities from `initialize`. */
  get agentCapabilities(): Json {
    return this.init?.agentCapabilities ?? {};
  }

  async availability(): Promise<Availability> {
    try {
      await this.connection();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/ENOENT/u.test(message) || ((error as Error)?.cause as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { provider: "acp", ready: false, reason: "missing-executable", message: `${this.name} is not installed (${this.options.command} was not found).` };
      }
      return { provider: "acp", ready: false, reason: "probe-failed", message: `${this.name} did not start: ${message}` };
    }
    const version = this.init?.agentInfo?.version;
    return { provider: "acp", ready: true, reason: "ready", message: `${this.name} is ready.`, ...(version ? { version } : {}) };
  }

  async capabilities(): Promise<Capabilities> {
    await this.connection();
    const agent = this.agentCapabilities;
    const sessions = record(agent.sessionCapabilities) ?? {};
    const prompt = record(agent.promptCapabilities) ?? {};
    return {
      provider: "acp",
      steer: false,
      steerReceipts: false,
      stopScopes: [...STOP_SCOPES],
      compact: false,
      fork: sessions.fork != null,
      rewind: false,
      rewindFiles: false,
      history: sessions.list != null && agent.loadSession === true,
      rename: false,
      archive: false,
      access: ["full", "accept-edits", "ask", "read-only"],
      modes: [...this.seenModes],
      structuredOutput: false,
      contextUsage: true,
      images: prompt.image === true,
      files: prompt.embeddedContext === true ? "content" : "paths",
      goals: false,
      review: "prompt",
      shell: false,
      listTasks: false,
      stopTask: false,
      pendingWork: false,
      mcp: { setServers: false, reconnect: false, toggle: false, login: false, readResource: false },
      runtimeUpdate: Boolean(this.options.updater),
      login: false,
      logout: record(agent.auth)?.logout != null,
      hookEvents: false,
      hookCallbacks: false,
      limits: [],
      handoff: "prompt",
      prewarmThreads: false,
      fileSearch: "local",
      agents: false,
      skills: { reload: false, toggle: false },
      plugins: { list: false, install: false, reload: false },
      config: false,
      realtime: false,
      settings: true,
      promptSuggestions: false,
      liveOutput: { commandOutput: false, diff: false, planProposal: false },
    };
  }

  /** The agent's models, read from a session's model option. Opens a session in a temporary folder when no thread is open. */
  async models(): Promise<ModelInfo[]> {
    return (await this.probe()).models;
  }

  /** Whether the agent's command is there, without starting it. A version shows only once it has started and said. */
  runtimeVersion(options: RuntimeCheckOptions = {}): Promise<RuntimeVersionStatus> {
    return acpRuntimeVersion(this.name, this.options.command, this.init?.agentInfo?.version, { ...options, env: this.options.env, updater: this.options.updater });
  }

  /** Runs the agent's own updater, for an engine with an `updater`. The running agent keeps its process; a new engine starts the new version. */
  async updateRuntime(options: RuntimeUpdateOptions = {}): Promise<RuntimeUpdateResult> {
    if (!this.options.updater) throw new UnsupportedFeatureError("update its runtime", this.name, `update ${this.options.command} the way you installed it`);
    return acpUpdateRuntime(this.options.updater, this.options.command, { ...options, env: this.options.env });
  }

  async usage(): Promise<UsageReport> {
    return { provider: "acp", checkedAt: new Date(), available: false, windows: [] };
  }

  async commands(_options: { cwd?: string } = {}): Promise<CommandInfo[]> {
    return (await this.probe()).commands;
  }

  async startThread(options: ThreadOptions): Promise<Thread> {
    const thread = new AcpThread(this, options);
    await thread.open();
    this.threads.add(thread);
    return thread;
  }

  async resumeThread(threadId: string, options: ThreadOptions): Promise<Thread> {
    const thread = new AcpThread(this, options, threadId);
    await thread.open();
    this.threads.add(thread);
    return thread;
  }

  async forkThread(threadId: string, options: ForkOptions): Promise<Thread> {
    await this.connection();
    if (record(this.agentCapabilities.sessionCapabilities)?.fork == null) throw new UnsupportedFeatureError("fork sessions", this.name);
    if (options.throughTurnId) throw new UnsupportedFeatureError("fork part of a session", this.name, "ACP forks the whole session");
    const thread = new AcpThread(this, options);
    await thread.open({ forkOf: threadId });
    this.threads.add(thread);
    return thread;
  }

  async deleteThread(threadId: string, _options: { cwd: string }): Promise<void> {
    const client = await this.connection();
    if (record(this.agentCapabilities.sessionCapabilities)?.delete == null) throw new UnsupportedFeatureError("delete sessions", this.name);
    const owner = [...this.threads].find((thread) => thread.id === threadId);
    await owner?.close();
    await client.request("session/delete", { sessionId: threadId }).catch((error: unknown) => {
      if (!(error instanceof AcpRpcError) || error.code !== -32002) throw error;
    });
  }

  async listThreads(options: ListThreadsOptions = {}): Promise<ThreadSummary[]> {
    const client = await this.connection();
    if (record(this.agentCapabilities.sessionCapabilities)?.list == null) throw new UnsupportedFeatureError("list sessions", this.name);
    if (options.archived) return [];
    const limit = options.limit ?? 50;
    const search = options.search?.toLowerCase();
    const threads: ThreadSummary[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20 && threads.length < limit; page += 1) {
      const response: Json = await client.request<Json>("session/list", { ...(options.cwd ? { cwd: options.cwd } : {}), ...(cursor ? { cursor } : {}) });
      for (const session of Array.isArray(response.sessions) ? response.sessions : []) {
        const summary: ThreadSummary = {
          id: String(session.sessionId),
          provider: "acp",
          ...(session.cwd ? { cwd: String(session.cwd) } : {}),
          ...(session.title ? { title: String(session.title) } : {}),
          ...(session.updatedAt ? { updatedAt: new Date(session.updatedAt) } : {}),
        };
        if (!search || summary.title?.toLowerCase().includes(search)) threads.push(summary);
      }
      cursor = typeof response.nextCursor === "string" ? response.nextCursor : null;
      if (!cursor) break;
    }
    return threads.slice(0, limit);
  }

  /** Replays a saved session through `session/load` to read its turns. */
  async readThread(threadId: string, options: { cwd: string }): Promise<ThreadHistory> {
    const open = [...this.threads].find((thread) => thread.id === threadId);
    if (open) return { id: threadId, provider: "acp", cwd: options.cwd, ...(open.title ? { title: open.title } : {}), turns: await open.history() };
    await this.connection();
    if (this.agentCapabilities.loadSession !== true) throw new UnsupportedFeatureError("read a saved session back", this.name);
    const thread = new AcpThread(this, { cwd: options.cwd }, threadId);
    try {
      await thread.open({ preferLoad: true });
      return { id: threadId, provider: "acp", cwd: options.cwd, ...(thread.title ? { title: thread.title } : {}), turns: await thread.history() };
    } finally {
      await thread.close();
    }
  }

  async renameThread(): Promise<void> {
    throw new UnsupportedFeatureError("rename sessions", this.name);
  }

  async archiveThread(): Promise<void> {
    throw new UnsupportedFeatureError("archive sessions", this.name);
  }

  async unarchiveThread(): Promise<void> {
    throw new UnsupportedFeatureError("archive sessions", this.name);
  }

  async login(): Promise<LoginFlow> {
    throw new UnsupportedFeatureError("start a sign-in", this.name, `sign in with ${this.options.command} itself`);
  }

  async logout(): Promise<void> {
    const client = await this.connection();
    if (record(this.agentCapabilities.auth)?.logout == null) throw new UnsupportedFeatureError("sign out", this.name);
    await client.request("logout", {});
  }

  async prewarm(): Promise<void> {
    await this.connection();
  }

  async searchFiles(query: string, options: { cwd: string; limit?: number }): Promise<FileMatch[]> {
    return localFileSearch(query, options.cwd, options.limit);
  }

  async config(): Promise<EffectiveConfig> {
    throw new UnsupportedFeatureError("report its settings", this.name);
  }

  async plugins(): Promise<PluginInfo[]> {
    throw new UnsupportedFeatureError("list plugins", this.name);
  }

  async installPlugin(): Promise<void> {
    throw new UnsupportedFeatureError("install plugins", this.name);
  }

  async uninstallPlugin(): Promise<void> {
    throw new UnsupportedFeatureError("uninstall plugins", this.name);
  }

  async setSkillEnabled(): Promise<void> {
    throw new UnsupportedFeatureError("turn skills on or off", this.name);
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    await closeThreads(this.threads);
    // Also stops one that is still starting, which could otherwise take a whole request timeout to give up.
    await this.newest?.close();
    const client = await this.client?.catch(() => undefined);
    await client?.close();
    this.client = undefined;
  }

  /** @internal */
  forget(thread: AcpThread): void {
    this.threads.delete(thread);
  }

  /** @internal Notes a mode a session offers, for `capabilities().modes`. */
  sawMode(mode: ThreadMode): void {
    this.seenModes.add(mode);
  }

  /** @internal The agent connection, started on first use and again after the agent exits. */
  connection(): Promise<AcpClient> {
    if (this.closed) return Promise.reject(new AgentEngineError(`This ${this.name} engine is closed.`));
    if (!this.client) {
      const connecting = this.connect();
      this.client = connecting;
      connecting.catch(() => {
        if (this.client === connecting) this.client = undefined;
      });
    }
    return this.client;
  }

  /** @internal Signs in with the configured method after the agent said a session needs it. */
  async authenticate(client: AcpClient): Promise<boolean> {
    const method = this.options.authMethod ?? (this.init?.authMethods ?? []).find((entry) => !entry.type || entry.type === "agent")?.id;
    if (!method) return false;
    await client.request("authenticate", { methodId: method }, { timeoutMs: 0 });
    return true;
  }

  /** @internal Counts a session being opened, until the returned function is called. */
  startOpening(): () => void {
    this.openings += 1;
    return () => void (this.openings -= 1);
  }

  /**
   * @internal Whether the agent has to stay although it won't stop a turn of `thread`'s: it's still
   * responding, and another thread is busy on it. ACP has no ping, so anything the agent sends counts.
   */
  async neededBeyond(thread: AcpThread, client: AcpClient): Promise<boolean> {
    if (!this.openings && ![...this.threads].some((other) => other !== thread && other.activeTurn)) return false;
    const before = client.messages;
    if (record(this.agentCapabilities.sessionCapabilities)?.list != null) void client.request("session/list", {}).catch(() => undefined);
    let listening = true;
    const answers = (async () => {
      while (listening && client.messages === before) await new Promise((resolve) => setTimeout(resolve, LISTEN_MS));
      return listening;
    })();
    const needed = await keepsProcess(Promise.resolve(true), answers);
    listening = false;
    return needed;
  }

  private async connect(): Promise<AcpClient> {
    await this.leaving;
    if (this.closed) throw new AgentEngineError(`This ${this.name} engine is closed.`);
    const client = AcpClient.connect({
      command: this.options.command,
      args: this.options.args ?? [],
      cwd: this.options.cwd ?? homedir(),
      env: { ...(this.options.env ?? process.env) } as NodeJS.ProcessEnv,
      ...(this.options.requestTimeoutMs ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      onRequest: (method, params) => this.agentRequest(method, params),
    });
    this.newest = client;
    client.onNotification((method, params) => {
      if (method !== "session/update") return;
      const sessionId = record(params)?.sessionId;
      for (const thread of this.threads) if (thread.id === sessionId) thread.update(record(record(params)?.update) ?? {});
      for (const pending of this.loading) if (pending.id === sessionId) pending.update(record(record(params)?.update) ?? {});
    });
    client.onClose((error) => {
      this.client = undefined;
      const leaving = goneBy(client.exited).then(() => {
        if (this.leaving === leaving) this.leaving = undefined;
      });
      this.leaving = leaving;
      for (const thread of this.threads) thread.lost(error);
    });
    let init: AcpInit;
    try {
      init = await client.request<AcpInit>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {}, url: {} },
          session: { notices: {}, configOptions: { boolean: {} } },
        },
        clientInfo: { name: this.options.clientName ?? "agent-engines", version: "0.4.0" },
      });
    } catch (error) {
      await client.close();
      throw error;
    }
    if (init?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      await client.close();
      throw new AgentEngineError(`${this.name} speaks ACP version ${String(init?.protocolVersion)}; this library speaks ${ACP_PROTOCOL_VERSION}.`);
    }
    this.init = init;
    return client;
  }

  /** Threads that are not registered yet but are loading, so replayed updates reach them. */
  private readonly loading = new Set<AcpThread>();

  /** @internal */
  startLoading(thread: AcpThread): () => void {
    this.loading.add(thread);
    return () => this.loading.delete(thread);
  }

  /** Requests the agent sends: permission and elicitation go to their thread; file and terminal requests were not offered. */
  private async agentRequest(method: string, params: unknown): Promise<unknown> {
    const p = record(params) ?? {};
    const thread = [...this.threads, ...this.loading].find((candidate) => candidate.id === p.sessionId) ?? (method === "elicitation/create" ? [...this.threads][0] : undefined);
    if (method === "session/request_permission") {
      if (!thread) return { outcome: { outcome: "cancelled" } };
      return thread.permission(p);
    }
    if (method === "elicitation/create") {
      if (!thread) return { action: "cancel" };
      return thread.elicitation(p);
    }
    throw new AcpRpcError(method, -32601, `${method} is not offered by this client.`);
  }

  /** Models and commands, from an open thread or a session opened in a temporary folder once. */
  private probe(): Promise<{ models: ModelInfo[]; commands: CommandInfo[] }> {
    const open = [...this.threads][0];
    if (open) return Promise.resolve({ models: open.models(), commands: open.commands() });
    if (!this.probed) {
      this.probed = (async () => {
        const thread = new AcpThread(this, { cwd: tmpdir() });
        try {
          await thread.open();
          // Commands arrive just after the session opens.
          await new Promise((resolve) => setTimeout(resolve, 250));
          return { models: thread.models(), commands: thread.commands() };
        } finally {
          await thread.close();
        }
      })();
      this.probed.catch(() => (this.probed = undefined));
    }
    return this.probed;
  }
}

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

/**
 * The question a permission request asks, or undefined if it is an approval.
 * ACP has no question request, so agents such as Antigravity put the answers in
 * the options of `session/request_permission`. The shape is all there is to go on:
 * - two or more options, all `allow_once`, so a kind cannot tell them apart and
 *   there is no way to refuse;
 * - a title to ask, and nothing naming an operation: no tool kind, input, name,
 *   locations or content, either here or in what the agent announced of this call
 *   (a request may send only the fields that changed).
 * Anything else stays an approval, as it always was.
 */
function questionAsked(call: Json, announced: Json | undefined, options: readonly Json[]): string | undefined {
  if (options.length < 2 || options.some((option) => option.kind !== "allow_once")) return undefined;
  if (!namesNoOperation(call) || (announced && !namesNoOperation(announced))) return undefined;
  const title = call.title ?? announced?.title;
  return typeof title === "string" && title.trim() ? title : undefined;
}

/** How a question's answer goes back to the agent. */
interface QuestionAnswers {
  choose(optionId: string, label: string): void;
  decline(): void;
  /** Delivers words that are no one option; undefined when there is no turn to deliver them in. */
  say?: (words: string) => void;
}

/**
 * A permission request that asks a question, as a question. The protocol can only
 * answer with one option or none: exactly one label chooses that option, and
 * anything else, free text or several labels, is delivered in the agent's words.
 */
function optionQuestion(id: string, question: string, options: readonly Json[], raw: unknown, answers: QuestionAnswers): AgentRequest {
  // Answers come back by label, so two options with one name must not share a label.
  const optionIds = new Map<string, string>();
  const names = new Set(options.map((option) => String(option.name ?? option.optionId)));
  for (const option of options) {
    const name = String(option.name ?? option.optionId);
    let label = name;
    if (optionIds.has(label)) {
      const base = `${name} (${option.optionId})`;
      label = base;
      let suffix = 2;
      while (optionIds.has(label) || names.has(label)) label = `${base} (${suffix++})`;
    }
    optionIds.set(label, String(option.optionId));
  }
  const labels = [...optionIds.keys()];
  return {
    kind: "question",
    id,
    questions: [{ id, header: "", question, options: labels.map((label) => ({ label, description: "" })), multiSelect: answers.say !== undefined, allowOther: answers.say !== undefined, secret: false }],
    raw,
    respond: async (given) => {
      if (!Object.keys(given).length) return answers.decline();
      const chosen = given[id] ?? [];
      const optionId = chosen.length === 1 ? optionIds.get(chosen[0]!) : undefined;
      if (optionId !== undefined) return answers.choose(optionId, chosen[0]!);
      const words = chosen.join(", ").trim();
      // Never guess: the request stays open for an answer that says something.
      if (!words || !answers.say) throw new AgentEngineError(`Answer "${question}" with one of: ${labels.join(", ")}${answers.say ? ", or your own words" : ""}.`);
      answers.say(words);
    },
  };
}

/** How `open` reaches the session. */
interface OpenSource {
  forkOf?: string;
  preferLoad?: boolean;
}

/** One try at opening a session. `late` once it's over, so whatever still arrives for it is nobody's. */
interface OpenAttempt {
  late: boolean;
  deadline: OpenDeadline;
}

/** Updates that are a turn's own output. */
const TURN_OUTPUT = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/** How a turn ends. */
interface Outcome {
  status: TurnResult["status"];
  usage?: TokenUsage;
  error?: TurnError;
}

/** One ACP session. */
class AcpThread implements Thread {
  readonly provider = "acp" as const;
  id: string;
  private normalizer: AcpNormalizer;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly pendingRequests = new Set<() => void>();
  private current?: TurnHandle;
  private last?: LastTurn;
  private loadedOn?: AcpClient;
  private modes?: Json;
  private initialMode?: string;
  private replaying = false;
  private closed = false;
  private seedPending: boolean;
  private access: ThreadOptions["access"];
  /** Words to send as the running turn's next prompt, once the current one has stopped. */
  private followUp?: string;
  /** Whether the caller interrupted the running turn. */
  private interrupting = false;
  /** The session being reopened, shared by every call that needs it. */
  private opening?: Promise<void>;
  /** The try at opening under way. */
  private attempt?: OpenAttempt;
  /** How a turn being ended by force ends, if the agent goes meanwhile. */
  private forced?: { turn: TurnHandle; outcome: Outcome };
  /** A turn that ended here by force while the agent carries on with it. Until the agent answers it, nothing else can run. */
  private stuck?: TurnHandle;
  /** What the app last asked for, which the session is reopened with. */
  private readonly chosen: Pick<ThreadOptions, "model" | "effort" | "mode">;
  /** The options as they were when the thread opened, for `planChange`. */
  private readonly openedWith: ReturnType<typeof optionKeys>;

  constructor(
    private readonly engine: AcpEngine,
    private readonly options: ThreadOptions,
    resumeId?: string,
  ) {
    if (!isAbsolute(options.cwd)) throw new AgentEngineError("A thread needs an absolute cwd.");
    if (options.serviceTier !== undefined) throw new UnsupportedFeatureError("select a service tier", engine.name);
    if (options.outputSchema) throw new UnsupportedFeatureError("return structured output", engine.name);
    if (options.limits && Object.values(options.limits).some((value) => value !== undefined)) throw new UnsupportedFeatureError("enforce turn limits", engine.name);
    if (options.agents && Object.keys(options.agents).length) throw new UnsupportedFeatureError("take custom subagents", engine.name);
    this.stopSettings();
    this.openedWith = optionKeys(options);
    this.chosen = { model: options.model, effort: options.effort, mode: options.mode };
    this.id = resumeId ?? "";
    this.normalizer = new AcpNormalizer(this.id);
    this.seedPending = !resumeId && Boolean(options.seed?.turns.length);
    this.access = options.access;
  }

  get activeTurn(): Turn | undefined {
    return this.current && !this.current.done ? this.current : undefined;
  }

  /** The session's title, when the agent gave one. */
  get title(): string | undefined {
    return this.normalizer.title;
  }

  private stopSettings(options?: InterruptOptions): Required<InterruptOptions> {
    return stopSettings(this.options.interrupt, options, { name: this.engine.name, scopes: STOP_SCOPES });
  }

  /** Opens a new session, or resumes, loads or forks a saved one, in the time it may take. */
  async open(source: OpenSource = {}): Promise<void> {
    const attempt: OpenAttempt = { late: false, deadline: new OpenDeadline(this.options.openTimeoutMs, this.engine.name) };
    this.attempt = attempt;
    const opened = this.engine.startOpening();
    try {
      await attempt.deadline.race(this.load(attempt, source));
    } finally {
      attempt.late = true;
      this.attempt = undefined;
      // A load that never answers mustn't go on taking the session's updates for a replay.
      this.replaying = false;
      opened();
    }
  }

  private async load(attempt: OpenAttempt, source: OpenSource): Promise<void> {
    const client = await this.engine.connection();
    const agent = this.engine.agentCapabilities;
    const sessions = record(agent.sessionCapabilities) ?? {};
    const mcpServers = acpMcpServers(this.options.mcpServers, record(agent.mcpCapabilities)?.http === true);
    const extra = this.options.additionalDirectories?.length && sessions.additionalDirectories != null ? { additionalDirectories: this.options.additionalDirectories } : {};
    const params = { cwd: this.options.cwd, mcpServers, ...extra };
    const withAuth = async <T>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (error) {
        // -32000 is ACP's "authentication required".
        if (!(error instanceof AcpRpcError) || error.code !== -32000 || attempt.late) throw error;
        // Someone may be signing in in a browser, which takes as long as it takes.
        attempt.deadline.pause();
        const signedIn = await this.engine.authenticate(client);
        if (!attempt.late) attempt.deadline.resume();
        if (signedIn) return call();
        throw error;
      }
    };
    /** Whether nobody is waiting for a new session any more. If so, the agent is told to drop it. */
    const unwanted = (sessionId: unknown): boolean => {
      if (attempt.late && sessions.close != null) void client.request("session/close", { sessionId }).catch(() => undefined);
      return attempt.late;
    };
    let response: Json;
    if (source.forkOf) {
      response = await withAuth(() => client.request<Json>("session/fork", { sessionId: source.forkOf, ...params }));
      if (unwanted(response.sessionId)) return;
      this.id = String(response.sessionId);
      this.normalizer = new AcpNormalizer(this.id);
    } else if (!this.id) {
      response = await withAuth(() => client.request<Json>("session/new", params));
      if (unwanted(response.sessionId)) return;
      this.id = String(response.sessionId);
      this.normalizer = new AcpNormalizer(this.id);
    } else if (agent.loadSession === true && (source.preferLoad || !this.loadedOnce || sessions.resume == null)) {
      // Loading replays the conversation, which is how a resumed thread learns its history; a reload replays it all again.
      if (this.loadedOnce) this.normalizer = new AcpNormalizer(this.id);
      const stop = this.engine.startLoading(this);
      this.replaying = true;
      try {
        // It takes as long as the conversation is long, so each message it replays starts the clock again.
        response = await attempt.deadline.within(withAuth(() => client.request<Json>("session/load", { sessionId: this.id, ...params }, { timeoutMs: 0 })));
      } finally {
        this.replaying = false;
        stop();
      }
      this.normalizer.endReplay();
    } else if (sessions.resume != null) {
      response = await withAuth(() => client.request<Json>("session/resume", { sessionId: this.id, ...params }));
    } else {
      throw new UnsupportedFeatureError("resume sessions", this.engine.name);
    }
    if (attempt.late) return;
    this.loadedOnce = true;
    this.loadedOn = client;
    this.modes = record(response?.modes);
    if (Array.isArray(response?.configOptions)) this.normalizer.configOptions = response.configOptions;
    this.initialMode ??= this.modes?.currentModeId ?? optionIn(this.normalizer.configOptions, "mode")?.currentValue;
    if (modeId(this.modes, this.normalizer.configOptions, "plan", this.initialMode)) this.engine.sawMode("plan");
    const { model, effort, mode } = this.chosen;
    if (model) await this.setOption("model", model);
    if (effort) await this.setOption("thought_level", effort);
    if (mode) await this.setMode(mode);
  }

  private loadedOnce = false;
  /** Settles once the newest turn has sent its prompt, or never will. */
  private preparing?: Promise<void>;

  /** The agent's models, from the session's model option. */
  models(): ModelInfo[] {
    const options = this.normalizer.configOptions;
    const model = optionIn(options, "model");
    const efforts = optionValues(optionIn(options, "thought_level")).map((entry) => entry.value);
    return optionValues(model).map((entry) => ({
      id: entry.value,
      label: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      efforts,
      fastMode: false,
      isDefault: entry.value === model?.currentValue,
    }));
  }

  commands(): CommandInfo[] {
    return this.normalizer.commands;
  }

  run(input: TurnInput, turnOptions: TurnOptions = {}): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; wait for it to end.");
    if (turnOptions.outputSchema) throw new UnsupportedFeatureError("return structured output", this.engine.name);
    const text = typeof input === "string" ? input : input.text;
    const turn = this.newTurn(text);
    // A turn stopped while its settings were on their way has ended, but they can still arrive.
    const earlier = this.preparing;
    let prepared!: () => void;
    this.preparing = new Promise((resolve) => (prepared = resolve));
    void (async () => {
      // A turn can take several prompts (an answer in the user's own words is one), each with its own count.
      let usage: TokenUsage | undefined;
      try {
        await earlier;
        if (turn.done) return;
        if (turnOptions.serviceTier !== undefined) throw new UnsupportedFeatureError("select a service tier", this.engine.name);
        if (this.stuck) {
          const error = { ...turnFailure("other", stillHeld(this.engine.name)), retryable: true };
          return this.finish(turn, { status: "failed", error });
        }
        const client = await this.ready();
        // Stopped while it waited: its settings mustn't reach the turns after it.
        if (turn.done) return;
        // Reloading the session after the agent restarted replaced the normalizer; this turn starts on the new one.
        if (this.normalizer.turnId !== turn.turnId) this.normalizer.startTurn(turn.turnId!, text);
        await this.choose(turn, turnOptions);
        if (turn.done) return;
        if (turnOptions.access) this.access = turnOptions.access;
        const preamble = this.seedPending && this.options.seed ? seedPreamble(this.options.seed) : "";
        let prompt = await this.promptBlocks(prefixInput(input, preamble));
        if (turn.done) return;
        prepared();
        this.seedPending = false;
        turn.prompt = "unknown";
        for (;;) {
          const response = await client.request<Json>("session/prompt", { sessionId: this.id, prompt }, { timeoutMs: 0 });
          if (turn.done || this.current !== turn) return;
          turn.prompt = "kept";
          usage = addUsage(usage, acpUsage(response?.usage));
          if (this.interrupting) return this.finish(turn, { status: "interrupted", usage });
          const followUp = this.followUp;
          this.followUp = undefined;
          if (followUp !== undefined) {
            prompt = [{ type: "text", text: followUp }];
            continue;
          }
          const stopReason = String(response?.stopReason ?? "end_turn");
          return this.settle(turn, stopReason, usage);
        }
      } catch (error) {
        this.failTurn(turn, error, usage);
      } finally {
        prepared();
        // The agent has answered the turn it was still holding, so the session is free again.
        if (this.stuck === turn) this.letGo();
      }
    })();
    return turn;
  }

  /**
   * Gives the agent a turn's settings, and none after the turn has been stopped. Each is kept only once the
   * agent has taken it, as reopening with one it refuses would fail every time.
   */
  private async choose(turn: TurnHandle, { model, effort, mode }: TurnOptions): Promise<void> {
    if (model) {
      await this.setOption("model", model);
      this.chosen.model = model;
    }
    if (effort && !turn.done) {
      await this.setOption("thought_level", effort);
      this.chosen.effort = effort;
    }
    if (mode && !turn.done) {
      await this.setMode(mode);
      this.chosen.mode = mode;
    }
  }

  private letGo(): void {
    this.stuck = undefined;
    this.dispatch({ threadId: this.id, turnId: "", type: "status", status: { state: "idle" } });
  }

  compact(): Turn {
    throw new UnsupportedFeatureError("compact a session", this.engine.name, "send its /compact command if it lists one in commands()");
  }

  review(target: ReviewTarget): Turn {
    return this.run(reviewPrompt(target));
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async subagentTranscript(): Promise<TranscriptEntry[]> {
    throw new UnsupportedFeatureError("report subagents", this.engine.name);
  }

  async lastTurn(): Promise<LastTurn | undefined> {
    if (this.current && !this.current.done) return { turnId: this.current.turnId!, status: "running", text: "" };
    if (this.last) return this.last;
    const turn = this.normalizer.turns[this.normalizer.turns.length - 1];
    if (!turn) return undefined;
    const reply = [...turn.entries].reverse().find((entry) => entry.kind === "message" && entry.role === "assistant");
    return { turnId: turn.id, status: "unknown", text: reply?.kind === "message" ? reply.text : "" };
  }

  async interruptTurn(turnId: string, options?: InterruptOptions): Promise<void> {
    this.stopSettings(options);
    if (this.current && !this.current.done && this.current.turnId === turnId) await this.current.interrupt(options);
  }

  async mcpStatus(): Promise<McpServerState[]> {
    return Object.keys(this.options.mcpServers ?? {}).map((name) => ({ name, status: "unknown", tools: [] }));
  }

  async rewind(): Promise<RewindResult> {
    throw new UnsupportedFeatureError("rewind a session", this.engine.name);
  }

  async history(): Promise<HistoryTurn[]> {
    return [...this.normalizer.turns];
  }

  async rename(): Promise<void> {
    throw new UnsupportedFeatureError("rename sessions", this.engine.name);
  }

  async contextUsage(): Promise<ContextUsage> {
    const context = this.normalizer.context;
    if (!context) return { usedTokens: 0 };
    return { usedTokens: context.used, maxTokens: context.size, ...(context.size ? { percent: Math.round((context.used / context.size) * 1000) / 10 } : {}) };
  }

  async setGoal(): Promise<Goal> {
    throw new UnsupportedFeatureError("keep a goal across turns", this.engine.name);
  }

  async goal(): Promise<Goal | undefined> {
    throw new UnsupportedFeatureError("keep a goal across turns", this.engine.name);
  }

  async clearGoal(): Promise<void> {
    throw new UnsupportedFeatureError("keep a goal across turns", this.engine.name);
  }

  async shell(): Promise<void> {
    throw new UnsupportedFeatureError("run a user shell command in a session", this.engine.name);
  }

  async tasks(): Promise<TaskInfo[]> {
    throw new UnsupportedFeatureError("list background tasks", this.engine.name);
  }

  async stopTask(): Promise<void> {
    throw new UnsupportedFeatureError("stop background tasks", this.engine.name);
  }

  async pendingWork(): Promise<PendingWork[]> {
    throw new UnsupportedFeatureError("say what it has left running", this.engine.name, "activeTurn says whether a turn is");
  }

  async planChange(options: ThreadOptions): Promise<ChangePlan> {
    const changes: Array<[keyof ThreadOptions, ChangePlan["how"]]> = [];
    const offered = this.normalizer.configOptions;
    for (const [name, category] of [["model", "model"], ["effort", "thought_level"]] as const) {
      const option = optionIn(offered, category);
      const wanted = options[name];
      if (wanted === undefined || wanted === (option?.currentValue ?? this.chosen[name])) continue;
      changes.push([name, optionValues(option).some((entry) => entry.value === wanted) ? "live" : "refused"]);
    }
    if (options.mode !== undefined) {
      const wanted = modeId(this.modes, offered, options.mode, this.initialMode);
      const current = this.modes?.currentModeId ?? optionIn(offered, "mode")?.currentValue;
      // An agent with no modes is in its default one.
      if (wanted !== current) changes.push(["mode", wanted ? "live" : "refused"]);
    }
    if (options.access !== undefined && options.access !== this.access) changes.push(["access", "live"]);
    if (options.cwd !== this.options.cwd) changes.push(["cwd", "new-thread"]);
    for (const name of ["instructions", "outputSchema", "limits", "agents", "serviceTier"] as const) {
      if (optionChanged(this.openedWith, options, name)) changes.push([name, "refused"]);
    }
    if (optionChanged(this.openedWith, options, "mcpServers")) {
      changes.push(["mcpServers", this.takesMcpServers(options.mcpServers) ? "reopen" : "refused"]);
    }
    if (optionChanged(this.openedWith, options, "additionalDirectories")) {
      changes.push(["additionalDirectories", record(this.engine.agentCapabilities.sessionCapabilities)?.additionalDirectories != null ? "reopen" : "refused"]);
    }
    const plan = costliest(changes);
    // All this engine can know of: an agent doesn't say what else it has running.
    const turn = plan.how === "reopen" && this.activeTurn && this.current;
    return { ...plan, blockedBy: turn ? [{ id: turn.turnId!, kind: "turn", description: "The running turn", lostOnClose: true }] : [] };
  }

  private takesMcpServers(servers: ThreadOptions["mcpServers"]): boolean {
    try {
      acpMcpServers(servers, record(this.engine.agentCapabilities.mcpCapabilities)?.http === true);
      return true;
    } catch {
      return false;
    }
  }

  async setMcpServers(): Promise<McpChangeResult> {
    throw new UnsupportedFeatureError("change MCP servers in a running session", this.engine.name, "resume the thread with new mcpServers");
  }

  async reconnectMcp(): Promise<void> {
    throw new UnsupportedFeatureError("restart an MCP server", this.engine.name);
  }

  async toggleMcp(): Promise<void> {
    throw new UnsupportedFeatureError("turn an MCP server on or off", this.engine.name);
  }

  async mcpLogin(): Promise<{ url: string }> {
    throw new UnsupportedFeatureError("start an MCP server's sign-in", this.engine.name);
  }

  async readMcpResource(): Promise<McpResourceContent[]> {
    throw new UnsupportedFeatureError("read MCP resources", this.engine.name);
  }

  async reloadSkills(): Promise<CommandInfo[]> {
    throw new UnsupportedFeatureError("reload skills", this.engine.name);
  }

  async reloadPlugins(): Promise<void> {
    throw new UnsupportedFeatureError("reload plugins", this.engine.name);
  }

  async export(): Promise<PortableTranscript> {
    return { provider: "acp", threadId: this.id, turns: await this.history() };
  }

  async realtime(): Promise<RealtimeSession> {
    throw new UnsupportedFeatureError("open a realtime voice session", this.engine.name);
  }

  async settings(): Promise<ThreadSetting[]> {
    await this.ready();
    return acpSettings(this.normalizer.configOptions);
  }

  async setSetting(id: string, value: string | boolean): Promise<ThreadSetting[]> {
    const client = await this.ready();
    const option = this.normalizer.configOptions.find((entry) => entry?.id === id);
    const setting = option && acpSettings([option])[0];
    if (!setting) throw new AgentEngineError(`${this.engine.name} has no setting ${id}.`);
    if (setting.type === "boolean" && typeof value !== "boolean") throw new AgentEngineError(`${setting.name} is on or off; pass true or false.`);
    if (setting.type === "select" && (typeof value !== "string" || !setting.options.some((entry) => entry.value === value))) {
      throw new AgentEngineError(`${this.engine.name} does not offer ${String(value)} for ${setting.name}.`);
    }
    if (setting.value !== value) {
      const response = await client.request<Json>("session/set_config_option", {
        sessionId: this.id, configId: id, ...(setting.type === "boolean" ? { type: "boolean" } : {}), value,
      });
      if (Array.isArray(response?.configOptions)) this.normalizer.configOptions = response.configOptions;
    }
    return acpSettings(this.normalizer.configOptions);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelRequests();
    if (this.current && !this.current.done) this.finish(this.current, { status: "interrupted" });
    this.engine.forget(this);
    const client = this.loadedOn;
    if (client && !client.isClosed && record(this.engine.agentCapabilities.sessionCapabilities)?.close != null) {
      await client.request("session/close", { sessionId: this.id }).catch(() => undefined);
    }
  }

  /** @internal One `session/update` for this session. */
  update(update: Json): void {
    if (this.replaying) this.attempt?.deadline.restart();
    else if (TURN_OUTPUT.has(update.sessionUpdate)) {
      // Everything about a turn stopped by force was over for the app then.
      if (this.stuck) return;
      if (this.current && !this.current.done && this.current.prompt === "unknown") this.current.prompt = "kept";
    }
    // Hide the agent's response to the declined option request while the user's words wait.
    if (this.followUp !== undefined && (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")) return;
    for (const event of this.normalizer.normalize(update, this.replaying)) this.dispatch(event);
  }

  /** @internal The agent connection dropped: fail the running turn and reopen on next use. */
  lost(error: Error): void {
    this.loadedOn = undefined;
    this.stuck = undefined;
    this.cancelRequests();
    const turn = this.current;
    if (!turn || turn.done) return;
    if (this.forced?.turn === turn) this.finish(turn, this.forced.outcome);
    else this.failTurn(turn, error);
  }

  /**
   * @internal A permission request. The access level answers it where it can:
   * `full` allows once, `read-only` refuses once, `accept-edits` allows file edits;
   * anything else surfaces as a `request` event. A question always surfaces: it
   * asks for the user's choice, not for permission, so no access level can answer it.
   */
  permission(p: Json): Promise<unknown> {
    if (this.stuck) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const options: Json[] = Array.isArray(p.options) ? p.options : [];
    const call = record(p.toolCall) ?? {};
    const id = String(call.toolCallId ?? randomUUID());
    const question = questionAsked(call, this.normalizer.announcedTool(id), options);
    for (const event of this.normalizer.permissionAsked(id, question !== undefined)) this.dispatch(event);
    // Cancellation can race another request from the same prompt. Do not reopen it.
    if (this.interrupting && this.current && !this.current.done) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const pick = (...kinds: string[]) => {
      for (const kind of kinds) {
        const option = options.find((entry) => entry.kind === kind);
        if (option) return { outcome: { outcome: "selected", optionId: String(option.optionId) } };
      }
      return { outcome: { outcome: "cancelled" } };
    };
    const edit = call.kind === "edit" || call.kind === "delete" || call.kind === "move";
    // Automatic answers allow once, so they never widen what the agent may do later.
    if (question === undefined) {
      if (this.access === "full" || (this.access === "accept-edits" && edit)) return Promise.resolve(pick("allow_once", "allow_always"));
      if (this.access === "read-only") return Promise.resolve(pick("reject_once", "reject_always"));
    }
    return new Promise((resolve) => {
      let settled = false;
      const settle = (answer: unknown) => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(cancel);
        resolve(answer);
      };
      const cancel = () => settle({ outcome: { outcome: "cancelled" } });
      this.pendingRequests.add(cancel);
      const command = call.kind === "execute" ? (record(call.rawInput)?.command ?? call.title) : undefined;
      const answered = (answer?: string) => {
        if (!settled) this.normalizer.questionAnswered(question!, answer);
      };
      const running = this.current && !this.current.done;
      const request: AgentRequest = question !== undefined ? optionQuestion(id, question, options, p, {
        choose: (optionId, label) => {
          answered(label);
          settle({ outcome: { outcome: "selected", optionId } });
        },
        decline: () => {
          answered();
          cancel();
        },
        ...(running ? {
          // ACP can return only an option ID. Decline, then deliver the words after
          // the prompt finishes. Cancelling the session races some agents' next prompt.
          say: (words: string) => {
            if (settled) return;
            answered(words);
            const reply = `Answer to your question "${question}": ${words}`;
            this.followUp = this.followUp === undefined ? reply : `${this.followUp}\n${reply}`;
            cancel();
          },
        } : {}),
      }) : {
        kind: "approval",
        id,
        action: call.kind === "execute" ? "command" : edit ? "file-change" : "tool",
        title: String(call.title ?? "Use a tool"),
        ...(typeof command === "string" ? { command } : Array.isArray(command) ? { command: command.join(" ") } : {}),
        ...(call.name ? { tool: String(call.name) } : {}),
        ...(call.rawInput !== undefined ? { input: call.rawInput } : {}),
        raw: p,
        respond: async ({ decision }) => {
          settle(decision === "allow" ? pick("allow_once", "allow_always")
            : decision === "allow-session" ? pick("allow_always", "allow_once")
            : decision === "deny" ? pick("reject_once", "reject_always")
            : { outcome: { outcome: "cancelled" } });
        },
      };
      this.dispatch({ threadId: this.id, turnId: this.current && !this.current.done ? this.current.turnId! : "", type: "request", request });
    });
  }

  /** @internal An elicitation, surfaced as a `request` event. */
  elicitation(p: Json): Promise<unknown> {
    if (this.stuck) return Promise.resolve({ action: "cancel" });
    return new Promise((resolve) => {
      let settled = false;
      const settle = (answer: unknown) => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(cancel);
        resolve(answer);
      };
      const cancel = () => settle({ action: "cancel" });
      this.pendingRequests.add(cancel);
      const request: AgentRequest = {
        kind: "elicitation",
        id: String(p.elicitationId ?? randomUUID()),
        server: this.engine.name,
        message: String(p.message ?? ""),
        mode: p.mode === "url" || typeof p.url === "string" ? "url" : "form",
        ...(typeof p.url === "string" ? { url: p.url } : {}),
        ...(p.requestedSchema !== undefined ? { schema: p.requestedSchema } : {}),
        raw: p,
        respond: async ({ action, content }) => settle({ action, ...(content ? { content } : {}) }),
      };
      this.dispatch({ threadId: this.id, turnId: this.current && !this.current.done ? this.current.turnId! : "", type: "request", request });
    });
  }

  private newTurn(prompt: string): TurnHandle {
    const turn: TurnHandle = new TurnHandle(this.id, {
      steer: async () => {
        throw new SteerRejectedError(`${this.engine.name} takes one prompt at a time; wait for the turn to end.`);
      },
      interrupt: async (options) => {
        const { forceAfterMs } = this.stopSettings(options);
        if (turn.done || this.current !== turn) return;
        this.followUp = undefined;
        this.interrupting = true;
        // Nothing has gone to the agent yet, and now nothing will.
        if (turn.prompt === "dropped") return this.finish(turn, { status: "interrupted" });
        this.loadedOn?.notify("session/cancel", { sessionId: this.id });
        this.cancelRequests();
        await endWithin(turn, Promise.resolve(), forceAfterMs, () => this.forceEnd(turn, { status: "interrupted" }));
      },
    });
    turn.setId(randomUUID());
    this.current = turn;
    // Lets go of a finished turn: nobody may have read its events, and an idle thread would keep them all.
    void turn.result.then(() => {
      if (this.current === turn) this.current = undefined;
      if (this.forced?.turn === turn) this.forced = undefined;
    });
    this.interrupting = false;
    this.normalizer.startTurn(turn.turnId!, prompt);
    this.dispatch({ threadId: this.id, turnId: turn.turnId!, type: "turn.started" });
    return turn;
  }

  /**
   * Ends a turn the agent won't end. Its process is replaced, unless other threads are busy on it and it's
   * still responding: then the turn ends only here, and the thread can't be used until the agent answers it.
   */
  private async forceEnd(turn: TurnHandle, outcome: Outcome): Promise<void> {
    const { loadedOn: client } = this;
    if (turn.done || this.current !== turn) return;
    if (!client) return this.finish(turn, outcome);
    this.forced = { turn, outcome };
    const needed = await this.engine.neededBeyond(this, client);
    if (turn.done) return;
    const warn = (message: string) => this.dispatch({ threadId: this.id, turnId: turn.turnId!, type: "notice", kind: "warning", message });
    if (!needed) {
      warn(`${this.engine.name} didn't stop in time, so its process was ended, with any background work in it. A command it was running can carry on by itself.`);
      // This ends the turn too, through `lost`.
      return client.close(new RuntimeConnectionError(`The ${this.engine.name} process was ended because it didn't stop another thread's turn in time.`));
    }
    warn(stillHeld(this.engine.name));
    this.stuck = turn;
    this.finish(turn, outcome);
  }

  /** The connection, reopening the session if the agent was restarted. */
  private async ready(): Promise<AcpClient> {
    if (this.closed) throw new AgentEngineError("This thread is closed.");
    const client = await this.engine.connection();
    if (this.loadedOn !== client) {
      this.opening ??= this.open().finally(() => (this.opening = undefined));
      await this.opening;
    }
    return client;
  }

  /** Sets one config option by category (`model`, `thought_level`, `mode`). */
  private async setOption(category: string, value: string): Promise<void> {
    const client = this.loadedOn ?? (await this.engine.connection());
    const option = optionIn(this.normalizer.configOptions, category);
    if (!option) {
      if (category === "model") throw new AgentEngineError(`${this.engine.name} does not let a client choose the model.`);
      return;
    }
    if (option.currentValue === value) return;
    if (!optionValues(option).some((entry) => entry.value === value)) {
      throw new AgentEngineError(`${this.engine.name} does not offer ${category === "thought_level" ? "effort" : category} ${value}.`);
    }
    const response = await client.request<Json>("session/set_config_option", { sessionId: this.id, configId: option.id, value });
    if (Array.isArray(response?.configOptions)) this.normalizer.configOptions = response.configOptions;
  }

  /** Switches to the session mode that matches a neutral mode. */
  private async setMode(mode: ThreadMode): Promise<void> {
    const id = modeId(this.modes, this.normalizer.configOptions, mode, this.initialMode);
    if (!id) throw new UnsupportedFeatureError(`switch to ${mode} mode`, this.engine.name);
    const client = this.loadedOn ?? (await this.engine.connection());
    if (this.modes?.availableModes) {
      await client.request("session/set_mode", { sessionId: this.id, modeId: id });
      this.modes = { ...this.modes, currentModeId: id };
    } else {
      await this.setOption("mode", id);
    }
  }

  /** A turn input as ACP content blocks: text, images, and files embedded or linked. */
  private async promptBlocks(input: TurnInput): Promise<Json[]> {
    const prompt = record(this.engine.agentCapabilities.promptCapabilities) ?? {};
    const { text, images, files } = inputParts(input);
    const blocks: Json[] = [{ type: "text", text }];
    for (const image of images) {
      if (prompt.image !== true) throw new UnsupportedFeatureError("take images", this.engine.name);
      if (image.type === "base64") blocks.push({ type: "image", data: image.data, mimeType: image.mediaType });
      else {
        const read = await readFileInput({ type: "path", path: image.path });
        blocks.push({ type: "image", data: read.data.toString("base64"), mimeType: read.mediaType, uri: `file://${image.path}` });
      }
    }
    for (const file of files) {
      const read = await readFileInput(file);
      const uri = read.path ? `file://${read.path}` : `attachment:${read.name}`;
      if (prompt.embeddedContext === true) {
        blocks.push({
          type: "resource",
          resource: isTextMedia(read.mediaType)
            ? { uri, mimeType: read.mediaType, text: read.data.toString("utf8") }
            : { uri, mimeType: read.mediaType, blob: read.data.toString("base64") },
        });
      } else {
        // Every agent takes a link; it opens the file itself.
        blocks.push({ type: "resource_link", uri, name: read.name, mimeType: read.mediaType, size: read.data.length });
      }
    }
    return blocks;
  }

  /** Ends a turn from its prompt's stop reason. */
  private settle(turn: TurnHandle, stopReason: string, usage: TokenUsage | undefined): void {
    if (stopReason === "cancelled") return this.finish(turn, { status: "interrupted", usage });
    if (stopReason === "end_turn") return this.finish(turn, { status: "completed", usage });
    if (stopReason === "refusal") {
      this.dispatch({ threadId: this.id, turnId: turn.turnId!, type: "notice", kind: "refusal", message: `${this.engine.name} declined this request.` });
      return this.finish(turn, { status: "failed", usage, error: turnFailure("policy", `${this.engine.name} declined this request.`) });
    }
    // max_tokens and max_turn_requests are the agent's own limits.
    this.finish(turn, { status: "failed", usage, error: turnFailure("limit", `${this.engine.name} stopped: ${stopReason}.`) });
  }

  private finish(turn: TurnHandle, outcome: Outcome): void {
    if (turn.done) return;
    this.followUp = undefined;
    for (const event of this.normalizer.endTurn(outcome.status === "failed" ? "failed" : outcome.status)) this.dispatch(event);
    const base = { threadId: this.id, turnId: turn.turnId! };
    const text = outcome.status === "failed" ? "" : this.normalizer.reply;
    const ending = {
      ...(outcome.usage ? { usage: outcome.usage } : {}),
      threadState: this.stuck ? "broken" as const : "reusable" as const,
      prompt: turn.prompt,
    };
    const event: AgentEvent = outcome.status === "failed"
      ? { ...base, type: "turn.failed", error: outcome.error ?? turnFailure("other", "The turn failed."), ...ending }
      : { ...base, type: "turn.completed", status: outcome.status, text, ...ending };
    this.dispatch(event);
    this.cancelRequests();
    this.last = { turnId: base.turnId, status: outcome.status, text };
    turn.finish({ ...base, status: outcome.status, text, ...ending, ...(outcome.error ? { error: outcome.error } : {}) });
  }

  private failTurn(turn: TurnHandle, error: unknown, usage?: TokenUsage): void {
    let failure = turnError(error);
    // ACP's "authentication required" JSON-RPC error.
    if (error instanceof AcpRpcError && error.code === -32000) {
      failure = turnFailure("auth", failure.message);
      // Asked to sign in before it would take the message.
      if (turn.prompt === "unknown") turn.prompt = "dropped";
    } else if (error instanceof AcpRpcError && isQuotaError(error)) failure = turnFailure("usage-limit", failure.message);
    this.finish(turn, { status: "failed", usage, error: failure });
  }

  private dispatch(event: AgentEvent): void {
    const turn = this.current;
    if (turn && !turn.done && event.turnId === turn.turnId) turn.push(event);
    emitTo(this.listeners, event);
  }

  private cancelRequests(): void {
    for (const cancel of [...this.pendingRequests]) cancel();
  }
}
