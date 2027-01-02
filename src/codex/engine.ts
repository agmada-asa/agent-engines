/**
 * @file The Codex engine: one `codex app-server` child shared by every thread
 * the engine opens. Threads, turns, steering, interrupts and compaction map to
 * the app-server's own methods; notifications go through `CodexNormalizer`.
 *
 * If the child exits, running turns fail with a `connection` error and the next
 * call starts a fresh child and resumes the thread, so a crash costs one turn.
 * A Stop that Codex doesn't act on ends the child the same way, unless another
 * thread is busy on it.
 */

import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runtimeVersion, updateRuntime } from "../runtime-updates.ts";
import {
  AgentEngineError,
  ConversationRevertError,
  RuntimeAuthError,
  RuntimeConnectionError,
  RuntimeCompatibilityError,
  RuntimeModelSubstitutionError,
  SteerRejectedError,
  ThreadInUseError,
  UnsupportedFeatureError,
  turnError,
  turnFailure,
} from "../errors.ts";
import { CheckpointStore, restoreTree, reverseChanges, snapshotTree } from "../checkpoints.ts";
import { attachedFilesNote, privateTempDir, saveAttachment } from "../files.ts";
import { responsesItems } from "../handoff.ts";
import { OpenDeadline, REACH_LIMIT_MS, SteerLedger, changedOptions, costliest, endWithin, goneBy, keepsProcess, optionChanged, optionKeys, stillHeld, stopSettings } from "../lifecycle.ts";
import { TurnHandle, bounded, closeThreads, emitTo, inputParts, parseOutput } from "../turn.ts";
import type {
  Access,
  AgentEvent,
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
  McpServerState,
  ModelInfo,
  RuntimeCheckOptions,
  RuntimeUpdateOptions,
  RuntimeUpdateResult,
  RuntimeVersionStatus,
  ServiceTierSelection,
  Steer,
  StopScope,
  PendingWork,
  PluginInfo,
  PortableTranscript,
  RealtimeOptions,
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
  UsageWindow,
} from "../types.ts";
import {
  CodexClient,
  CodexResponseTooLargeError,
  CodexRpcError,
  type CodexLaunchOptions,
  type CodexNotification,
  type SpawnCodexProcess,
} from "./client.ts";
import { CodexNormalizer, codexGoal, codexRequest, codexTool, fileChanges, type PendingCodexRequest } from "./normalize.ts";
import { interruptRequest, runningWork, stopAround, stopSubagent, stopTerminal, subagentThreads } from "./running.ts";
import type { FuzzyFileSearchResponse } from "./protocol/FuzzyFileSearchResponse.ts";
import type { ConfigReadResponse } from "./protocol/v2/ConfigReadResponse.ts";
import type { GetAccountRateLimitsResponse } from "./protocol/v2/GetAccountRateLimitsResponse.ts";
import type { GetAccountResponse } from "./protocol/v2/GetAccountResponse.ts";
import type { ListMcpServerStatusResponse } from "./protocol/v2/ListMcpServerStatusResponse.ts";
import type { LoginAccountResponse } from "./protocol/v2/LoginAccountResponse.ts";
import type { McpResourceReadResponse } from "./protocol/v2/McpResourceReadResponse.ts";
import type { McpServerOauthLoginResponse } from "./protocol/v2/McpServerOauthLoginResponse.ts";
import type { Model } from "./protocol/v2/Model.ts";
import type { ModelListResponse } from "./protocol/v2/ModelListResponse.ts";
import type { PluginListResponse } from "./protocol/v2/PluginListResponse.ts";
import type { ReviewStartResponse } from "./protocol/v2/ReviewStartResponse.ts";
import type { Thread as CodexThreadRecord } from "./protocol/v2/Thread.ts";
import type { ThreadForkParams } from "./protocol/v2/ThreadForkParams.ts";
import type { ThreadForkResponse } from "./protocol/v2/ThreadForkResponse.ts";
import type { ThreadGoalGetResponse } from "./protocol/v2/ThreadGoalGetResponse.ts";
import type { ThreadListParams } from "./protocol/v2/ThreadListParams.ts";
import type { ThreadListResponse } from "./protocol/v2/ThreadListResponse.ts";
import type { ThreadReadResponse } from "./protocol/v2/ThreadReadResponse.ts";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.ts";
import type { ThreadSettingsUpdateParams } from "./protocol/v2/ThreadSettingsUpdateParams.ts";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.ts";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.ts";
import type { ThreadTurnsListResponse } from "./protocol/v2/ThreadTurnsListResponse.ts";
import type { RateLimitSnapshot } from "./protocol/v2/RateLimitSnapshot.ts";
import type { RateLimitWindow } from "./protocol/v2/RateLimitWindow.ts";
import type { SandboxPolicy } from "./protocol/v2/SandboxPolicy.ts";
import type { SkillsListResponse } from "./protocol/v2/SkillsListResponse.ts";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.ts";
import type { UserInput } from "./protocol/v2/UserInput.ts";

/** The service tier Codex calls fast mode. */
const FAST_TIER = "priority";

/** Environment variables that would make Codex bill an API key instead of the ChatGPT sign-in. */
const API_KEY_VARIABLES = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"];

/** What Codex can do through its app-server. */
export const CODEX_CAPABILITIES: Capabilities = {
  provider: "codex",
  steer: true,
  steerReceipts: true,
  stopScopes: ["turn", "work", "all"],
  compact: true,
  fork: true,
  rewind: true,
  rewindFiles: true,
  history: true,
  rename: true,
  archive: true,
  access: ["full", "auto", "accept-edits", "ask", "read-only"],
  modes: ["default", "plan"],
  structuredOutput: true,
  contextUsage: true,
  images: true,
  files: "paths",
  goals: true,
  review: "native",
  shell: true,
  listTasks: true,
  stopTask: true,
  pendingWork: true,
  mcp: { setServers: false, reconnect: true, toggle: false, login: true, readResource: true },
  runtimeUpdate: true,
  login: true,
  logout: true,
  hookEvents: true,
  hookCallbacks: false,
  limits: [],
  handoff: "native",
  prewarmThreads: false,
  fileSearch: "native",
  agents: true,
  skills: { reload: true, toggle: true },
  plugins: { list: true, install: true, reload: false },
  config: true,
  realtime: true,
  settings: false,
  promptSuggestions: false,
  liveOutput: { commandOutput: true, diff: true, planProposal: true },
};

/**
 * What a host tool returns to the model. `text` comes first, then `content`
 * in order. Images and audio are URLs: `https:` or `data:` with base64.
 */
export interface CodexToolResult {
  text?: string;
  content?: CodexToolContent[];
  success: boolean;
}

/** One part of a host tool's result. */
export type CodexToolContent = { type: "text"; text: string } | { type: "image"; url: string } | { type: "audio"; url: string };

/** A host tool result as Codex's content items. */
function toolContentItems(result: CodexToolResult): unknown[] {
  const items: unknown[] = result.text !== undefined ? [{ type: "inputText", text: result.text }] : [];
  for (const part of result.content ?? []) {
    if (part.type === "text") items.push({ type: "inputText", text: part.text });
    else if (part.type === "image") items.push({ type: "inputImage", imageUrl: part.url });
    else if (part.type === "audio") items.push({ type: "inputAudio", audioUrl: part.url });
  }
  return items;
}

/** A host-answered tool call (a thread's `codex.dynamicTools`). */
export interface CodexToolCall {
  threadId: string;
  turnId: string;
  callId: string;
  tool: string;
  namespace: string | null;
  arguments: unknown;
}

/** Engine-wide settings for Codex. */
export interface CodexEngineOptions {
  /** Codex executable; defaults to `codex` on PATH. */
  executable?: string;
  /** Absolute working directory of the app-server process; defaults to the home directory. Threads set their own. */
  cwd?: string;
  /** Environment for the app-server and the commands it runs; defaults to the current one. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Codex's home folder (`CODEX_HOME`): its sign-in, config and sessions. Point
   * two engines at two folders to use two accounts side by side.
   */
  home?: string;
  /** Process-wide launch flags: disabled features, `--config` overrides. */
  launch?: CodexLaunchOptions;
  /**
   * Refuse to run unless Codex is signed in with ChatGPT (a subscription), and
   * strip API-key variables from the child. Defaults to true.
   */
  requireSubscription?: boolean;
  /** Oldest serving version accepted; defaults to the version the bindings were generated from. */
  minimumVersion?: string;
  requestTimeoutMs?: number;
  /** Answers `codex.dynamicTools` calls; without it they fail. */
  onToolCall?: (call: CodexToolCall) => Promise<CodexToolResult>;
  /** Client name the app-server records. */
  clientName?: string;
  /** Injectable process factory for tests. */
  spawnProcess?: SpawnCodexProcess;
}

/** Child environment: the caller's, minus API keys when only a subscription may be billed. */
function codexEnvironment(options: CodexEngineOptions): NodeJS.ProcessEnv {
  const env = { ...(options.env ?? process.env) };
  if (options.requireSubscription !== false) for (const name of API_KEY_VARIABLES) delete env[name];
  if (options.home) env.CODEX_HOME = options.home;
  return env;
}

/** Thread-level approval, sandbox and reviewer settings for an access level. */
function threadAccess(access: Access | undefined): Pick<ThreadStartParams, "approvalPolicy" | "sandbox" | "approvalsReviewer"> {
  switch (access) {
    case "full":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    case "auto":
      return { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review" };
    case "accept-edits":
    case "ask":
      // Named, not left out: with no reviewer set, Codex 0.180+ picks its own for a workspace sandbox.
      return { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "user" };
    case "read-only":
      return { approvalPolicy: "never", sandbox: "read-only" };
    default:
      return {};
  }
}

/**
 * Per-turn approval, sandbox and reviewer settings. Sent when the thread sets
 * `codex.networkAccess` (thread start has a sandbox mode but no network flag),
 * and when a turn changed the access level.
 */
function turnPolicy(options: ThreadOptions, access: Access | undefined, changed: boolean): Pick<TurnStartParams, "approvalPolicy" | "sandboxPolicy" | "approvalsReviewer"> {
  const networkAccess = options.codex?.networkAccess;
  if (networkAccess === undefined && !changed) return {};
  const settings = threadAccess(access);
  // A turn's own access level wins over the thread's Codex overrides it was started with.
  const approvalPolicy = changed ? settings.approvalPolicy : (options.codex?.approvalPolicy ?? settings.approvalPolicy);
  const sandbox = changed ? settings.sandbox : (options.codex?.sandbox ?? settings.sandbox);
  const sandboxPolicy: SandboxPolicy | undefined =
    sandbox === "read-only" ? { type: "readOnly", networkAccess: networkAccess ?? false }
    : sandbox === "workspace-write" ? { type: "workspaceWrite", writableRoots: options.additionalDirectories ?? [], networkAccess: networkAccess ?? false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
    : sandbox === "danger-full-access" ? { type: "dangerFullAccess" }
    : undefined;
  return {
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ...(sandboxPolicy ? { sandboxPolicy } : {}),
    ...(changed ? { approvalsReviewer: settings.approvalsReviewer ?? "user" } : {}),
  };
}

/** Codex `UserInput` items for a turn. Files are named by path; base64 files are written to a temporary folder first. */
async function codexInput(input: TurnInput, prefix = ""): Promise<UserInput[]> {
  const { text, images, files } = inputParts(input);
  const paths: string[] = [];
  for (const file of files) {
    paths.push(file.type === "path" ? file.path : await saveAttachment(file.name, Buffer.from(file.data, "base64")));
  }
  const items: UserInput[] = [{ type: "text", text: prefix + text + attachedFilesNote(paths), text_elements: [] }];
  for (const image of images) {
    items.push(image.type === "path"
      ? { type: "localImage", path: image.path }
      : { type: "image", url: `data:${image.mediaType};base64,${image.data}` });
  }
  return items;
}

/** One catalogue entry in the neutral shape. */
export function codexModelInfo(model: Model): ModelInfo {
  return {
    id: model.model || model.id,
    label: model.displayName || model.model || model.id,
    ...(model.description ? { description: model.description } : {}),
    efforts: [...new Set(model.supportedReasoningEfforts.map((option) => option.reasoningEffort))],
    ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
    fastMode: model.serviceTiers.some((tier) => tier.id === FAST_TIER),
    serviceTiers: model.serviceTiers.map((tier) => ({ ...tier })),
    isDefault: model.isDefault,
    hidden: model.hidden,
    inputModalities: [...model.inputModalities],
  };
}

/** A rate limit window's kind, from its length. */
function windowKind(minutes: number | null): UsageWindow["kind"] {
  if (minutes === null) return "other";
  if (minutes <= 24 * 60) return "session";
  if (minutes <= 8 * 24 * 60) return "weekly";
  if (minutes <= 32 * 24 * 60) return "monthly";
  return "other";
}

/** The windows of one rate limit bucket. */
function snapshotWindows(snapshot: RateLimitSnapshot, name: string, model: string | undefined): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const window of [snapshot.primary, snapshot.secondary] as Array<RateLimitWindow | null>) {
    if (!window) continue;
    windows.push({
      kind: windowKind(window.windowDurationMins),
      name,
      ...(model ? { model } : {}),
      usedPercent: window.usedPercent,
      ...(typeof window.resetsAt === "number" ? { resetsAt: new Date(window.resetsAt * 1000) } : {}),
    });
  }
  return windows;
}

/** `account/rateLimits/read` in the neutral shape. Buckets other than Codex's own name the model they limit. */
export function codexUsage(response: GetAccountRateLimitsResponse, plan: string | undefined, checkedAt = new Date()): UsageReport {
  const buckets = response.rateLimitsByLimitId
    ? Object.entries(response.rateLimitsByLimitId).filter((entry): entry is [string, RateLimitSnapshot] => !!entry[1])
    : [[response.rateLimits.limitId ?? "codex", response.rateLimits] as [string, RateLimitSnapshot]];
  const windows = buckets.flatMap(([id, snapshot]) => {
    const name = snapshot.limitName ?? snapshot.limitId ?? id;
    const model = id === "codex" ? undefined : (snapshot.normalModelSlug ?? snapshot.limitName ?? undefined);
    return snapshotWindows(snapshot, name, model);
  });
  const credits = response.rateLimitResetCredits?.availableCount;
  return {
    provider: "codex",
    checkedAt,
    available: true,
    ...(plan ? { plan } : {}),
    windows,
    ...(credits !== undefined && credits !== null ? { resetCredits: Number(credits) } : {}),
  };
}

/** `skills/list` for one folder as commands; `/compact` is the one command the app-server runs itself. */
export function codexCommands(response: SkillsListResponse | undefined): CommandInfo[] {
  const commands: CommandInfo[] = [{ name: "compact", kind: "command", description: "Compact the conversation's context.", builtin: true }];
  const seen = new Set<string>();
  for (const entry of response?.data ?? []) {
    for (const skill of entry.skills) {
      if (!skill.enabled || seen.has(skill.name)) continue;
      seen.add(skill.name);
      const description = skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description;
      commands.push({ name: skill.name, kind: "skill", ...(description ? { description } : {}) });
    }
  }
  return commands;
}

/** A Codex thread record as a summary. Codex times are Unix seconds. */
export function codexThreadSummary(thread: CodexThreadRecord, archived?: boolean): ThreadSummary {
  const date = (seconds: number | null | undefined) => (typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000) : undefined);
  const createdAt = date(thread.createdAt);
  const updatedAt = date(thread.updatedAt);
  const branch = (thread.gitInfo as { branch?: string | null } | null)?.branch;
  return {
    id: thread.id,
    provider: "codex",
    cwd: thread.cwd,
    ...(thread.name ? { title: thread.name } : {}),
    ...(thread.preview ? { preview: thread.preview } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(thread.forkedFromId ? { forkedFrom: thread.forkedFromId } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(branch ? { gitBranch: branch } : {}),
    ...(archived !== undefined ? { archived } : {}),
  };
}

/** A review target in Codex's shape. */
function reviewTarget(target: ReviewTarget): unknown {
  switch (target.type) {
    case "uncommitted":
      return { type: "uncommittedChanges" };
    case "base-branch":
      return { type: "baseBranch", branch: target.branch };
    case "commit":
      return { type: "commit", sha: target.sha, title: target.title ?? null };
    case "custom":
      return { type: "custom", instructions: target.instructions };
  }
}

/**
 * Custom subagents as Codex agent roles: each role is a config file with its
 * model and instructions, named in `agents.<name>` with its description.
 */
async function agentRoles(agents: NonNullable<ThreadOptions["agents"]>): Promise<Record<string, unknown>> {
  const roles: Record<string, unknown> = {};
  const dir = await privateTempDir("codex-agents");
  for (const [name, agent] of Object.entries(agents)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) throw new AgentEngineError(`Agent name ${JSON.stringify(name)} cannot be used safely.`);
    // JSON string escapes are valid TOML basic strings.
    const toml = [
      ...(agent.model ? [`model = ${JSON.stringify(agent.model)}`] : []),
      ...(agent.effort ? [`model_reasoning_effort = ${JSON.stringify(agent.effort)}`] : []),
      `developer_instructions = ${JSON.stringify(agent.prompt)}`,
      "",
    ].join("\n");
    const path = join(dir, `${createHash("sha256").update(toml).digest("hex").slice(0, 16)}.toml`);
    await writeFile(path, toml);
    roles[name] = { description: agent.description, config_file: path };
  }
  return roles;
}

/** The rewinds waiting on one thread. */
interface RewindQueue {
  last: Promise<unknown>;
  /** Turns whose files one of them began to put back. Any still on the thread were kept when it failed. */
  undone: Set<string>;
}

/** Codex through `codex app-server`. */
export class CodexEngine implements Engine {
  readonly provider = "codex" as const;
  private client?: Promise<CodexClient>;
  /** Stops the newest app-server, whether or not it has finished starting. */
  private stopping?: AbortController;
  /** Settles when the last app-server is gone. Until then it holds its threads, and the next one can't open them. */
  private leaving?: Promise<void>;
  private readonly threads = new Set<CodexThread>();
  /** How many threads are being started, resumed or forked. */
  private openings = 0;
  /** Each thread's rewinds, until the last one asked for ends. */
  private readonly rewinds = new Map<string, RewindQueue>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly logins = new Map<string, (outcome: { success: boolean; error?: string }) => void>();
  private verified?: Promise<void>;
  private closed = false;

  constructor(readonly options: CodexEngineOptions = {}) {}

  /**
   * For a request OpenAI's servers have to answer. When one times out, the connection stays open for the
   * turns running on it; with none running it's closed, so an app-server that is stuck gets replaced.
   */
  private readonly whileTurnsRun = { keepOpen: () => [...this.threads].some((thread) => thread.activeTurn !== undefined) };

  async availability(): Promise<Availability> {
    let client: CodexClient;
    try {
      client = await this.connection();
    } catch (error) {
      if (error instanceof RuntimeCompatibilityError) {
        return { provider: "codex", ready: false, reason: "unsupported-version", message: error.message };
      }
      if (error instanceof RuntimeAuthError) return this.authAvailability(error);
      const missing = /ENOENT/u.test(String((error as Error)?.message)) || ((error as Error)?.cause as NodeJS.ErrnoException)?.code === "ENOENT";
      return missing
        ? { provider: "codex", ready: false, reason: "missing-executable", message: "Codex is not installed. Install it with `npm install -g @openai/codex`." }
        : { provider: "codex", ready: false, reason: "probe-failed", message: `Codex did not start: ${(error as Error)?.message ?? "unknown error"}` };
    }
    const account = await client.request<GetAccountResponse>("account/read", {}, this.whileTurnsRun).catch(() => undefined);
    return { ...accountAvailability(account, this.options.requireSubscription !== false), version: client.serverVersion };
  }

  async capabilities(): Promise<Capabilities> {
    return structuredClone(CODEX_CAPABILITIES);
  }

  runtimeVersion(options: RuntimeCheckOptions = {}): Promise<RuntimeVersionStatus> {
    return runtimeVersion("codex", { ...options, executable: this.options.executable, env: this.options.env, minimumVersion: this.options.minimumVersion });
  }

  updateRuntime(options: RuntimeUpdateOptions = {}): Promise<RuntimeUpdateResult> {
    return updateRuntime("codex", { ...options, executable: this.options.executable, env: this.options.env, minimumVersion: this.options.minimumVersion });
  }

  async models(): Promise<ModelInfo[]> {
    const client = await this.connection();
    const models: ModelInfo[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const response: ModelListResponse = await client.request<ModelListResponse>("model/list", { includeHidden: true, ...(cursor ? { cursor } : {}) });
      models.push(...response.data.map(codexModelInfo));
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    return models;
  }

  async usage(): Promise<UsageReport> {
    const client = await this.connection();
    const account = await client.request<GetAccountResponse>("account/read", {}, this.whileTurnsRun).catch((error: unknown) => {
      // One timeout is enough to wait for; the limits come over the same network.
      if (error instanceof RuntimeConnectionError) throw error;
      return undefined;
    });
    const plan = account?.account?.type === "chatgpt" ? String(account.account.planType) : undefined;
    if (account?.account && account.account.type !== "chatgpt") return { provider: "codex", checkedAt: new Date(), available: false, windows: [] };
    const limits = await client.request<GetAccountRateLimitsResponse>("account/rateLimits/read", {}, this.whileTurnsRun);
    return codexUsage(limits, plan);
  }

  async commands(options: { cwd?: string } = {}): Promise<CommandInfo[]> {
    const client = await this.connection();
    const cwd = options.cwd ?? this.options.cwd ?? homedir();
    if (!isAbsolute(cwd)) throw new AgentEngineError("commands() needs an absolute cwd.");
    const skills = await client.request<SkillsListResponse>("skills/list", { cwds: [cwd] });
    return codexCommands(skills);
  }

  async startThread(options: ThreadOptions): Promise<Thread> {
    return this.opened(new CodexThread(this, options));
  }

  async resumeThread(threadId: string, options: ThreadOptions): Promise<Thread> {
    return this.opened(new CodexThread(this, options, threadId));
  }

  async forkThread(threadId: string, options: ForkOptions): Promise<Thread> {
    return this.opened(new CodexThread(this, options), { fromThreadId: threadId, ...(options.throughTurnId ? { throughTurnId: options.throughTurnId } : {}) });
  }

  private async opened(thread: CodexThread, source?: OpenSource): Promise<Thread> {
    this.openings += 1;
    try {
      await thread.open(source);
    } finally {
      this.openings -= 1;
    }
    this.threads.add(thread);
    return thread;
  }

  async deleteThread(threadId: string, _options: { cwd: string }): Promise<void> {
    const client = await this.connection();
    const owner = [...this.threads].find((thread) => thread.id === threadId);
    // Subagents this engine saw, and any Codex still records from earlier runs.
    const ids = [...new Set([...(owner?.subagentIds ?? []), ...(await descendantThreadIds(client, threadId)), threadId])];
    if (owner) await owner.close();
    for (const id of ids) {
      await client.request("thread/delete", { threadId: id }).catch((error: unknown) => {
        // A thread already deleted, or never written, is the outcome asked for.
        if (!(error instanceof CodexRpcError) || !/not found|no rollout found|no such|does not exist|unknown thread/iu.test(error.message)) throw error;
      });
    }
  }

  async listThreads(options: ListThreadsOptions = {}): Promise<ThreadSummary[]> {
    const client = await this.connection();
    const limit = options.limit ?? 50;
    const archived = options.archived ?? false;
    const list = async (useStateDbOnly: boolean): Promise<ThreadSummary[]> => {
      const threads: ThreadSummary[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20 && threads.length < limit; page += 1) {
        const params: ThreadListParams = {
          limit: Math.min(100, limit - threads.length),
          sortKey: "updated_at",
          archived,
          // Subagents are listed under their parent, not as threads of their own.
          sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.search ? { searchTerm: options.search } : {}),
          ...(useStateDbOnly ? { useStateDbOnly } : {}),
          ...(cursor ? { cursor } : {}),
        };
        const response: ThreadListResponse = await client.request<ThreadListResponse>("thread/list", params);
        // The database has a folder's resolved path (`/private/tmp` for `/tmp`), so a list for one folder gives it back as asked.
        threads.push(...response.data.map((thread) => ({ ...codexThreadSummary(thread, archived), ...(options.cwd ? { cwd: options.cwd } : {}) })));
        cursor = response.nextCursor;
        if (!cursor) break;
      }
      return threads.slice(0, limit);
    };
    // By default Codex reads its session files on every call, which takes seconds on a large store. Its
    // database answers at once, and Codex's own client uses it the same way: the files are read for
    // archived threads, which the database can miss, when it can't be read, and when it knows of no
    // thread. A search that matches nothing stays with the database: people type searches a letter at
    // a time, and reading the files would add seconds to each one with no match.
    if (archived) return list(false);
    const known = await list(true).catch((error: unknown) => {
      if (error instanceof CodexRpcError) return undefined;
      throw error;
    });
    return known && (known.length || options.search) ? known : list(false);
  }

  async readThread(threadId: string, _options: { cwd: string }): Promise<ThreadHistory> {
    const client = await this.connection();
    const response = await client.request<ThreadReadResponse>("thread/read", { threadId, includeTurns: false });
    return { ...codexThreadSummary(response.thread), turns: await threadTurns(client, threadId) };
  }

  async renameThread(threadId: string, title: string, _options: { cwd: string }): Promise<void> {
    const client = await this.connection();
    await client.request("thread/name/set", { threadId, name: title });
  }

  async archiveThread(threadId: string, _options: { cwd: string }): Promise<void> {
    const client = await this.connection();
    await client.request("thread/archive", { threadId });
  }

  async unarchiveThread(threadId: string, _options: { cwd: string }): Promise<void> {
    const client = await this.connection();
    await client.request("thread/unarchive", { threadId });
  }

  async login(options: { method?: "browser" | "device-code" } = {}): Promise<LoginFlow> {
    const client = await this.connection({ signedOutOk: true });
    const response = await client.request<LoginAccountResponse>("account/login/start", { type: options.method === "device-code" ? "chatgptDeviceCode" : "chatgpt" });
    if (response.type !== "chatgpt" && response.type !== "chatgptDeviceCode") throw new AgentEngineError(`Codex started an unexpected sign-in: ${response.type}.`);
    const loginId = response.loginId;
    const done = new Promise<{ success: boolean; error?: string }>((resolve) => this.logins.set(loginId, resolve));
    return {
      url: response.type === "chatgpt" ? response.authUrl : response.verificationUrl,
      ...(response.type === "chatgptDeviceCode" ? { code: response.userCode } : {}),
      done,
      cancel: async () => {
        await client.request("account/login/cancel", { loginId }).catch(() => undefined);
        this.logins.get(loginId)?.({ success: false, error: "cancelled" });
        this.logins.delete(loginId);
      },
    };
  }

  async logout(): Promise<void> {
    const client = await this.connection({ signedOutOk: true });
    await client.request("account/logout", undefined);
  }

  async prewarm(_options?: ThreadOptions): Promise<void> {
    await this.connection();
  }

  async searchFiles(query: string, options: { cwd: string; limit?: number }): Promise<FileMatch[]> {
    if (!isAbsolute(options.cwd)) throw new AgentEngineError("searchFiles() needs an absolute cwd.");
    const client = await this.connection();
    const response = await client.request<FuzzyFileSearchResponse>("fuzzyFileSearch", { query, roots: [options.cwd], cancellationToken: null });
    return response.files
      .map((file) => ({ path: file.path, score: file.score, ...(file.indices ? { indices: [...file.indices] } : {}) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 50);
  }

  async config(options: { cwd?: string } = {}): Promise<EffectiveConfig> {
    const client = await this.connection();
    const response = await client.request<ConfigReadResponse>("config/read", { includeLayers: true, ...(options.cwd ? { cwd: options.cwd } : {}) });
    return {
      provider: "codex",
      values: (response.config ?? {}) as Record<string, unknown>,
      ...(response.layers ? {
        sources: [...response.layers].reverse().map((layer) => {
          const source = layer.name as { type: string; file?: string; dotCodexFolder?: string };
          const path = source.file ?? source.dotCodexFolder;
          return { name: source.type, ...(path ? { path } : {}), values: (layer.config ?? {}) as Record<string, unknown> };
        }),
      } : {}),
    };
  }

  async plugins(options: { cwd?: string } = {}): Promise<PluginInfo[]> {
    const client = await this.connection();
    const response = await client.request<PluginListResponse>("plugin/list", options.cwd ? { cwds: [options.cwd] } : {});
    return response.marketplaces.flatMap((marketplace) => marketplace.plugins.map((plugin) => {
      const ui = plugin.interface as { shortDescription?: string | null; displayName?: string | null } | null;
      return {
        id: plugin.id,
        name: ui?.displayName ?? plugin.name,
        ...(ui?.shortDescription ? { description: ui.shortDescription } : {}),
        installed: plugin.installed,
        enabled: plugin.enabled,
        marketplace: marketplace.name,
        ...(plugin.localVersion ?? plugin.version ? { version: (plugin.localVersion ?? plugin.version)! } : {}),
      };
    }));
  }

  async installPlugin(plugin: { name: string; marketplace?: string }): Promise<void> {
    const client = await this.connection();
    await client.request("plugin/install", { pluginName: plugin.name, ...(plugin.marketplace ? { remoteMarketplaceName: plugin.marketplace } : {}) });
  }

  async uninstallPlugin(pluginId: string): Promise<void> {
    const client = await this.connection();
    await client.request("plugin/uninstall", { pluginId });
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<void> {
    const client = await this.connection();
    await client.request("skills/config/write", { name, enabled });
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The MCP servers the app-server process loaded, their state and tool names,
   * before any thread starts: for checking a launch (servers disabled, a
   * required server up) without creating a thread. No model call.
   */
  async mcpStatus(): Promise<McpServerState[]> {
    return listMcpServers(await this.connection());
  }

  async close(): Promise<void> {
    this.closed = true;
    await closeThreads(this.threads);
    // Also stops one that is still starting, which could otherwise take a whole request timeout to give up.
    this.stopping?.abort();
    const client = await this.client?.catch(() => undefined);
    await client?.close();
    this.client = undefined;
    for (const resolve of this.logins.values()) resolve({ success: false, error: "The engine closed." });
    this.logins.clear();
    // Until the app-server is gone it holds its threads, and another engine couldn't open them.
    await this.leaving;
  }

  /**
   * @internal Runs a thread's rewinds one after another, whichever handle on it asked. Two at once would
   * each undo the edits of turns they both drop, and the second undo can hit the same text elsewhere.
   * They share `undone`: each adds the turns it is about to undo, and looks there for ones already done.
   */
  rewindInTurn<T>(threadId: string, rewind: (undone: Set<string>) => Promise<T>): Promise<T> {
    const queue: RewindQueue = this.rewinds.get(threadId) ?? { last: Promise.resolve(), undone: new Set() };
    const next = () => rewind(queue.undone);
    const mine = queue.last.then(next, next);
    queue.last = mine;
    this.rewinds.set(threadId, queue);
    const ended = () => {
      if (queue.last === mine) this.rewinds.delete(threadId);
    };
    mine.then(ended, ended);
    return mine;
  }

  /** @internal Whether a turn is running on a thread, whichever handle on it started the turn. */
  turnRunning(threadId: string): boolean {
    return [...this.threads].some((thread) => thread.id === threadId && thread.activeTurn !== undefined);
  }

  /** @internal Tells every handle on a thread that it dropped turns. */
  rewound(threadId: string): void {
    for (const thread of this.threads) if (thread.id === threadId) thread.rewound();
  }

  /** @internal Whether the engine is closing, and its app-server with it. */
  get closing(): boolean {
    return this.closed;
  }

  /** @internal Forgets a closed thread. */
  forget(thread: CodexThread): void {
    this.threads.delete(thread);
  }

  /**
   * @internal The shared app-server connection, started on first use and again
   * after a crash. `signedOutOk` lets sign-in itself connect without one.
   */
  async connection(options: { signedOutOk?: boolean } = {}): Promise<CodexClient> {
    if (this.closed) throw new AgentEngineError("This Codex engine is closed.");
    if (!this.client) {
      const connecting = this.connect();
      this.client = connecting;
      this.verified = undefined;
      connecting.catch(() => {
        if (this.client === connecting) this.client = undefined;
      });
    }
    const client = await this.client;
    if (!options.signedOutOk && this.options.requireSubscription !== false) await this.verifySubscription(client);
    return client;
  }

  /** Checks once per connection that Codex is signed in on a subscription; sign-in itself may connect without one. */
  private verifySubscription(client: CodexClient): Promise<void> {
    if (!this.verified) {
      const checking = (async () => {
        const account = await client.request<GetAccountResponse>("account/read", {}).catch(() => undefined);
        const state = accountAvailability(account, true);
        if (!state.ready) throw new RuntimeAuthError(state.message, { cause: state });
      })();
      this.verified = checking;
      // A failed check is asked again next time, after the user has signed in.
      checking.catch(() => {
        if (this.verified === checking) this.verified = undefined;
      });
    }
    return this.verified;
  }

  /**
   * @internal Whether the app-server has to stay although it won't stop a turn of `thread`'s: it still
   * answers, and another thread is busy on it. The other threads would lose their turns with it.
   */
  async neededBeyond(thread: CodexThread, client: CodexClient): Promise<boolean> {
    // Another handle on the same thread shows the same turn.
    const others = [...this.threads].filter((other) => other.id !== thread.id);
    const busy = async () => {
      if (this.openings > 0 || others.some((other) => other.activeTurn)) return true;
      // One at a time: an app can have hundreds of threads open, and one yes is enough.
      for (const other of others) if (await other.hasWork()) return true;
      return false;
    };
    const answers = client.request("thread/loaded/list", {}, { keepOpen: () => true }).then(() => true, (error: unknown) => error instanceof CodexRpcError);
    return keepsProcess(busy(), answers);
  }

  private async connect(): Promise<CodexClient> {
    const { signal } = (this.stopping = new AbortController());
    if (this.leaving) await Promise.race([this.leaving, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
    if (signal.aborted) throw new RuntimeConnectionError("Codex was stopped before it had started.");
    const client = await CodexClient.connect({
      signal,
      cwd: this.options.cwd ?? homedir(),
      env: codexEnvironment(this.options),
      ...(this.options.executable ? { executable: this.options.executable } : {}),
      ...(this.options.launch ? { launch: this.options.launch } : {}),
      ...(this.options.minimumVersion ? { minimumVersion: this.options.minimumVersion } : {}),
      ...(this.options.requestTimeoutMs ? { requestTimeoutMs: this.options.requestTimeoutMs } : {}),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      clientName: this.options.clientName ?? "agent-engines",
      onServerRequest: (request) => this.serverRequest(request),
    });
    client.onNotification((notification) => this.route(notification));
    client.onClose((error) => {
      // The next call starts a fresh child; threads resume themselves on it.
      this.client = undefined;
      const leaving = goneBy(client.exited).then(() => {
        if (this.leaving === leaving) this.leaving = undefined;
      });
      this.leaving = leaving;
      for (const thread of this.threads) thread.lost(error);
    });
    return client;
  }

  private authAvailability(error: RuntimeAuthError): Availability {
    const state = error.cause as Availability | undefined;
    return state ?? { provider: "codex", ready: false, reason: "signed-out", message: error.message };
  }

  private route(notification: CodexNotification): void {
    this.engineEvent(notification);
    const raw = (notification.params as { threadId?: unknown } | undefined)?.threadId;
    const threadId = raw === null ? undefined : raw;
    for (const thread of this.threads) {
      if (threadId === undefined || thread.owns(threadId)) thread.handle(notification);
    }
  }

  /** Account changes and thread-less notices, for `subscribe`. */
  private engineEvent(notification: CodexNotification): void {
    const p = (notification.params ?? {}) as Record<string, any>;
    let event: EngineEvent | undefined;
    switch (notification.method) {
      case "account/updated":
        event = { type: "account.changed", provider: "codex", signedIn: p.authMode != null, ...(p.planType ? { plan: String(p.planType) } : {}) };
        break;
      case "account/login/completed": {
        const resolve = typeof p.loginId === "string" ? this.logins.get(p.loginId) : undefined;
        if (resolve) {
          this.logins.delete(p.loginId);
          resolve({ success: p.success === true, ...(typeof p.error === "string" && p.error ? { error: p.error } : {}) });
        }
        return;
      }
      case "warning":
        if (p.threadId == null && typeof p.message === "string") event = { type: "notice", provider: "codex", kind: "warning", message: p.message, raw: p };
        break;
      case "configWarning":
        event = { type: "notice", provider: "codex", kind: "config", message: String(p.summary ?? ""), ...(p.details ? { details: String(p.details) } : {}), raw: p };
        break;
      case "deprecationNotice":
        event = { type: "notice", provider: "codex", kind: "deprecation", message: String(p.summary ?? ""), ...(p.details ? { details: String(p.details) } : {}), raw: p };
        break;
    }
    if (!event) return;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A consumer's listener must not break the engine.
      }
    }
  }

  private async serverRequest(request: { id: number | string; method: string; params: unknown }): Promise<unknown> {
    const params = (request.params ?? {}) as { threadId?: string; turnId?: string; callId?: string; tool?: string; namespace?: string | null; arguments?: unknown };
    if (request.method === "item/tool/call") {
      if (!this.options.onToolCall) return undefined;
      try {
        const result = await this.options.onToolCall({
          threadId: String(params.threadId),
          turnId: String(params.turnId),
          callId: String(params.callId),
          tool: String(params.tool),
          namespace: params.namespace ?? null,
          arguments: params.arguments,
        });
        return { contentItems: toolContentItems(result), success: result.success };
      } catch {
        return { contentItems: [{ type: "inputText", text: "The tool call could not be completed." }], success: false };
      }
    }
    const thread = [...this.threads].find((candidate) => candidate.owns(params.threadId));
    return thread?.request(request.id, request.method, request.params);
  }
}

/**
 * Every subagent thread spawned under `threadId`, at any depth, as Codex records
 * them. Empty when the runtime cannot say, so callers fall back to what they saw.
 */
async function descendantThreadIds(client: CodexClient, threadId: string): Promise<string[]> {
  const threads = [...await subagentThreads(client, threadId), ...await subagentThreads(client, threadId, { archived: true })];
  return [...new Set(threads.map((thread) => thread.id))];
}

/** Turns to ask for in one page of history when Codex's own page is too large to read: each size is tried in turn. */
const SMALLER_HISTORY_PAGES = [10, 1] as const;

/** Turns in a page of history when no limit is given. */
const DEFAULT_HISTORY_PAGE = 25;

/**
 * Every turn of a thread with its items, oldest first; with `newest`, newest first and back to that turn,
 * which should be `count` turns from the end. `itemsView: "notLoaded"` gives the turns without their entries, which on a long thread
 * is kilobytes rather than megabytes. Codex sends a page as one message, so a page over the client's
 * limit is asked for again with fewer turns, and pages grow again once smaller ones have fitted for a
 * while. Rejects with `CodexResponseTooLargeError` when a single turn is over the limit, and when the
 * `backTo` turn isn't there, so a caller never takes the whole thread for the turns after it.
 */
async function threadTurns(
  client: CodexClient,
  threadId: string,
  options: { itemsView?: "full" | "notLoaded"; newest?: { backTo: string; count: number } } = {},
): Promise<HistoryTurn[]> {
  const turns: HistoryTurn[] = [];
  const { newest } = options;
  /** Turns in the largest page to ask for; undefined leaves it to Codex. */
  const most = newest ? SMALLER_HISTORY_PAGES[0] : undefined;
  let limit: number | undefined = most;
  /** Pages that must fit before a bigger one is tried. Each page that doesn't fit doubles it, so few are asked for in vain. */
  let patience = 1;
  let fitted = 0;
  let cursor: string | null = null;
  /** Cursors already followed, so a repeated one ends the read rather than looping. */
  const followed = new Set<string>();
  for (;;) {
    // No turn past the one looked for is asked for, unless turns have gone since they were counted.
    const asked = newest && limit ? Math.min(limit, Math.max(1, newest.count - turns.length)) : limit;
    let response: ThreadTurnsListResponse;
    try {
      response = await client.request<ThreadTurnsListResponse>("thread/turns/list", {
        threadId,
        sortDirection: newest ? "desc" : "asc",
        itemsView: options.itemsView ?? "full",
        ...(asked ? { limit: asked } : {}),
        ...(cursor ? { cursor } : {}),
      });
    } catch (error) {
      const smaller = error instanceof CodexResponseTooLargeError ? SMALLER_HISTORY_PAGES.find((size) => asked === undefined || size < asked) : undefined;
      if (smaller === undefined) throw error;
      limit = smaller;
      patience *= 2;
      fitted = 0;
      continue;
    }
    fitted += 1;
    if (limit !== undefined && limit !== most && fitted >= patience) {
      // Codex can read a thread's whole session file for each page, so a long history shouldn't stay on tiny ones.
      limit = limit * 2 < (most ?? DEFAULT_HISTORY_PAGE) ? limit * 2 : most;
      fitted = 0;
    }
    for (const turn of response.data) {
      turns.push({
        id: turn.id,
        status: turn.status === "inProgress" ? "running" : turn.status,
        entries: turn.items.flatMap((item) => transcriptEntries(item as Record<string, any>)),
        ...(typeof turn.startedAt === "number" ? { startedAt: new Date(turn.startedAt * 1000) } : {}),
      });
      if (newest?.backTo === turn.id) return turns;
    }
    cursor = response.nextCursor;
    if (!cursor || followed.has(cursor)) break;
    followed.add(cursor);
  }
  if (newest) throw new AgentEngineError(`Turn ${newest.backTo} is no longer on this thread.`);
  return turns;
}

/** Every MCP server's state, process-wide or as one thread sees them. */
async function listMcpServers(client: CodexClient, threadId?: string): Promise<McpServerState[]> {
  const servers: McpServerState[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const response: ListMcpServerStatusResponse = await client.request<ListMcpServerStatusResponse>("mcpServerStatus/list", {
      ...(threadId ? { threadId } : {}), detail: "toolsAndAuthOnly", ...(cursor ? { cursor } : {}),
    });
    for (const server of response.data) {
      servers.push({ name: server.name, status: String((server as { runtimeStatus?: unknown }).runtimeStatus ?? "unknown"), tools: Object.keys(server.tools ?? {}) });
    }
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  return servers;
}

/** Servers this large (connector apps) are named with a count rather than listed tool by tool. */
const MAX_LISTED_TOOLS = 60;

/** One line per MCP server with tools, each tool as Codex names it: `mcp__<server>__<tool>`. */
export function mcpToolLines(servers: McpServerState[]): string[] {
  const name = (part: string) => part.replace(/[^A-Za-z0-9_]/gu, "_") || "_";
  const namespace = (server: McpServerState) => name(server.name).startsWith("mcp__") ? name(server.name) : `mcp__${name(server.name)}`;
  const available = servers.filter((server) => server.tools.length && (server.status === "connected" || server.status === "unknown"));
  const counts = new Map<string, number>();
  for (const server of available) for (const tool of server.tools) {
    const callable = `${namespace(server)}__${name(tool)}`;
    counts.set(callable, (counts.get(callable) ?? 0) + 1);
  }
  return available.map((server) => {
    const prefix = `${namespace(server)}__`;
    const tools = [...server.tools].sort().map((tool) => `${prefix}${name(tool)}`);
    const label = JSON.stringify(server.name);
    // Codex hashes colliding or overlong names; raw inventory cannot tell us those callable names.
    if (server.name === "codex_apps" || available.some((other) => other !== server && namespace(other) === namespace(server)) || tools.some((tool) => tool.length > 128 || counts.get(tool)! > 1)) {
      return `- ${label}: ${tools.length} tools; filter ALL_TOOLS for this server's callable names`;
    }
    return tools.length > MAX_LISTED_TOOLS
      ? `- ${label}: ${tools.length} tools, named ${prefix}<tool>; filter ALL_TOOLS for these`
      : `- ${label}: ${tools.join(", ")}`;
  });
}

/** Availability from `account/read`. */
function accountAvailability(response: GetAccountResponse | undefined, requireSubscription: boolean): Availability {
  const account = response?.account;
  if (!account) {
    return { provider: "codex", ready: false, reason: "signed-out", message: "Codex is not signed in. Run `codex login` and sign in with ChatGPT." };
  }
  if (account.type === "chatgpt") {
    return {
      provider: "codex",
      ready: true,
      reason: "ready",
      message: "Codex is signed in with ChatGPT.",
      account: { kind: "subscription", plan: String(account.planType), ...(account.email ? { email: account.email } : {}) },
    };
  }
  const kind = account.type === "apiKey" ? "api-key" : "other";
  if (requireSubscription) {
    return {
      provider: "codex",
      ready: false,
      reason: "api-key",
      message: "Codex is signed in with an API key, which bills per token. Run `codex login` and sign in with ChatGPT instead.",
      account: { kind },
    };
  }
  return { provider: "codex", ready: true, reason: "ready", message: "Codex is signed in.", account: { kind } };
}

/** One try at opening a thread. `late` once it's over, so whatever still arrives for it is nobody's. */
interface OpenAttempt {
  late: boolean;
}

/** How `open` reaches the thread: a fork of another, or (by default) start or resume. */
interface OpenSource {
  fromThreadId: string;
  throughTurnId?: string;
}

/** What Stop can do here. */
const STOP = { name: "Codex", scopes: CODEX_CAPABILITIES.stopScopes };

/**
 * Longest a turn stays open once Codex has said its thread is idle. That comes just before the turn's end,
 * so past this the end was missed, and it's read from the thread instead.
 */
const IDLE_LIMIT_MS = 2_000;

/** How often, and how many times, a turn Codex says isn't running is asked to stop before that's taken as its end. */
const STOP_RETRY_MS = 250;
const STOP_TRIES = 8;

/** How often a Stop that came before Codex started the turn looks whether it has. */
const START_POLL_MS = 20;

/** Longest a steer waits to learn whether it names a skill. */
const SKILLS_LIMIT_MS = 2_000;

/** Options `planChange` settles itself, and those Codex ignores. */
const PLANNED_APART = new Set<keyof ThreadOptions>([
  "model", "effort", "fastMode", "serviceTier", "mode", "access", "outputSchema", "instructions", "cwd", "limits", "mcpServers", "codex",
  "claude", "env", "fallbackModels", "promptSuggestions", "progressSummaries",
]);

/** `codex` options that are only read when a thread is created. */
const AT_CREATION = new Set(["dynamicTools", "ephemeral", "listMcpTools"]);

/** Whether Codex turned a request down because it no longer has the thread loaded. */
const isUnloaded = (error: unknown) => error instanceof CodexRpcError && /thread not (?:found|loaded)/iu.test(error.message);

/** Whether Codex turned down a stop because the turn isn't running: nothing is, or the turn before is still winding down. */
const isNotRunning = (error: unknown) => error instanceof CodexRpcError && /no active turn|expected active turn id/iu.test(error.message);

/** The skill names a message could be naming, as `$name`. */
function namedSkills(input: TurnInput): string[] {
  return [...inputParts(input).text.matchAll(/\$([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*)/gu)].map((match) => match[1]!);
}

/** How a turn that Codex didn't end is ended. */
type Outcome = { status: "interrupted" } | { status: "failed"; error: TurnError };

/** One Codex thread and the subagent threads it spawns. */
class CodexThread implements Thread {
  readonly provider = "codex" as const;
  id: string;
  private normalizer: CodexNormalizer;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly pendingRequests = new Map<string, PendingCodexRequest>();
  private current?: TurnHandle;
  private loadedOn?: CodexClient;
  /** The thread being reopened, shared by every call that needs it. */
  private opening?: Promise<void>;
  private closed = false;
  /** What became of every steer this thread sent. */
  private readonly steers: SteerLedger;
  /** The turn that was asked to stop, until it ends. */
  private stopAsked?: TurnHandle;
  /** How a turn being ended by force ends, if its app-server goes meanwhile. */
  private forced?: { turn: TurnHandle; outcome: Outcome };
  /**
   * A turn that ended here by force while Codex carries on with it, on an app-server other threads are
   * using. Until Codex lets go, nothing else can run on the thread. Its ID is unknown until Codex says.
   */
  private stuck?: { turn: TurnHandle; turnId?: string };
  /**
   * The last turn Codex said it had started. It takes a turn a moment before that, and until then says the
   * turn isn't running and lists it as interrupted, though it's about to run.
   */
  private startedTurn?: string;
  /** The turn whose end was read from the thread. Codex's own word of it may still come. */
  private settledTurn?: string;
  /** Running since Codex said the thread is idle while a turn is still open here. */
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** The options as they were when the thread opened, for `planChange`. */
  private readonly openedWith: ReturnType<typeof optionKeys>;
  private readonly openedWithCodex: ReturnType<typeof optionKeys>;
  /** The model the app asked for, which the thread is reopened with. */
  private requestedModel?: string;
  /** The model serving the thread, as Codex reported it; plan mode settings name it. */
  private model?: string;
  /** The model Codex last took for the thread. A turn can be stopped after it set `model` and before Codex heard of it. */
  private acceptedModel?: string;
  private access?: Access;
  private accessChanged = false;
  private mode?: ThreadMode;
  /** The effort later turns use: the thread's, until a turn names another. */
  private effort?: string;
  /** The mode last sent to Codex on this connection. */
  private appliedMode?: ThreadMode;
  private checkpoints?: Promise<CheckpointStore | undefined>;
  private requestedServiceTier?: string | null;
  private tierSelection: ServiceTierSelection = {};
  private tierReportedFor?: TurnHandle;

  constructor(
    private readonly engine: CodexEngine,
    private readonly options: ThreadOptions,
    resumeId?: string,
  ) {
    if (!isAbsolute(options.cwd)) throw new AgentEngineError("A thread needs an absolute cwd.");
    if (options.limits && Object.values(options.limits).some((value) => value !== undefined)) {
      throw new UnsupportedFeatureError("enforce turn limits", "Codex", "use a goal's token budget, or time the turn in the app");
    }
    stopSettings(options.interrupt, undefined, STOP);
    this.id = resumeId ?? "";
    this.normalizer = new CodexNormalizer(this.id);
    this.steers = new SteerLedger((steerId, status, turnId) => this.dispatch({ threadId: this.id, turnId, type: "steer.updated", steerId, status }));
    this.openedWith = optionKeys(options);
    this.openedWithCodex = optionKeys((options.codex ?? {}) as ThreadOptions);
    this.requestedModel = options.model;
    this.access = options.access;
    this.mode = options.mode;
    this.effort = options.effort;
    this.requestedServiceTier = requestedTier(options);
  }

  get serviceTier(): ServiceTierSelection {
    return { ...this.tierSelection };
  }

  get activeTurn(): Turn | undefined {
    return this.current && !this.current.done ? this.current : undefined;
  }

  get subagentIds(): string[] {
    return this.normalizer.subagentIds;
  }

  owns(threadId: unknown): boolean {
    return Boolean(this.id) && this.normalizer.owns(threadId);
  }

  /** Starts, resumes or forks the thread on the current connection, in the time it may take. */
  async open(source?: OpenSource): Promise<void> {
    const attempt: OpenAttempt = { late: false };
    try {
      await new OpenDeadline(this.options.openTimeoutMs, "Codex").race(this.load(attempt, source));
    } finally {
      attempt.late = true;
    }
  }

  private async load(attempt: OpenAttempt, source?: OpenSource): Promise<void> {
    const client = await this.engine.connection();
    const { options } = this;
    const config: Record<string, unknown> = { ...(options.codex?.config ?? {}) };
    if (options.mcpServers) config.mcp_servers = mcpConfig(options.mcpServers);
    if (options.agents && Object.keys(options.agents).length) config.agents = { ...(config.agents as object | undefined), ...(await agentRoles(options.agents)) };
    if (options.additionalDirectories?.length) {
      const existing = (config.sandbox_workspace_write ?? {}) as Record<string, unknown>;
      config.sandbox_workspace_write = { ...existing, writable_roots: [...((existing.writable_roots as string[] | undefined) ?? []), ...options.additionalDirectories] };
    }
    const shared = {
      ...(this.requestedModel ? { model: this.requestedModel } : {}),
      cwd: options.cwd,
      ...threadAccess(options.access),
      ...(options.codex?.approvalPolicy ? { approvalPolicy: options.codex.approvalPolicy } : {}),
      ...(options.codex?.sandbox ? { sandbox: options.codex.sandbox } : {}),
      ...(options.codex?.approvalsReviewer ? { approvalsReviewer: options.codex.approvalsReviewer } : {}),
      ...(Object.keys(config).length ? { config: config as ThreadStartParams["config"] } : {}),
      ...(options.instructions ? { developerInstructions: options.instructions } : {}),
      ...(options.codex?.baseInstructions ? { baseInstructions: options.codex.baseInstructions } : {}),
      ...(this.requestedServiceTier !== undefined ? { serviceTier: this.requestedServiceTier } : {}),
    };
    const fresh = !this.id;
    const response = await this.requestThread(client, shared, source).catch((error: unknown) => {
      if (error instanceof CodexRpcError && /active writer/iu.test(error.message)) throw new ThreadInUseError(source?.fromThreadId ?? this.id, { cause: error });
      throw error;
    });
    if (attempt.late) {
      // Nobody is waiting for this one any more. A new thread would stay loaded with no one to close it.
      if (fresh) await client.request("thread/unsubscribe", { threadId: response.thread.id }).catch(() => undefined);
      return;
    }
    if (fresh) {
      this.id = response.thread.id;
      this.normalizer = new CodexNormalizer(this.id, { fresh: !source });
    }
    if (this.requestedModel && options.strictModel !== false && response.model !== this.requestedModel) {
      throw new RuntimeModelSubstitutionError(this.requestedModel, response.model);
    }
    this.model = this.acceptedModel = response.model;
    const accepted = typeof response.serviceTier === "string" || response.serviceTier === null ? response.serviceTier : undefined;
    this.tierSelection = tierSelection(this.requestedServiceTier, accepted);
    this.dispatch({ threadId: this.id, turnId: "", type: "service-tier.updated", scope: "thread", serviceTier: this.serviceTier });
    if (this.tierSelection.mismatch) {
      this.dispatch({ threadId: this.id, turnId: "", type: "notice", kind: "warning", message: `Codex accepted service tier ${JSON.stringify(accepted)}; ${JSON.stringify(this.requestedServiceTier)} was requested.` });
    }
    this.loadedOn = client;
    this.appliedMode = undefined;
    if (fresh || source) {
      if (options.title) await client.request("thread/name/set", { threadId: this.id, name: options.title });
      if (options.seed && !source) {
        const items = responsesItems(options.seed);
        if (items.length) await client.request("thread/inject_items", { threadId: this.id, items });
      }
      if (options.codex?.listMcpTools) await this.injectMcpToolNames(client).catch((error: unknown) => {
        if (client.isClosed) throw error;
      });
    }
  }

  /** Asks Codex to start, resume or fork the thread. */
  private requestThread(client: CodexClient, shared: Partial<ThreadStartParams & ThreadForkParams & ThreadResumeParams>, source?: OpenSource): Promise<ThreadStartResponse | ThreadForkResponse> {
    const { codex, strictModel } = this.options;
    if (source) {
      const params: ThreadForkParams = {
        ...shared,
        threadId: source.fromThreadId,
        excludeTurns: true,
        ephemeral: codex?.ephemeral ?? false,
        ...(source.throughTurnId ? { lastTurnId: source.throughTurnId } : {}),
      };
      return client.request<ThreadForkResponse>("thread/fork", params);
    }
    if (!this.id) {
      const params: ThreadStartParams = {
        ...shared,
        allowProviderModelFallback: strictModel === false,
        ephemeral: codex?.ephemeral ?? false,
        ...(codex?.dynamicTools ? { dynamicTools: codex.dynamicTools as ThreadStartParams["dynamicTools"] } : {}),
      };
      return client.request<ThreadStartResponse>("thread/start", params);
    }
    const params: ThreadResumeParams = { ...shared, threadId: this.id, excludeTurns: true };
    return client.request<ThreadStartResponse>("thread/resume", params);
  }

  /**
   * Tells the model the thread's MCP tools by name. Codex defers most of them
   * behind `ALL_TOOLS`, so without this a model searches for a tool it was told
   * to use before it can call it.
   */
  private async injectMcpToolNames(client: CodexClient): Promise<void> {
    const lines = mcpToolLines(await listMcpServers(client, this.id));
    if (!lines.length) return;
    const text = [
      "MCP tools for this thread. Call the listed names directly in `tools`; where only a count is shown, filter `ALL_TOOLS` to find the callable names:",
      ...lines,
    ].join("\n");
    await client.request("thread/inject_items", { threadId: this.id, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }] });
  }

  run(input: TurnInput, turnOptions: TurnOptions = {}): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; steer it or wait for it to end.");
    const turn = this.newTurn();
    void this.startTurn(turn, input, turnOptions);
    return turn;
  }

  compact(): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; compact after it ends.");
    const turn = this.newTurn();
    void this.begin(turn, async (client) => {
      await client.request("thread/compact/start", { threadId: this.id });
      turn.prompt = "kept";
    });
    return turn;
  }

  review(target: ReviewTarget): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; review after it ends.");
    const turn = this.newTurn();
    let tree: string | undefined;
    void this.begin(turn, async (client) => {
      const response = await client.request<ReviewStartResponse>("review/start", { threadId: this.id, target: reviewTarget(target), delivery: "inline" });
      turn.prompt = "kept";
      await this.begun(turn, response.turn.id, tree);
    }, async () => {
      tree = await this.snapshot();
    });
    return turn;
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async subagentTranscript(agentId: string): Promise<TranscriptEntry[]> {
    const client = await this.ready();
    if (!this.normalizer.subagentIds.includes(agentId) && !(await descendantThreadIds(client, this.id)).includes(agentId)) {
      throw new AgentEngineError(`No subagent ${agentId} on this thread.`);
    }
    return (await threadTurns(client, agentId)).flatMap((turn) => turn.entries);
  }

  async lastTurn(): Promise<LastTurn | undefined> {
    if (this.current && !this.current.done) return { ...(this.current.turnId ? { turnId: this.current.turnId } : {}), status: "running", text: "" };
    const client = await this.ready();
    const newest = async (itemsView: "summary" | "full") =>
      (await client.request<ThreadTurnsListResponse>("thread/turns/list", { threadId: this.id, sortDirection: "desc", limit: 1, itemsView })).data[0];
    let turn = await newest("summary");
    // A summary is the first prompt and the final answer, without the megabytes of tool output between
    // them. A turn that stopped early has no final answer, so the last thing it said needs every item.
    if (turn && !(turn.status === "completed" && turn.items.some((item) => item.type === "agentMessage"))) turn = await newest("full");
    if (!turn) return undefined;
    const message = [...turn.items].reverse().find((item) => item.type === "agentMessage") as { text?: string } | undefined;
    return { turnId: turn.id, status: turn.status === "inProgress" ? "running" : turn.status, text: message?.text ?? "" };
  }

  async interruptTurn(turnId: string, options?: InterruptOptions): Promise<void> {
    const { forceAfterMs, scope } = stopSettings(this.options.interrupt, options, STOP);
    const mine = this.activeTurn && this.current;
    if (mine && mine.turnId === turnId) return this.interrupt(mine, options);
    // No handle here says when it ends, so Codex's answer does.
    const stopped = this.call((client) => this.stopTurn(client, turnId, scope));
    if (!Number.isFinite(forceAfterMs)) return stopped;
    let answered = false;
    const settled = stopped.finally(() => (answered = true));
    await bounded(settled, forceAfterMs);
    const { loadedOn: client } = this;
    if (answered || !client) return settled;
    if (mine || await this.engine.neededBeyond(this, client)) throw new AgentEngineError(`Codex didn't stop turn ${turnId} in time, and other work is using its app-server. Try again, or close the engine and resume this thread on a new one.`);
    if (!answered) await client.close(new RuntimeConnectionError("The Codex app-server was ended because it didn't stop a turn in time."));
  }

  async mcpStatus(): Promise<McpServerState[]> {
    return listMcpServers(await this.ready(), this.id);
  }

  /**
   * Codex rewinds only the conversation, so files are put back here first:
   * from the snapshot taken before `beforeTurnId` when there is one, else by
   * undoing the edits Codex recorded in the dropped turns, newest first.
   */
  async rewind(beforeTurnId: string, options: { files?: boolean } = {}): Promise<RewindResult> {
    this.refuseWhileRunning();
    return this.engine.rewindInTurn(this.id, (undone) => this.rewindNow(beforeTurnId, options, undone));
  }

  private refuseWhileRunning(): void {
    if (this.activeTurn || this.stuck || this.engine.turnRunning(this.id)) throw new AgentEngineError("A turn is running; rewind after it ends.");
  }

  private async rewindNow(beforeTurnId: string, options: { files?: boolean }, undone: Set<string>): Promise<RewindResult> {
    const client = await this.ready();
    // Only the turns' IDs are needed here, not everything they did.
    const turns = await threadTurns(client, this.id, { itemsView: "notLoaded" });
    const index = turns.findIndex((turn) => turn.id === beforeTurnId);
    if (index < 0) throw new AgentEngineError(`No turn ${beforeTurnId} on this thread.`);
    const dropped = turns.slice(index);
    // Added before the first file is touched, so a rewind that stops partway counts too.
    const undoing = () => dropped.forEach((turn) => undone.add(turn.id));
    let files: RewindResult["files"];
    if (options.files) {
      const store = await this.checkpointStore();
      const tree = store?.get(beforeTurnId);
      if (tree) {
        this.refuseWhileRunning();
        undoing();
        files = { ...(await restoreTree(this.options.cwd, tree)), method: "checkpoint" };
      } else {
        // Undoing the same edits again could take the same text away from a turn that's kept.
        if (dropped.some((turn) => undone.has(turn.id))) {
          throw new AgentEngineError("A rewind before this one began to undo the same edits, but its turns are still on the thread, so this one changed nothing.");
        }
        const newestFirst = await threadTurns(client, this.id, { newest: { backTo: beforeTurnId, count: dropped.length } });
        this.refuseWhileRunning();
        undoing();
        const changes = newestFirst.flatMap((turn) =>
          [...turn.entries].reverse().flatMap((entry) => (entry.kind === "files" ? [...entry.changes].reverse() : [])));
        const reversed = await reverseChanges(changes);
        files = { paths: reversed.paths, method: "edits", ...(reversed.skipped.length ? { skipped: reversed.skipped } : {}) };
      }
    }
    // Files go first: they matter most. When the conversation then fails to rewind, the error says the files were put back.
    try {
      // A turn started while this waited or read would be dropped with the rest.
      this.refuseWhileRunning();
      await client.request("thread/revert", { threadId: this.id, beforeTurnId });
      this.engine.rewound(this.id);
    } catch (error) {
      if (files) throw new ConversationRevertError(files, error);
      throw error;
    }
    await (await this.checkpointStore())?.forget(dropped.map((turn) => turn.id));
    return { droppedTurns: dropped.length, ...(files ? { files } : {}) };
  }

  /** Where this thread's snapshots are recorded; undefined outside a git repository. */
  private checkpointStore(): Promise<CheckpointStore | undefined> {
    this.checkpoints ??= CheckpointStore.open(this.options.cwd, this.id).catch(() => undefined);
    return this.checkpoints;
  }

  /** With `fileCheckpoints`, a snapshot of the folder before a turn; undefined when there is none to take. */
  private async snapshot(): Promise<string | undefined> {
    if (!this.options.fileCheckpoints || !(await this.checkpointStore())) return undefined;
    return snapshotTree(this.options.cwd).catch(() => undefined);
  }

  /** Records the snapshot taken before `turnId`. */
  private async keepSnapshot(turnId: string, tree: string | undefined): Promise<void> {
    if (tree) await (await this.checkpointStore())?.set(turnId, tree).catch(() => undefined);
  }

  async history(): Promise<HistoryTurn[]> {
    return threadTurns(await this.ready(), this.id);
  }

  async rename(title: string): Promise<void> {
    const client = await this.ready();
    await client.request("thread/name/set", { threadId: this.id, name: title });
  }

  async contextUsage(): Promise<ContextUsage> {
    const context = this.normalizer.context;
    if (!context) return { usedTokens: 0 };
    return {
      usedTokens: context.usedTokens,
      ...(context.maxTokens ? { maxTokens: context.maxTokens, percent: Math.round((context.usedTokens / context.maxTokens) * 1000) / 10 } : {}),
    };
  }

  async setGoal(objective: string, options: { tokenBudget?: number } = {}): Promise<Goal> {
    const client = await this.ready();
    const response = await client.request<{ goal?: unknown }>("thread/goal/set", {
      threadId: this.id, objective, status: "active", origin: "user", ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
    });
    return codexGoal(response?.goal as Record<string, unknown> | undefined) ?? { objective, status: "active", ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}) };
  }

  async goal(): Promise<Goal | undefined> {
    const client = await this.ready();
    const response = await client.request<ThreadGoalGetResponse>("thread/goal/get", { threadId: this.id });
    return codexGoal(response.goal as unknown as Record<string, unknown> | undefined);
  }

  async clearGoal(): Promise<void> {
    const client = await this.ready();
    await client.request("thread/goal/clear", { threadId: this.id });
  }

  async shell(command: string, options: { timeoutMs?: number } = {}): Promise<void> {
    const client = await this.ready();
    await client.request("thread/shellCommand", { threadId: this.id, command, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
  }

  async tasks(): Promise<TaskInfo[]> {
    return this.call(async (client) => {
      const { subagents, terminals } = await runningWork(client, this.normalizer);
      return [
        ...terminals.map((terminal) => ({ id: terminal.processId, kind: "shell", description: terminal.command, status: "running" as const })),
        ...subagents.map(({ id, description }) => ({ id, kind: "subagent", description, status: "running" as const })),
      ];
    });
  }

  async stopTask(taskId: string): Promise<void> {
    await this.call(async (client) => {
      const { subagents, terminals } = await runningWork(client, this.normalizer);
      if (!subagents.some(({ id }) => id === taskId) && !this.subagentIds.includes(taskId)) {
        return stopTerminal(client, { threadId: terminals.find((terminal) => terminal.processId === taskId)?.threadId ?? this.id, processId: taskId });
      }
      await Promise.all([
        stopSubagent(client, this.normalizer, taskId),
        ...terminals.filter((terminal) => terminal.threadId === taskId).map((terminal) => stopTerminal(client, terminal)),
      ]);
    });
  }

  async pendingWork(): Promise<PendingWork[]> {
    const pending: PendingWork[] = [];
    if (this.activeTurn) pending.push({ id: this.current?.turnId ?? "", kind: "turn", description: "The running turn", lostOnClose: true });
    else if (this.stuck) pending.push({ id: this.stuck.turnId ?? "", kind: "turn", description: "A turn Codex hasn't let go of since it was stopped by force", lostOnClose: true });
    const { loadedOn: client } = this;
    // A thread that isn't loaded has nothing running, and looking would start Codex.
    if (!client || client.isClosed) return pending;
    try {
      const [{ subagents, terminals }, goal] = await Promise.all([
        runningWork(client, this.normalizer),
        // Codex refuses this when goals are turned off in its config, and then there is none.
        client.request<ThreadGoalGetResponse>("thread/goal/get", { threadId: this.id }).then((response) => response.goal, (error: unknown) => {
          if (error instanceof CodexRpcError) return undefined;
          throw error;
        }),
      ]);
      pending.push(
        // Codex unloads a closed thread after a while, or at once to reopen it with other options, and ends its
        // commands. Its subagents are threads of their own, which closing this one leaves running.
        ...terminals.map((terminal) => ({ id: terminal.processId, kind: "shell", description: terminal.command, lostOnClose: terminal.threadId === this.id })),
        ...subagents.map(({ id, description }) => ({ id, kind: "subagent", description, lostOnClose: false })),
      );
      const current = codexGoal(goal as unknown as Record<string, unknown> | undefined);
      if (current?.status === "active") pending.push({ id: "goal", kind: "goal", description: current.objective, lostOnClose: false });
    } catch (error) {
      if (!isUnloaded(error)) throw error;
    }
    return pending;
  }

  /**
   * @internal Whether ending the app-server would stop something of this thread's: all but a goal, which is
   * saved. One that can't say counts as having work. One that's stuck doesn't: a new app-server is its cure.
   */
  async hasWork(): Promise<boolean> {
    if (this.stuck) return false;
    return (await this.pendingWork().catch(() => undefined))?.some(({ kind }) => kind !== "goal") !== false;
  }

  async planChange(options: ThreadOptions): Promise<ChangePlan> {
    const changes: Array<[keyof ThreadOptions, ChangePlan["how"]]> = [];
    for (const name of ["model", "effort", "access"] as const) {
      if (options[name] !== undefined && options[name] !== this[name]) changes.push([name, "live"]);
    }
    if (options.mode !== undefined && options.mode !== (this.mode ?? "default")) changes.push(["mode", "live"]);
    const tier = requestedTier(options);
    if (tier !== undefined && tier !== this.requestedServiceTier) changes.push([options.serviceTier !== undefined ? "serviceTier" : "fastMode", "live"]);
    if (optionChanged(this.openedWith, options, "outputSchema")) changes.push(["outputSchema", "live"]);
    // Codex keeps the instructions and folder a thread was created with.
    if ((options.instructions ?? "") !== (this.options.instructions ?? "")) changes.push(["instructions", "new-thread"]);
    if (options.cwd !== this.options.cwd) changes.push(["cwd", "new-thread"]);
    if (Object.values(options.limits ?? {}).some((value) => value !== undefined)) changes.push(["limits", "refused"]);
    if (Object.values(options.mcpServers ?? {}).some((server) => server.type === "sdk")) changes.push(["mcpServers", "refused"]);
    else if (optionChanged(this.openedWith, options, "mcpServers")) changes.push(["mcpServers", "reopen"]);
    const codex = changedOptions(this.openedWithCodex, (options.codex ?? {}) as ThreadOptions, new Set());
    if (codex.length) changes.push(["codex", codex.some((name) => AT_CREATION.has(name)) ? "new-thread" : "reopen"]);
    for (const name of changedOptions(this.openedWith, options, PLANNED_APART)) changes.push([name, "reopen"]);
    const plan = costliest(changes);
    return { ...plan, blockedBy: plan.how === "reopen" ? (await this.pendingWork()).filter((work) => work.lostOnClose) : [] };
  }

  async setMcpServers(_servers: ThreadOptions["mcpServers"]): Promise<McpChangeResult> {
    throw new UnsupportedFeatureError("replace a running thread's MCP servers", "Codex", "start or resume the thread with new mcpServers");
  }

  async reconnectMcp(_server: string): Promise<void> {
    const client = await this.ready();
    await client.request("config/mcpServer/reload", undefined);
  }

  async toggleMcp(_server: string, _enabled: boolean): Promise<void> {
    throw new UnsupportedFeatureError("turn one MCP server on or off in a running thread", "Codex");
  }

  async mcpLogin(server: string): Promise<{ url: string }> {
    const client = await this.ready();
    const response = await client.request<McpServerOauthLoginResponse>("mcpServer/oauth/login", { name: server, threadId: this.id });
    return { url: response.authorizationUrl };
  }

  async readMcpResource(server: string, uri: string): Promise<McpResourceContent[]> {
    const client = await this.ready();
    const response = await client.request<McpResourceReadResponse>("mcpServer/resource/read", { threadId: this.id, server, uri });
    return response.contents.map((content) => ({
      uri: content.uri,
      ...(content.mimeType ? { mimeType: content.mimeType } : {}),
      ...("text" in content ? { text: content.text } : { blob: content.blob }),
    }));
  }

  async reloadSkills(): Promise<CommandInfo[]> {
    const client = await this.ready();
    return codexCommands(await client.request<SkillsListResponse>("skills/list", { cwds: [this.options.cwd], forceReload: true }));
  }

  async reloadPlugins(): Promise<void> {
    throw new UnsupportedFeatureError("reload plugins in a running thread", "Codex", "plugins load when a thread starts");
  }

  async export(): Promise<PortableTranscript> {
    return { provider: "codex", threadId: this.id, turns: await this.history() };
  }

  async settings(): Promise<ThreadSetting[]> {
    throw new UnsupportedFeatureError("list session settings", "Codex", "set model, effort and mode with run options, or codex.config");
  }

  async setSetting(): Promise<ThreadSetting[]> {
    throw new UnsupportedFeatureError("change session settings", "Codex", "set model, effort and mode with run options, or codex.config");
  }

  async realtime(options: RealtimeOptions = {}): Promise<RealtimeSession> {
    const client = await this.ready();
    await client.request("thread/realtime/start", {
      threadId: this.id,
      outputModality: options.output ?? "text",
      transport: { type: "websocket" },
      ...(options.model ? { model: options.model } : {}),
      ...(options.instructions ? { prompt: options.instructions } : {}),
    });
    return {
      sendText: async (text, role = "user") => {
        await (await this.ready()).request("thread/realtime/appendText", { threadId: this.id, text, role });
      },
      sendAudio: async (audio) => {
        await (await this.ready()).request("thread/realtime/appendAudio", {
          threadId: this.id,
          audio: { data: audio.data, sampleRate: audio.sampleRate, numChannels: audio.channels, samplesPerChannel: null, itemId: null },
        });
      },
      stop: async () => {
        await (await this.ready()).request("thread/realtime/stop", { threadId: this.id });
      },
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.cancelRequests();
    const { events, usage } = this.normalizer.connectionLost();
    // The app-server outlives one thread, and its subagents may too. They stop when the engine closes.
    if (this.engine.closing) for (const event of events) this.dispatch(event);
    const running = this.activeTurn && this.current;
    if (running) this.endTurn(running, { status: "interrupted" }, usage);
    this.engine.forget(this);
    const { loadedOn: client } = this;
    if (!client || client.isClosed) return;
    await Promise.allSettled([
      // A turn that won't stop gives no answer, and closing can't wait for it.
      running?.turnId ? bounded(this.stopUnseen(client, running.turnId), REACH_LIMIT_MS) : undefined,
      client.request("thread/unsubscribe", { threadId: this.id }),
    ]);
  }

  /** Stops a turn the app was already told is over, so it doesn't carry on in an app-server that stays up. */
  private async stopUnseen(client: CodexClient, turnId: string): Promise<void> {
    for (let tried = 1; tried <= STOP_TRIES; tried += 1) {
      const stopped = await interruptRequest(client, this.id, turnId).then(() => true, (error: unknown) => !isNotRunning(error));
      if (stopped || this.startedTurn === turnId) return;
      await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS));
    }
  }

  /** @internal Routes one notification. */
  handle({ method, params }: CodexNotification): void {
    const p = (params ?? {}) as { threadId?: unknown; turn?: { id?: unknown }; turnId?: unknown; item?: Record<string, unknown>; status?: { type?: unknown } };
    const main = p.threadId === this.id;
    if (main && method === "thread/closed") return this.unloaded();
    if (main && method === "turn/completed" && p.turn?.id === this.settledTurn) return;
    if (main && method === "turn/started") this.startedTurn = String(p.turn?.id ?? "");
    const events = this.normalizer.normalize(method, params);
    if (this.stuck) {
      // Everything about that turn was over for the app when it was stopped.
      for (const event of events) if (!event.turnId && event.type !== "status") this.dispatch(event);
      if (main) this.followStuck(method, String(p.turn?.id ?? ""));
      return;
    }
    if (main && method === "item/started" && p.item?.type === "userMessage") this.messageRead(p.item.clientId, p.turnId);
    if (main && method === "thread/status/changed") this.watchIdle(p.status?.type === "idle");
    for (const event of events) this.dispatch(event);
  }

  /** The model was given one of the app's messages: a steer, or the message that started the turn. */
  private messageRead(id: unknown, turnId: unknown): void {
    if (this.steers.has(id)) return this.steers.read(id, typeof turnId === "string" ? turnId : undefined);
    const turn = this.activeTurn && this.current;
    if (turn && id === turn.messageId) turn.prompt = "kept";
  }

  /** Codex unloaded the thread, as it does with one nobody uses. The next call loads it again. */
  private unloaded(): void {
    this.forgetLoaded();
    // One that Codex hasn't started hears from its own request.
    if (this.activeTurn && this.current?.turnId) this.failTurn(this.current, new RuntimeConnectionError("Codex unloaded the thread while a turn was running."));
  }

  private forgetLoaded(): void {
    this.loadedOn = undefined;
    this.stuck = undefined;
    this.normalizer.rewound();
  }

  /** Follows a turn stopped by force until Codex lets go of it, and the thread can be used again. */
  private followStuck(method: string, turnId: string): void {
    if (method === "turn/started") this.adoptStuck(turnId);
    if (method !== "turn/completed") return;
    this.stuck = undefined;
    this.dispatch({ threadId: this.id, turnId: "", type: "status", status: { state: "idle" } });
  }

  /** A turn stopped by force before Codex had started it: now that it has, or has given its ID, it can be asked to stop. */
  private adoptStuck(turnId: string): void {
    if (!this.stuck || !turnId) return;
    this.stuck.turnId = turnId;
    if (this.loadedOn) void interruptRequest(this.loadedOn, this.id, turnId).catch(() => undefined);
  }

  /** Starts or stops the wait for the end of a turn whose thread Codex calls idle. */
  private watchIdle(idle: boolean): void {
    clearTimeout(this.idleTimer);
    const turn = this.activeTurn && this.current;
    if (!idle || !turn?.turnId) return;
    this.idleTimer = setTimeout(() => void this.settle(turn), IDLE_LIMIT_MS);
    this.idleTimer.unref?.();
  }

  /**
   * Ends a turn that Codex says isn't running, as the thread's record has it. With `unlessRunning`, one the
   * record doesn't have as over is left alone.
   */
  private async settle(turn: TurnHandle, unlessRunning = false): Promise<void> {
    const { turnId } = turn;
    if (turn.done || this.current !== turn) return;
    // Nobody asked for this, so an app-server that's slow to answer mustn't be ended for it.
    const newest = await this.loadedOn?.request<ThreadTurnsListResponse>(
      "thread/turns/list", { threadId: this.id, sortDirection: "desc", limit: 1, itemsView: "summary" }, { keepOpen: () => true },
    ).catch(() => undefined);
    if (turn.done || this.current !== turn) return;
    const record = newest?.data.find((stored) => stored.id === turnId && stored.status !== "inProgress");
    if (!record && unlessRunning) return;
    for (const event of this.normalizer.normalize("turn/completed", { threadId: this.id, turn: record ?? { id: turnId, status: "interrupted", items: [], error: null } })) this.dispatch(event);
    this.settledTurn = turnId;
  }

  /** @internal Surfaces one server request and waits for the consumer's answer. */
  async request(id: number | string, method: string, params: unknown): Promise<unknown> {
    if (this.stuck) return undefined;
    const pending = codexRequest(id, method, params, { proposedChanges: this.normalizer.proposedChanges((params as { itemId?: unknown })?.itemId) });
    if (!pending) return undefined;
    this.pendingRequests.set(pending.request.id, pending);
    const turnId = String((params as { turnId?: unknown })?.turnId ?? this.normalizer.currentTurnId);
    const agentId = (params as { threadId?: string })?.threadId !== this.id ? (params as { threadId?: string }).threadId : undefined;
    this.dispatch({ threadId: this.id, turnId, ...(agentId ? { agentId } : {}), type: "request", request: pending.request });
    try {
      return await pending.response;
    } finally {
      this.pendingRequests.delete(pending.request.id);
    }
  }

  /** @internal Another handle, or this one, dropped turns from the thread. */
  rewound(): void {
    this.normalizer.rewound();
  }

  /** @internal The connection dropped: fail the running turn and reload on next use. */
  lost(error: Error): void {
    this.loadedOn = undefined;
    this.stuck = undefined;
    this.tierSelection = tierSelection(this.requestedServiceTier);
    this.cancelRequests();
    const { events, usage } = this.normalizer.connectionLost();
    for (const event of events) this.dispatch(event);
    const turn = this.activeTurn && this.current;
    if (turn) this.endTurn(turn, this.forced?.turn === turn ? this.forced.outcome : { status: "failed", error: turnError(error) }, usage);
  }

  private newTurn(): TurnHandle {
    // Each steer waits for the one before, so they reach Codex in the order the app sent them.
    let last: Promise<unknown> = Promise.resolve();
    const turn: TurnHandle = new TurnHandle(this.id, {
      steer: (input) => {
        const steer = last.then(() => this.steer(turn, input));
        last = steer.catch(() => undefined);
        return steer;
      },
      interrupt: (options) => this.interrupt(turn, options),
    });
    this.current = turn;
    this.stopAsked = undefined;
    clearTimeout(this.idleTimer);
    this.releaseWhenDone(turn);
    return turn;
  }

  /** Lets go of a finished turn: nobody may have read its events, and an idle thread would keep them all. */
  private releaseWhenDone(turn: TurnHandle): void {
    void turn.result.then(() => {
      if (this.current === turn) {
        this.current = undefined;
        clearTimeout(this.idleTimer);
      }
      if (this.tierReportedFor === turn) this.tierReportedFor = undefined;
      if (this.stopAsked === turn) this.stopAsked = undefined;
      if (this.forced?.turn === turn) this.forced = undefined;
    });
  }

  /** The connection, resuming the thread first if the child was restarted. */
  private async ready(): Promise<CodexClient> {
    if (this.closed) throw new AgentEngineError("This thread is closed.");
    const client = await this.engine.connection();
    if (this.loadedOn !== client) {
      this.opening ??= this.open().finally(() => (this.opening = undefined));
      await this.opening;
    }
    return client;
  }

  /** Asks Codex something about the loaded thread. If Codex has unloaded it, it's loaded again and asked once more. */
  private async call<T>(ask: (client: CodexClient) => Promise<T>): Promise<T> {
    const client = await this.ready();
    try {
      return await ask(client);
    } catch (error) {
      if (!isUnloaded(error) || client.isClosed) throw error;
      if (this.loadedOn === client) this.forgetLoaded();
      return ask(await this.ready());
    }
  }

  /**
   * Starts a turn with `send`, after `prepare`. It sends nothing for a turn that was stopped first, or while
   * Codex still holds the thread's last one.
   */
  private async begin(turn: TurnHandle, send: (client: CodexClient) => Promise<void>, prepare?: (client: CodexClient) => Promise<void>): Promise<void> {
    if (this.refusedWhileStuck(turn)) return;
    try {
      await this.call(async (client) => {
        if (turn.done) return;
        await prepare?.(client);
        if (turn.done) return;
        turn.prompt = "unknown";
        try {
          await send(client);
        } catch (error) {
          // Refused, rather than lost on the way.
          if (error instanceof CodexRpcError && turn.prompt === "unknown") turn.prompt = "dropped";
          throw error;
        }
      });
    } catch (error) {
      if (this.stuck?.turn === turn && error instanceof CodexRpcError) this.stuck = undefined;
      this.failTurn(turn, error);
    }
  }

  /** Fails a turn asked for while Codex still holds the one before. The same message works once it lets go. */
  private refusedWhileStuck(turn: TurnHandle): boolean {
    if (!this.stuck) return false;
    this.endTurn(turn, { status: "failed", error: { ...turnFailure("other", stillHeld("Codex")), retryable: true } });
    return true;
  }

  /** Codex has started the turn it was asked for, and this is its ID. */
  private async begun(turn: TurnHandle, turnId: string, tree: string | undefined): Promise<void> {
    turn.setId(turnId);
    if (this.stuck?.turn === turn) this.adoptStuck(turnId);
    // The thread was closed while Codex was being asked for the turn.
    else if (this.closed && this.loadedOn) await this.stopUnseen(this.loadedOn, turnId);
    else if (!turn.done && !this.normalizer.currentTurnId) this.normalizer.currentTurnId = turnId;
    this.reportTurnTier(turn, turnId);
    await this.keepSnapshot(turnId, tree);
  }

  private async startTurn(turn: TurnHandle, input: TurnInput, turnOptions: TurnOptions): Promise<void> {
    if (this.refusedWhileStuck(turn)) return;
    try {
      await this.ready();
      // Stopped while it waited: its settings mustn't reach the turns after it.
      if (turn.done) return;
      if (turnOptions.access !== undefined && turnOptions.access !== this.access) {
        this.access = turnOptions.access;
        this.accessChanged = true;
      }
      if (turnOptions.mode !== undefined) this.mode = turnOptions.mode;
      const before = { model: this.model, requestedModel: this.requestedModel };
      if (turnOptions.model) this.model = this.requestedModel = turnOptions.model;
      const modelChanged = this.model !== this.acceptedModel;
      const model = turnOptions.model || (modelChanged ? this.model : undefined);
      const tier = requestedTier(turnOptions);
      const requested = tier !== undefined ? tier : this.requestedServiceTier;
      turn.serviceTier = requested !== undefined ? tierSelection(requested) : undefined;
      // A turn's effort sticks, as on the other runtimes, rather than the thread's coming back on the next turn.
      if (turnOptions.effort) this.effort = turnOptions.effort;
      const effort = this.effort;
      const schema = turnOptions.outputSchema === null ? undefined : (turnOptions.outputSchema ?? this.options.outputSchema);
      turn.expectsOutput = schema !== undefined;
      turn.messageId = randomUUID();
      const params: TurnStartParams = {
        threadId: this.id,
        clientUserMessageId: turn.messageId,
        input: await codexInput(input),
        ...(model ? { model } : {}),
        ...(effort ? { effort: effort as TurnStartParams["effort"] } : {}),
        ...(requested !== undefined ? { serviceTier: requested } : {}),
        ...turnPolicy(this.options, this.access, this.accessChanged),
        ...(schema ? { outputSchema: schema as TurnStartParams["outputSchema"] } : {}),
      };
      let tree: string | undefined;
      await this.begin(turn, async (client) => {
        if (modelChanged || requested !== this.requestedServiceTier) this.tierSelection = tierSelection(requested);
        this.requestedServiceTier = requested;
        let response: TurnStartResponse;
        try {
          response = await client.request<TurnStartResponse>("turn/start", params);
        } catch (error) {
          // Refused, perhaps for its model, which later turns mustn't be sent with.
          if (error instanceof CodexRpcError && !isUnloaded(error)) Object.assign(this, before);
          throw error;
        }
        if (model) this.acceptedModel = model;
        await this.begun(turn, response.turn.id, tree);
      }, async (client) => {
        // Codex takes a mode as a thread setting, not per turn; with no instructions given it uses its own for the mode.
        if (this.mode && this.mode !== this.appliedMode && this.model) {
          // Set before Codex answers, so a turn sent after this one was stopped can tell it has to change back.
          this.appliedMode = this.mode;
          const settings: ThreadSettingsUpdateParams = {
            threadId: this.id,
            collaborationMode: { mode: this.mode, settings: { model: this.model, reasoning_effort: (effort ?? null) as TurnStartParams["effort"] & {}, developer_instructions: null } },
          };
          await client.request("thread/settings/update", settings).catch((error: unknown) => {
            this.appliedMode = undefined;
            throw error;
          });
        }
        tree = await this.snapshot();
      });
    } catch (error) {
      this.failTurn(turn, error);
    }
  }

  private async steer(turn: TurnHandle, input: TurnInput): Promise<Steer> {
    const refuseIfEnding = () => {
      if (turn.done) throw new SteerRejectedError("The turn has ended; start a new one.");
      if (this.stopAsked === turn) throw new SteerRejectedError("The turn is being stopped; start a new one.");
    };
    refuseIfEnding();
    const turnId = await turn.id;
    const client = await this.ready();
    const skill = await this.skillNamedIn(client, input);
    if (skill) throw new SteerRejectedError(`Codex loads a skill only at the start of a turn, so $${skill} can't go into this one. Send it with run().`);
    const items = await codexInput(input);
    refuseIfEnding();
    const id = randomUUID();
    const steer = this.steers.begin(id, turnId);
    try {
      await client.request("turn/steer", { threadId: this.id, input: items, expectedTurnId: turnId, clientUserMessageId: id });
    } catch (error) {
      this.steers.refuse(id);
      if (error instanceof CodexRpcError) throw new SteerRejectedError(error.message, { cause: error });
      throw error;
    }
    this.steers.accept(id);
    return steer;
  }

  /** The first of the thread's skills a message names. Undefined when it names none, or Codex can't list them. */
  private async skillNamedIn(client: CodexClient, input: TurnInput): Promise<string | undefined> {
    const names = namedSkills(input);
    if (!names.length) return undefined;
    let skills = new Set<string>();
    const listing = client.request<SkillsListResponse>("skills/list", { cwds: [this.options.cwd] }, { keepOpen: () => true })
      .then((response) => (skills = new Set(codexCommands(response).filter((command) => command.kind === "skill").map((command) => command.name))));
    await bounded(listing, SKILLS_LIMIT_MS);
    return names.find((name) => skills.has(name));
  }

  private async interrupt(turn: TurnHandle, options?: InterruptOptions): Promise<void> {
    const { forceAfterMs, scope } = stopSettings(this.options.interrupt, options, STOP);
    if (turn.done || this.current !== turn) return;
    if (!turn.turnId && turn.prompt === "dropped") {
      // Nothing has gone to Codex yet, and now nothing will. What earlier turns left running is still to stop.
      this.endTurn(turn, { status: "interrupted" });
      if (scope !== "turn" && this.loadedOn) await bounded(stopAround(this.loadedOn, this.normalizer, "", scope), REACH_LIMIT_MS);
      return;
    }
    this.stopAsked = turn;
    const asked = (async () => {
      const turnId = await turn.id;
      if (!turn.done && turnId && this.loadedOn) await this.stopTurn(this.loadedOn, turnId, scope, turn);
    })();
    try {
      await endWithin(turn, asked, forceAfterMs, () => this.forceEnd(turn, { status: "interrupted" }));
    } catch (error) {
      // Codex wouldn't stop it, and the app chose to wait: it runs on, and can be steered again.
      if (this.stopAsked === turn) this.stopAsked = undefined;
      throw error;
    }
  }

  /** Interrupts a turn and stops what `scope` reaches around it. `turn` is this thread's own handle on it, if it has one. */
  private async stopTurn(client: CodexClient, turnId: string, scope: StopScope, turn?: TurnHandle): Promise<void> {
    const around = scope === "turn" ? undefined : stopAround(client, this.normalizer, turnId, scope);
    const [stopped] = await Promise.allSettled([this.stopTurnItself(client, turnId, turn), around]);
    if (stopped.status === "rejected") throw stopped.reason;
  }

  private async stopTurnItself(client: CodexClient, turnId: string, turn: TurnHandle | undefined): Promise<void> {
    for (let tried = 1; ; tried += 1) {
      try {
        await interruptRequest(client, this.id, turnId);
        return;
      } catch (error) {
        // No answer yet isn't a refusal: Codex has been asked, and the turn's end is still to come.
        if (error instanceof RuntimeConnectionError && !client.isClosed && !this.closed) {
          if (turn) return;
          // With no handle on the turn, only Codex's answer says it has ended, so it's asked again.
          continue;
        }
        if (!isNotRunning(error)) throw error;
      }
      if (!turn || turn.done) return;
      if (this.startedTurn === turnId) {
        // It did run, so it has ended, and its end was missed.
        await this.settle(turn, tried < STOP_TRIES);
        if (turn.done) return;
        await bounded(turn.result, STOP_RETRY_MS);
      } else {
        tried = 0;
        while (!turn.done && !client.isClosed && this.startedTurn !== turnId) await bounded(turn.result, START_POLL_MS);
      }
      if (turn.done) return;
    }
  }

  /**
   * Ends a turn that Codex won't end. Its app-server is replaced, unless other threads are busy on it and it
   * still answers: then the turn ends only here, and the thread can't be used until Codex lets go of it.
   */
  private async forceEnd(turn: TurnHandle, outcome: Outcome): Promise<void> {
    const { loadedOn: client } = this;
    if (turn.done || this.current !== turn) return;
    if (!client) return this.endTurn(turn, outcome);
    this.forced = { turn, outcome };
    const needed = await this.engine.neededBeyond(this, client);
    if (turn.done) return;
    if (!needed) {
      this.warn(turn, "Codex didn't stop in time, so its app-server was ended, with any background work in it. A command it was running can carry on by itself.");
      // This ends the turn too, through `lost`.
      return client.close(new RuntimeConnectionError("The Codex app-server was ended because it didn't stop another thread's turn in time."));
    }
    this.warn(turn, stillHeld("Codex"));
    this.stuck = { turn, ...(turn.turnId ? { turnId: turn.turnId } : {}) };
    this.cancelRequests();
    this.endTurn(turn, outcome, this.normalizer.abandonTurn());
  }

  private warn(turn: TurnHandle, message: string): void {
    this.dispatch({ threadId: this.id, turnId: turn.turnId ?? "", type: "notice", kind: "warning", message });
  }

  private dispatch(event: AgentEvent): void {
    if (!event.agentId && event.type === "turn.started") {
      // A turn nobody asked for (compaction, or the agent waking itself) still gets a handle.
      if (!this.current || this.current.done) this.newTurn().prompt = "kept";
      this.current!.setId(event.turnId);
    }
    const turn = this.current;
    let delivered = event;
    if (turn && !turn.done && !event.agentId && event.turnId === turn.turnId && (event.type === "turn.completed" || event.type === "turn.failed")) {
      // A turn goes on while it has steers to read, so one left over when it ends is never read.
      this.steers.endOfTurn(event.turnId, "dropped");
      if (event.type === "turn.failed" || event.status === "interrupted") delivered = { ...event, prompt: turn.prompt };
      const output = turn.expectsOutput && event.type === "turn.completed" ? parseOutput(event.text) : undefined;
      if (output !== undefined) delivered = { ...delivered, output } as AgentEvent;
    }
    if (turn && !turn.done && (!turn.turnId || delivered.turnId === turn.turnId || delivered.type === "rate-limit")) {
      turn.push(delivered);
      if (!delivered.agentId && (delivered.type === "turn.completed" || delivered.type === "turn.failed") && delivered.turnId === turn.turnId) {
        this.cancelRequests();
        turn.finish(turnResult(delivered));
      }
    }
    emitTo(this.listeners, delivered);
    if (turn && delivered.type === "turn.started" && !delivered.agentId) this.reportTurnTier(turn, delivered.turnId);
  }

  private reportTurnTier(turn: TurnHandle, turnId: string): void {
    if (turn.done || !turn.serviceTier || this.tierReportedFor === turn) return;
    this.tierReportedFor = turn;
    this.dispatch({ threadId: this.id, turnId, type: "service-tier.updated", scope: "turn", serviceTier: { ...turn.serviceTier } });
  }

  private failTurn(turn: TurnHandle, error: unknown): void {
    this.endTurn(turn, { status: "failed", error: turnError(error) });
  }

  /** Ends a turn from here, without Codex's word for it. */
  private endTurn(turn: TurnHandle, outcome: Outcome, usage?: TokenUsage): void {
    if (turn.done) return;
    const turnId = turn.turnId ?? "";
    // A turn Codex carries on with may still read what it was sent.
    this.steers.endOfTurn(turnId, this.stuck ? "unknown" : "dropped");
    const ending = { ...(usage ? { usage } : {}), threadState: this.stuck ? "broken" as const : "reusable" as const, prompt: turn.prompt };
    const event: AgentEvent = outcome.status === "failed"
      ? { threadId: this.id, turnId, type: "turn.failed", error: outcome.error, ...ending }
      : { threadId: this.id, turnId, type: "turn.completed", status: "interrupted", text: "", ...ending };
    turn.push(event);
    emitTo(this.listeners, event);
    turn.finish(turnResult(event));
  }

  private cancelRequests(): void {
    for (const pending of this.pendingRequests.values()) pending.cancel();
    this.pendingRequests.clear();
  }
}

/** An explicit tier takes precedence over the legacy boolean, including an explicit reset. */
function requestedTier(options: { serviceTier?: string | null; fastMode?: boolean }): string | null | undefined {
  if (options.serviceTier !== undefined) return options.serviceTier;
  if (options.fastMode === undefined) return undefined;
  return options.fastMode ? FAST_TIER : null;
}

function tierSelection(requested?: string | null, accepted?: string | null): ServiceTierSelection {
  return {
    ...(requested !== undefined ? { requested } : {}),
    ...(accepted !== undefined ? { accepted } : {}),
    ...(requested !== undefined && accepted !== undefined ? { mismatch: requested !== accepted } : {}),
  };
}

/** The settled result for a terminal event. */
function turnResult(event: AgentEvent): TurnResult {
  if (event.type !== "turn.completed" && event.type !== "turn.failed") throw new AgentEngineError(`Not a terminal event: ${event.type}`);
  const ending = { ...(event.usage ? { usage: event.usage } : {}), threadState: event.threadState, prompt: event.prompt };
  if (event.type === "turn.completed") {
    return {
      threadId: event.threadId,
      turnId: event.turnId,
      status: event.status,
      text: event.text,
      ...(event.output !== undefined ? { output: event.output } : {}),
      ...ending,
    };
  }
  return { threadId: event.threadId, turnId: event.turnId, status: "failed", text: "", error: event.error, ...ending };
}

/** Thread MCP servers as Codex `mcp_servers` config. */
function mcpConfig(servers: NonNullable<ThreadOptions["mcpServers"]>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) throw new AgentEngineError(`MCP server name ${JSON.stringify(name)} cannot be used safely.`);
    if (server.type === "sdk") throw new AgentEngineError(`MCP server ${name} is an in-process Claude SDK server; Codex takes host tools through codex.dynamicTools.`);
    config[name] = server.type === "http"
      ? { url: server.url, ...(server.headers ? { http_headers: server.headers } : {}) }
      : {
          command: server.command,
          args: server.args ?? [],
          ...(server.env ? { env: server.env } : {}),
          ...(server.cwd ? { cwd: server.cwd } : {}),
        };
  }
  return config;
}

/** A stored Codex item as transcript entries. */
function transcriptEntries(item: Record<string, any>): TranscriptEntry[] {
  switch (item.type) {
    case "userMessage": {
      const text = (item.content ?? []).map((part: any) => (part?.type === "text" ? part.text : "")).join("");
      return text ? [{ kind: "message", role: "user", text }] : [];
    }
    case "agentMessage":
      return item.text ? [{ kind: "message", role: "assistant", text: item.text }] : [];
    case "exitedReviewMode":
      return item.review ? [{ kind: "message", role: "assistant", text: item.review }] : [];
    case "reasoning": {
      const text = [...(item.content ?? []), ...(item.content?.length ? [] : item.summary ?? [])].join("\n\n");
      return text ? [{ kind: "reasoning", text }] : [];
    }
    case "fileChange": {
      // Diffs are kept, so a rewind can undo the edits.
      if (item.status !== "completed") return [];
      const changes = fileChanges(item);
      return changes.length ? [{ kind: "files", changes }] : [];
    }
    default: {
      const tool = codexTool(item);
      if (!tool) return [];
      const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined;
      return [{ kind: "tool", tool, ...(output ? { output } : {}), ...(item.status === "failed" ? { isError: true } : {}) }];
    }
  }
}
