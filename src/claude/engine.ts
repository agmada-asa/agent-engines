/**
 * @file The Claude engine, over the Claude Agent SDK. Each thread is one Claude
 * Code process in streaming-input mode: `run` sends a user message, `steer`
 * sends another while the turn runs, and a `result` message ends the turn. The
 * thread ID is the Claude session ID, chosen here so it is known before the
 * first prompt and can be resumed later in the same `cwd`. Each turn's ID is
 * the UUID of the prompt that started it, so fork and rewind can find it in the
 * transcript.
 *
 * If the process exits, the running turn fails with a `connection` error and the
 * next call starts a new process on the same session. Settings Claude Code only
 * takes at launch (an output schema, some access levels) restart the process the
 * same way, keeping the session, unless that would stop background work.
 */

import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { readFile, readdir, rm, rmdir } from "node:fs/promises";
import * as sdkModule from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentDefinition as SdkAgentDefinition,
  CanUseTool,
  McpServerConfig,
  OnElicitation,
  Options,
  PermissionMode,
  PermissionResult,
  Query,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  AgentEngineError,
  RuntimeAuthError,
  RuntimeCompatibilityError,
  RuntimeConnectionError,
  RuntimeModelSubstitutionError,
  RuntimeModelUnavailableError,
  SteerRejectedError,
  UnsupportedFeatureError,
  turnError,
  turnFailure,
} from "../errors.ts";
import { CLAUDE_CODE_MIN_VERSION } from "../compat.ts";
import { OpenDeadline, SteerLedger, changedOptions, costliest, endWithin, optionChanged, optionKeys, stopSettings, valueKey } from "../lifecycle.ts";
import { checkMinimumVersion } from "../versions.ts";
import { claudeSessionVersion, runtimeVersion, updateRuntime } from "../runtime-updates.ts";
import { attachedFilesNote, isTextMedia, localFileSearch, mediaTypeOf, readFileInput, saveAttachment } from "../files.ts";
import { seedPreamble } from "../handoff.ts";
import { reviewPrompt } from "../review.ts";
import { TurnHandle, bounded, emitTo, inputParts, parseOutput, prefixInput } from "../turn.ts";
import type {
  Access,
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
  SteerOutcome,
  StopScope,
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
  TurnInput,
  TurnOptions,
  TurnResult,
  UsageReport,
  UsageWindow,
} from "../types.ts";
import { ClaudeNormalizer, type ClaudeTotals, claudeHistory, claudeTranscript, claudeTurnUsage, classifyClaudeError, isPrompt } from "./normalize.ts";
import { ClaudeSessionWorker } from "./sessions.ts";

export { CLAUDE_CODE_MIN_VERSION };

/** Environment variables that would make Claude Code bill an API key instead of the subscription. */
const API_KEY_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"];

/** How long the no-prompt probe waits for Claude Code to initialise. */
const PROBE_TIMEOUT_MS = 30_000;

/** How long a prewarmed thread waits for a `startThread` to claim it before it is closed. */
const SPARE_TTL_MS = 10 * 60_000;

/** Default `interruptGraceMs`. Shorter than Stop's default time limit, so a prompt Claude dropped doesn't cost the process. */
const INTERRUPT_GRACE_MS = 8_000;

/** Longest a turn whose reply is done waits for Claude to start on the steers, or the other input, it still has queued. */
const FOLLOW_ON_LIMIT_MS = 10_000;

/** How long after a Stop that ended background work Claude can wake to answer that. It does within milliseconds. */
const QUIET_MS = 2_000;

/** Longest opening a new process waits for a stuck one to go. The SDK kills one that ignores it after about 7 seconds. */
const EXIT_LIMIT_MS = 8_000;

/** Longest Claude's messages wait while an interrupt's receipt is settled. */
const SETTLE_LIMIT_MS = 5_000;

/** Longest an interrupt waits for steers sent before it to reach Claude. */
const FLUSH_LIMIT_MS = 2_000;

/** Longest a resumed thread's first prompt waits to learn what the session had used before it. */
const TOTALS_LIMIT_MS = 3_000;

/** Built-in tools that change files or run commands; off in `read-only` access. */
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];

/** Image types Claude takes. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** What Claude can do through the Agent SDK. */
export const CLAUDE_CAPABILITIES: Capabilities = {
  provider: "claude",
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
  files: "content",
  goals: false,
  review: "prompt",
  shell: false,
  listTasks: true,
  stopTask: true,
  pendingWork: true,
  mcp: { setServers: true, reconnect: true, toggle: true, login: false, readResource: true },
  runtimeUpdate: true,
  login: false,
  logout: false,
  hookEvents: true,
  hookCallbacks: true,
  limits: ["maxTurns", "maxBudgetUsd", "tokenBudget"],
  handoff: "prompt",
  prewarmThreads: true,
  fileSearch: "local",
  agents: true,
  skills: { reload: true, toggle: false },
  plugins: { list: true, install: false, reload: true },
  config: true,
  realtime: false,
  settings: false,
  promptSuggestions: true,
  liveOutput: { commandOutput: false, diff: false, planProposal: true },
};

/** The SDK functions the engine uses; tests inject a fake. One without the archive functions can't archive. */
export type ClaudeSdk = Readonly<
  & Pick<typeof sdkModule, "query" | "deleteSession" | "getSubagentMessages" | "getSessionInfo" | "getSessionMessages" | "forkSession" | "listSessions" | "renameSession" | "resolveSettings">
  & Partial<Pick<typeof sdkModule, "archiveSession" | "unarchiveSession">>
>;

/** Engine-wide settings for Claude. */
export interface ClaudeEngineOptions {
  /** SDK functions; defaults to the real Claude Agent SDK. Given ones are called as they are, so they must find `configDir` themselves. */
  sdk?: ClaudeSdk;
  /** Claude Code executable; defaults to the binary the SDK bundles. */
  executable?: string;
  /**
   * How a thread's stdio and HTTP MCP servers reach Claude Code. `initialize` sends
   * them over stdin, so their `env` and `headers` stay off the command line, where
   * other users of the machine can read them; it needs Claude Code 2.1.326 or newer.
   * `argv` passes them in `--mcp-config` and works with any version. Defaults to
   * `initialize` with the bundled Claude Code and `argv` with your own `executable`.
   */
  mcpServersDelivery?: "argv" | "initialize";
  /** Base environment for every Claude Code process; defaults to the current one. A plain record, so apps whose `ProcessEnv` requires keys (Next.js) can pass one. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Refuse to run unless Claude is signed in with a Claude subscription, and strip
   * API-key variables from the child, so turns never bill per token. Defaults to true.
   */
  requireSubscription?: boolean;
  /** Oldest Claude Code version accepted. */
  minimumVersion?: string;
  /**
   * Claude's config directory (`CLAUDE_CONFIG_DIR`): its sign-in, settings and
   * sessions. Defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`. Point two engines
   * at two folders to use two accounts side by side.
   */
  configDir?: string;
  /**
   * How long an interrupted turn waits for a prompt Claude neither gave back
   * nor started. Claude drops such a prompt without a result if it was still
   * held back (behind start-up work, say), so the turn then ends as
   * `interrupted`. Defaults to 8 seconds, so that it comes before Stop's own
   * limit (`InterruptOptions.forceAfterMs`), which replaces the process.
   */
  interruptGraceMs?: number;
}

/** Turns a `TurnInput` into SDK message content: images and PDFs as blocks, text files as documents, anything else by path. */
async function claudeContent(input: TurnInput): Promise<SDKUserMessage["message"]["content"]> {
  const { text, images, files } = inputParts(input);
  if (!images.length && !files.length) return text;
  const blocks: Array<Record<string, unknown>> = [];
  for (const image of images) {
    if (image.type === "base64") {
      blocks.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
      continue;
    }
    const mediaType = mediaTypeOf(image.path);
    if (!IMAGE_TYPES.has(mediaType)) throw new AgentEngineError(`Claude takes PNG, JPEG, WebP or GIF images; ${image.path} is not one.`);
    blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: (await readFile(image.path)).toString("base64") } });
  }
  const named: string[] = [];
  for (const file of files) {
    const read = await readFileInput(file);
    if (read.mediaType === "application/pdf") {
      blocks.push({ type: "document", title: read.name, source: { type: "base64", media_type: "application/pdf", data: read.data.toString("base64") } });
    } else if (isTextMedia(read.mediaType)) {
      blocks.push({ type: "document", title: read.name, source: { type: "text", media_type: "text/plain", data: read.data.toString("utf8") } });
    } else if (IMAGE_TYPES.has(read.mediaType)) {
      blocks.push({ type: "image", source: { type: "base64", media_type: read.mediaType, data: read.data.toString("base64") } });
    } else {
      named.push(read.path ?? await saveAttachment(read.name, read.data));
    }
  }
  return [{ type: "text", text: text + attachedFilesNote(named) }, ...blocks] as unknown as SDKUserMessage["message"]["content"];
}

/** A user message for the input stream. A prompt's `uuid` is its turn ID. */
function userMessage(content: SDKUserMessage["message"]["content"], options: { priority?: "next"; uuid?: string } = {}): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(options.priority ? { priority: options.priority } : {}),
    ...(options.uuid ? { uuid: options.uuid } : {}),
  } as SDKUserMessage;
}

/** An async iterable the engine pushes user messages into; it ends only when told. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiting?: () => void;
  private ended = false;
  private taking = false;
  private drains: (() => void)[] = [];

  push(message: SDKUserMessage): void {
    if (this.ended) throw new RuntimeConnectionError("The Claude Code process has ended.");
    this.items.push(message);
    this.waiting?.();
  }

  end(): void {
    this.ended = true;
    this.waiting?.();
    this.drained();
  }

  /**
   * Resolves once the SDK has taken every message pushed so far. It writes a
   * message as it takes it, while control requests go straight out, so this
   * keeps an interrupt from overtaking a steer sent just before it.
   */
  flushed(): Promise<void> {
    if (this.ended || (!this.items.length && !this.taking)) return Promise.resolve();
    return new Promise((resolve) => this.drains.push(resolve));
  }

  private drained(): void {
    for (const resolve of this.drains.splice(0)) resolve();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    try {
      for (;;) {
        const item = this.items.shift();
        if (item) {
          this.taking = true;
          // Resumes when the SDK asks for the next message, after writing this one.
          yield item;
          this.taking = false;
          if (!this.items.length) this.drained();
          continue;
        }
        if (this.ended) return;
        await new Promise<void>((resolve) => (this.waiting = resolve));
        this.waiting = undefined;
      }
    } finally {
      this.taking = false;
      this.drained();
    }
  }
}

/** One catalogue row in the neutral shape. */
export function claudeModelInfo(model: SDKControlInitializeResponse["models"][number]): ModelInfo {
  return {
    id: model.value,
    label: model.displayName || model.value,
    ...(model.description ? { description: model.description } : {}),
    efforts: [...(model.supportedEffortLevels ?? [])],
    fastMode: model.supportsFastMode === true,
    isDefault: model.value === "default",
    ...(model.resolvedModel && model.resolvedModel !== model.value ? { resolvedModel: model.resolvedModel } : {}),
  };
}

/** Availability from the init result's account. */
function accountAvailability(init: SDKControlInitializeResponse, requireSubscription: boolean, minimumVersion: string): Availability {
  const version = init.claude_code_version;
  const tooOld = version ? checkMinimumVersion(version, minimumVersion) : undefined;
  if (tooOld) return { provider: "claude", ready: false, reason: "unsupported-version", message: `Claude Code ${version} is too old: ${tooOld}.`, version };
  const account = init.account ?? {};
  const onKey = Boolean((account.apiKeySource && account.apiKeySource !== "none") || (account.apiProvider && account.apiProvider !== "firstParty"));
  const versionField = version ? { version } : {};
  if (account.subscriptionType && !onKey) {
    return {
      provider: "claude",
      ready: true,
      reason: "ready",
      message: "Claude is signed in with a Claude subscription.",
      ...versionField,
      account: { kind: "subscription", plan: account.subscriptionType, ...(account.email ? { email: account.email } : {}) },
    };
  }
  if (onKey) {
    return requireSubscription
      ? { provider: "claude", ready: false, reason: "api-key", message: "Claude is using an API key, which bills per token. Run `claude` and sign in with your Claude subscription instead.", ...versionField, account: { kind: "api-key" } }
      : { provider: "claude", ready: true, reason: "ready", message: "Claude is signed in.", ...versionField, account: { kind: "api-key" } };
  }
  return { provider: "claude", ready: false, reason: "signed-out", message: "Claude is not signed in. Run `claude` and sign in, then try again.", ...versionField };
}

/** The SDK's `/usage` data, as far as this library reads it. */
interface ClaudeUsageData {
  session?: { model_usage?: ClaudeTotals };
  subscription_type?: string | null;
  rate_limits_available?: boolean;
  rate_limits?: Record<string, unknown> | null;
}

/** A window from the SDK's usage data, when it has a figure. */
function claudeWindow(value: unknown, kind: UsageWindow["kind"], name: string, model?: string): UsageWindow | undefined {
  const window = value as { utilization?: number | null; resets_at?: string | null } | null | undefined;
  if (typeof window?.utilization !== "number") return undefined;
  const resetsAt = window.resets_at ? new Date(window.resets_at) : undefined;
  return {
    kind,
    name,
    ...(model ? { model } : {}),
    usedPercent: window.utilization,
    ...(resetsAt && !Number.isNaN(resetsAt.getTime()) ? { resetsAt } : {}),
  };
}

/** What `/usage` shows, from a running Claude Code; undefined when its SDK has no call for it. */
async function readUsageData(query: Query): Promise<ClaudeUsageData | undefined> {
  const read = (query as unknown as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (options: { skipBehaviors: boolean }) => Promise<ClaudeUsageData> })
    .usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  return typeof read === "function" ? read.call(query, { skipBehaviors: true }) : undefined;
}

/** The SDK's usage data in the neutral shape. */
export function claudeUsageReport(data: ClaudeUsageData | undefined, checkedAt = new Date()): UsageReport {
  const plan = data?.subscription_type ?? undefined;
  const limits = data?.rate_limits;
  if (!data?.rate_limits_available || !limits) return { provider: "claude", checkedAt, available: false, ...(plan ? { plan } : {}), windows: [] };
  const windows = [
    claudeWindow(limits.five_hour, "session", "five_hour"),
    claudeWindow(limits.seven_day, "weekly", "seven_day"),
    claudeWindow(limits.seven_day_opus, "weekly", "seven_day_opus", "Opus"),
    claudeWindow(limits.seven_day_sonnet, "weekly", "seven_day_sonnet", "Sonnet"),
    ...(Array.isArray(limits.model_scoped) ? limits.model_scoped : []).map((scoped: { display_name?: string }) =>
      claudeWindow(scoped, "weekly", `seven_day_${String(scoped.display_name ?? "model").toLowerCase()}`, scoped.display_name),
    ),
  ].filter((window): window is UsageWindow => window !== undefined);
  return { provider: "claude", checkedAt, available: true, ...(plan ? { plan } : {}), windows };
}

/** Claude Code's slash commands (skills included) as commands. */
export function claudeCommands(init: Pick<SDKControlInitializeResponse, "commands">): CommandInfo[] {
  const seen = new Set<string>();
  const commands: CommandInfo[] = [];
  for (const command of init.commands ?? []) {
    if (!command?.name || seen.has(command.name)) continue;
    seen.add(command.name);
    commands.push({
      name: command.name,
      kind: "command",
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
      ...((command as { builtin?: boolean }).builtin ? { builtin: true } : {}),
    });
  }
  return commands;
}

/** A session listing in the neutral shape. Claude's times are Unix milliseconds. */
function claudeSummary(info: { sessionId: string; summary?: string; lastModified?: number; customTitle?: string; firstPrompt?: string; gitBranch?: string; cwd?: string; createdAt?: number; archived?: boolean }): ThreadSummary {
  const title = info.customTitle ?? info.summary;
  return {
    id: info.sessionId,
    provider: "claude",
    ...(info.cwd ? { cwd: info.cwd } : {}),
    ...(title ? { title } : {}),
    ...(info.firstPrompt ? { preview: info.firstPrompt } : {}),
    ...(info.createdAt ? { createdAt: new Date(info.createdAt) } : {}),
    ...(info.lastModified ? { updatedAt: new Date(info.lastModified) } : {}),
    ...(info.gitBranch ? { gitBranch: info.gitBranch } : {}),
    ...(info.archived !== undefined ? { archived: info.archived } : {}),
  };
}

/** The config folder Claude Code uses in an environment. */
function configHomeIn(env: Readonly<Record<string, string | undefined>>): string {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  return env.CLAUDE_CONFIG_DIR?.trim() || join(home || homedir(), ".claude");
}

/** Claude through the Claude Agent SDK. */
export class ClaudeEngine implements Engine {
  readonly provider = "claude" as const;
  private readonly sdk: ClaudeSdk;
  private readonly threads = new Set<ClaudeThread>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  private readonly spares: Array<{ key: string; thread: Promise<ClaudeThread>; timer: ReturnType<typeof setTimeout> }> = [];
  /** Reads sessions in a config folder that isn't this process's. */
  private elsewhere?: { home: string; worker: ClaudeSessionWorker };

  constructor(readonly options: ClaudeEngineOptions = {}) {
    this.sdk = options.sdk ?? sdkModule;
  }

  async availability(): Promise<Availability> {
    try {
      const init = await this.probe();
      return accountAvailability(init, this.options.requireSubscription !== false, this.minimumVersion);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/ENOENT|not found/iu.test(message)) {
        return { provider: "claude", ready: false, reason: "missing-executable", message: "Claude Code could not be found. Install it or set the engine's executable." };
      }
      return { provider: "claude", ready: false, reason: "probe-failed", message: `Claude Code did not start: ${message}` };
    }
  }

  async capabilities(): Promise<Capabilities> {
    return structuredClone(CLAUDE_CAPABILITIES);
  }

  runtimeVersion(options: RuntimeCheckOptions = {}): Promise<RuntimeVersionStatus> {
    return runtimeVersion("claude", { ...options, executable: this.options.executable, env: this.options.env, minimumVersion: this.options.minimumVersion });
  }

  async updateRuntime(options: RuntimeUpdateOptions = {}): Promise<RuntimeUpdateResult> {
    // The check after an update goes through this engine's SDK and environment, as its threads will.
    const host = { claudeSession: (binary: string) => claudeSessionVersion(this.sdk.query, binary, this.environment()), ...options.host };
    const result = await updateRuntime("claude", { ...options, host, executable: this.options.executable, env: this.options.env, minimumVersion: this.options.minimumVersion });
    // A prewarmed thread is still on the old binary, and the next startThread would take it.
    if (result.outcome === "updated") await this.closeSpares();
    return result;
  }

  async models(): Promise<ModelInfo[]> {
    return (await this.probe()).models.map(claudeModelInfo);
  }

  async usage(): Promise<UsageReport> {
    // An SDK without the call reports no limits rather than failing.
    return this.withProbe(async (query) => claudeUsageReport(await readUsageData(query)));
  }

  async commands(options: { cwd?: string } = {}): Promise<CommandInfo[]> {
    const cwd = options.cwd ?? tmpdir();
    if (!isAbsolute(cwd)) throw new AgentEngineError("commands() needs an absolute cwd.");
    // Settings load as a thread's would, so the user's, the project's and plugins' commands are listed.
    return claudeCommands(await this.withProbe((query) => query.initializationResult(), { cwd }));
  }

  async startThread(options: ThreadOptions): Promise<Thread> {
    const spare = this.claimSpare(options);
    if (spare) {
      const thread = await spare.catch(() => undefined);
      if (thread && !thread.isClosed) {
        this.threads.add(thread);
        return thread;
      }
    }
    const thread = new ClaudeThread(this, this.sdk, options, randomUUID(), false);
    await thread.open();
    this.threads.add(thread);
    return thread;
  }

  async resumeThread(threadId: string, options: ThreadOptions): Promise<Thread> {
    // A session is written only once a prompt reaches Claude; one that never got one opens fresh under the same ID.
    const exists = await Promise.resolve().then(() => this.sessions.getSessionInfo(threadId, { dir: options.cwd })).then(Boolean, () => true);
    const thread = new ClaudeThread(this, this.sdk, options, threadId, exists);
    await thread.open();
    this.threads.add(thread);
    return thread;
  }

  async forkThread(threadId: string, options: ForkOptions): Promise<Thread> {
    let upToMessageId: string | undefined;
    if (options.throughTurnId) {
      const messages = await this.sessions.getSessionMessages(threadId, { dir: options.cwd, includeSystemMessages: true });
      upToMessageId = lastEntryOfTurn(messages, options.throughTurnId);
    }
    const forked = await this.sessions.forkSession(threadId, { dir: options.cwd, ...(upToMessageId ? { upToMessageId } : {}), ...(options.title ? { title: options.title } : {}) });
    const thread = new ClaudeThread(this, this.sdk, options, forked.sessionId, true);
    await thread.open();
    this.threads.add(thread);
    return thread;
  }

  /**
   * Deletes the session transcript (the SDK's `deleteSession`), then the files
   * Claude Code keeps beside it: subagent transcripts, session environment,
   * file history, todos, debug logs and shell snapshots.
   */
  async deleteThread(threadId: string, options: { cwd: string }): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(threadId)) throw new AgentEngineError("That is not a Claude session ID.");
    const owner = [...this.threads].find((thread) => thread.id === threadId);
    await owner?.close();
    const home = this.configHome;
    const mine = (name: string) => name === threadId || name.startsWith(`${threadId}.`) || name.startsWith(`${threadId}-`);
    // Found before deleteSession removes the transcript, so emptied project folders can be tidied after.
    const projects = join(home, "projects");
    const holders: string[] = [];
    for (const project of await readdir(projects).catch(() => [] as string[])) {
      if ((await readdir(join(projects, project)).catch(() => [] as string[])).some(mine)) holders.push(join(projects, project));
    }
    await this.sessions.deleteSession(threadId, { dir: options.cwd }).catch(() => undefined);
    for (const dir of holders) {
      await removeMatching(dir, mine);
      // A project folder this thread emptied goes too; `rmdir` leaves one with anything still in it.
      await removeIfEmpty(dir, ["memory"]);
    }
    for (const dir of ["session-env", "file-history", "todos", "debug", "shell-snapshots"]) await removeMatching(join(home, dir), mine);
  }

  async listThreads(options: ListThreadsOptions = {}): Promise<ThreadSummary[]> {
    const limit = options.limit ?? 50;
    const search = options.search?.toLowerCase();
    const archived = options.archived ?? false;
    const dir = options.cwd ? { dir: options.cwd } : {};
    const found = new Map<string, ThreadSummary>();
    // A search, or a list of the archived ones, can need any session. Otherwise a page of the newest is
    // enough, and another is read only when archived ones, which the SDK lists with the rest, took places in it.
    const paged = !search && !archived && limit > 0;
    const seen = new Set<string>();
    for (let offset = 0; ; offset += limit) {
      const sessions = await this.sessions.listSessions({ ...dir, ...(paged ? { limit } : {}), ...(offset ? { offset } : {}) });
      const before = seen.size;
      for (const session of sessions) {
        seen.add(session.sessionId);
        if ((session.archived === true) === archived) found.set(session.sessionId, claudeSummary(session));
      }
      // A page with nothing new in it comes from an SDK that ignores the offset.
      if (!paged || sessions.length < limit || found.size >= limit || seen.size === before) break;
    }
    return [...found.values()]
      .filter((summary) => !search || [summary.title, summary.preview].some((text) => text?.toLowerCase().includes(search)))
      .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0))
      .slice(0, limit);
  }

  async readThread(threadId: string, options: { cwd: string }): Promise<ThreadHistory> {
    const info = await this.sessions.getSessionInfo(threadId, { dir: options.cwd });
    const messages = await this.sessions.getSessionMessages(threadId, { dir: options.cwd });
    return { ...claudeSummary(info ?? { sessionId: threadId, cwd: options.cwd }), turns: claudeHistory(messages) };
  }

  async renameThread(threadId: string, title: string, options: { cwd: string }): Promise<void> {
    await this.sessions.renameSession(threadId, title, { dir: options.cwd });
  }

  async archiveThread(threadId: string, options: { cwd: string }): Promise<void> {
    if (!this.sessions.archiveSession) throw new UnsupportedFeatureError("archive threads", "Claude", "the SDK given to the engine has no archiveSession");
    await this.sessions.archiveSession(threadId, { dir: options.cwd });
  }

  async unarchiveThread(threadId: string, options: { cwd: string }): Promise<void> {
    if (!this.sessions.unarchiveSession) throw new UnsupportedFeatureError("archive threads", "Claude", "the SDK given to the engine has no unarchiveSession");
    await this.sessions.unarchiveSession(threadId, { dir: options.cwd });
  }

  async login(): Promise<LoginFlow> {
    throw new UnsupportedFeatureError("start a sign-in", "Claude", "run `claude` and sign in there");
  }

  async logout(): Promise<void> {
    throw new UnsupportedFeatureError("sign out", "Claude", "run `claude` and use /logout");
  }

  /**
   * Without options, checks Claude Code starts and is signed in. With thread
   * options, opens that thread's process now; the next `startThread` with equal
   * options gets it, already initialised. An unclaimed one closes after ten minutes.
   */
  async prewarm(options?: ThreadOptions): Promise<void> {
    if (!options) {
      await this.probe();
      return;
    }
    const thread = new ClaudeThread(this, this.sdk, options, randomUUID(), false);
    const opening = thread.open().then(() => thread);
    const key = valueKey(options);
    const timer = setTimeout(() => {
      const index = this.spares.findIndex((spare) => spare.thread === opening);
      if (index >= 0) this.spares.splice(index, 1);
      void opening.then((spare) => spare.close(), () => undefined);
    }, SPARE_TTL_MS);
    timer.unref?.();
    this.spares.push({ key, thread: opening, timer });
    await opening;
  }

  async searchFiles(query: string, options: { cwd: string; limit?: number }): Promise<FileMatch[]> {
    return localFileSearch(query, options.cwd, options.limit);
  }

  async config(options: { cwd?: string } = {}): Promise<EffectiveConfig> {
    const resolved = await this.sessions.resolveSettings({ ...(options.cwd ? { cwd: options.cwd } : {}) });
    return {
      provider: "claude",
      values: resolved.effective as Record<string, unknown>,
      sources: resolved.sources.map((source) => ({ name: String(source.source), ...(source.path ? { path: source.path } : {}), values: source.settings as Record<string, unknown> })),
    };
  }

  async plugins(options: { cwd?: string } = {}): Promise<PluginInfo[]> {
    const cwd = options.cwd ?? tmpdir();
    const response = await this.withProbe((query) => query.reloadPlugins(), { cwd });
    return response.plugins.map((plugin) => ({
      id: plugin.name,
      name: plugin.name,
      installed: true,
      enabled: true,
      ...(plugin.source ? { marketplace: plugin.source } : {}),
      ...(plugin.version ? { version: plugin.version } : {}),
    }));
  }

  async installPlugin(_plugin: { name: string; marketplace?: string }): Promise<void> {
    throw new UnsupportedFeatureError("install plugins", "Claude", "run `claude plugin install`, or pass local plugins in claude.plugins");
  }

  async uninstallPlugin(_pluginId: string): Promise<void> {
    throw new UnsupportedFeatureError("uninstall plugins", "Claude", "run `claude plugin uninstall`");
  }

  async setSkillEnabled(_name: string, _enabled: boolean): Promise<void> {
    throw new UnsupportedFeatureError("turn skills on or off", "Claude", "choose a thread's skills with claude.skills");
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    await this.closeSpares();
    for (const thread of [...this.threads]) await thread.close().catch(() => undefined);
    this.elsewhere?.worker.close();
  }

  /** Closes the prewarmed threads no startThread has claimed. */
  private async closeSpares(): Promise<void> {
    for (const spare of this.spares.splice(0)) {
      clearTimeout(spare.timer);
      await spare.thread.then((thread) => thread.close(), () => undefined);
    }
  }

  /** @internal */
  forget(thread: ClaudeThread): void {
    this.threads.delete(thread);
  }

  /** @internal */
  get minimumVersion(): string {
    return this.options.minimumVersion ?? CLAUDE_CODE_MIN_VERSION;
  }

  /** @internal Claude's config folder: the one this engine's Claude Code processes use. */
  get configHome(): string {
    return this.options.configDir ?? configHomeIn(this.options.env ?? process.env);
  }

  /**
   * @internal The SDK's session functions, for this engine's config folder. They look in this process's
   * own, so for any other they run in a worker with its own environment.
   */
  get sessions(): Omit<ClaudeSdk, "query"> {
    const home = resolve(this.configHome);
    if (this.options.sdk || home === resolve(configHomeIn(process.env))) return this.sdk;
    if (this.elsewhere?.home !== home) {
      this.elsewhere?.worker.close();
      this.elsewhere = { home, worker: new ClaudeSessionWorker({ ...this.environment(), CLAUDE_CONFIG_DIR: home }) };
    }
    return this.elsewhere.worker.calls;
  }

  /**
   * @internal How MCP servers reach a Claude Code process. Always set, since the SDK warns
   * when a custom executable leaves it unset; only the bundled one is sure to take `initialize`.
   * `ownClaudeCode` is true when the process isn't the bundled binary (an executable or spawner was given).
   */
  mcpServersDelivery(ownClaudeCode: boolean): "argv" | "initialize" {
    return this.options.mcpServersDelivery ?? (ownClaudeCode ? "argv" : "initialize");
  }

  /** @internal The child environment: base plus thread extras, minus API keys when required. */
  environment(extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {
      CLAUDE_AGENT_SDK_CLIENT_APP: "agent-engines",
      // Since 2.1.337 a finished `auto` turn is marked as an error, its reply in the error's place, when auto
      // mode's check wasn't available for one action. That action was refused and reported as a notice already.
      CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: "1",
    };
    for (const [key, value] of Object.entries({ ...(this.options.env ?? process.env), ...extra })) {
      if (value !== undefined) env[key] = value;
    }
    if (this.options.configDir) env.CLAUDE_CONFIG_DIR = this.options.configDir;
    if (this.options.requireSubscription !== false) for (const name of API_KEY_VARIABLES) delete env[name];
    return env;
  }

  /** A prewarmed thread opened with these options, taken off the shelf. */
  private claimSpare(options: ThreadOptions): Promise<ClaudeThread> | undefined {
    if (!this.spares.length) return undefined;
    const key = valueKey(options);
    const index = this.spares.findIndex((spare) => spare.key === key);
    if (index < 0) return undefined;
    const [spare] = this.spares.splice(index, 1);
    clearTimeout(spare!.timer);
    return spare!.thread;
  }

  /** Starts Claude Code without a prompt, reads its init result and stops it. No model is called. */
  private probe(): Promise<SDKControlInitializeResponse> {
    return this.withProbe((query) => query.initializationResult());
  }

  /**
   * Starts Claude Code without a prompt, asks it something and stops it. No
   * model is called and no MCP server starts. With `settings`, the settings files
   * for that folder load as a thread's would; without, none do.
   */
  private async withProbe<T>(use: (query: Query) => Promise<T>, settings?: { cwd: string }): Promise<T> {
    const input = new InputQueue();
    const probe = this.sdk.query({
      prompt: input,
      options: {
        cwd: settings?.cwd ?? tmpdir(),
        env: this.environment(),
        ...(settings ? {} : { settingSources: [], tools: [] }),
        strictMcpConfig: true,
        mcpServers: {},
        persistSession: false,
        ...(this.options.executable ? { pathToClaudeCodeExecutable: this.options.executable } : {}),
        mcpServersDelivery: this.mcpServersDelivery(Boolean(this.options.executable)),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        use(probe),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AgentEngineError("Claude Code did not initialise in time.")), PROBE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      input.end();
      probe.close();
    }
  }
}

/** Removes entries of a directory whose names match; returns how many. */
async function removeMatching(dir: string, match: (name: string) => boolean): Promise<number> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter(match);
  for (const name of names) await rm(join(dir, name), { recursive: true, force: true });
  return names.length;
}

/** Removes a directory if nothing is left in it but the named subfolders, themselves empty. */
async function removeIfEmpty(dir: string, emptySubfolders: string[]): Promise<void> {
  for (const name of emptySubfolders) await rmdir(join(dir, name)).catch(() => undefined);
  await rmdir(dir).catch(() => undefined);
}

type StoredMessage = { type: string; uuid: string; message: unknown; parent_tool_use_id?: string | null };

/** The last stored entry of the turn that began with prompt `turnId`: where a fork that keeps it is cut. */
function lastEntryOfTurn(messages: readonly StoredMessage[], turnId: string): string {
  const start = messages.findIndex((message) => message.uuid === turnId);
  if (start < 0) throw new AgentEngineError(`No turn ${turnId} on this thread.`);
  let last = messages[start]!.uuid;
  for (const message of messages.slice(start + 1)) {
    if (isPrompt(message)) break;
    last = message.uuid;
  }
  return last;
}

/** The permission mode for an access level and mode. */
function permissionModeFor(access: Access | undefined, mode: ThreadMode | undefined): PermissionMode | undefined {
  if (mode === "plan") return "plan";
  switch (access) {
    case "full":
      return "bypassPermissions";
    case "auto":
      return "auto";
    case "accept-edits":
      return "acceptEdits";
    case "ask":
      return "default";
    case "read-only":
      return "dontAsk";
    default:
      return mode === "default" ? "default" : undefined;
  }
}

/** The system prompt `claude` options give, if they do: a whole one, or the agent that answers in the thread. */
function claudePrompt({ claude }: ThreadOptions): unknown[] {
  return [claude?.extra?.systemPrompt ?? claude?.systemPrompt, claude?.extra?.agent];
}

/** The system prompt a thread starts with. `instructions` are only part of Claude Code's own. */
function systemPrompt(options: ThreadOptions): unknown {
  const { instructions } = options;
  return claudePrompt(options)[0] ?? { type: "preset", preset: "claude_code", ...(instructions ? { append: instructions } : {}) };
}

/** Options `planChange` settles itself, and `codex`, which Claude ignores. */
const PLANNED_APART = new Set<keyof ThreadOptions>(["model", "effort", "fastMode", "mode", "access", "outputSchema", "serviceTier", "cwd", "codex", "instructions", "claude"]);

/** What Stop can do here. */
const STOP = { name: "Claude", scopes: CLAUDE_CAPABILITIES.stopScopes };

/** One Claude session and the Claude Code process serving it. */
class ClaudeThread implements Thread {
  readonly provider = "claude" as const;
  private readonly normalizer: ClaudeNormalizer;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly pendingRequests = new Set<() => void>();
  private query?: Query;
  private input?: InputQueue;
  private current?: TurnHandle;
  private last?: LastTurn;
  private interruptRequested = false;
  /** Whether Claude has produced output for the current turn, so an interrupt reaches it. */
  private turnRunning = false;
  /**
   * An interrupt sent before Claude started the turn: Claude ignores one that
   * arrives before it reads the prompt, so it is sent again once the turn runs.
   */
  private pendingStop?: () => Promise<void>;
  /**
   * Set while an interrupt's receipt is being settled. Claude's messages wait
   * for it, so the interrupted turn still gets the receipt's warning before
   * its result ends it.
   */
  private settling?: Promise<void>;
  /** Ends an interrupted turn whose prompt Claude neither gave back nor started. */
  private giveUp?: ReturnType<typeof setTimeout>;
  /** A prompt given up on may still run late: the turn it starts is stopped at once. */
  private abandoned = false;
  /** Until when a turn Claude starts by itself is taken as its answer to what Stop ended: `Infinity` while that turn is still ending. */
  private quietUntil = 0;
  /** Such a turn is under way, interrupted and kept from the app. */
  private hushed = false;
  /**
   * The current turn's prompt is a slash command (`/compact` and the like),
   * which Claude Code answers itself with a zero-turn result and no model output.
   */
  private localPrompt = false;
  private lastText = "";
  /** What became of every steer this thread sent. */
  private readonly steers: SteerLedger;
  /**
   * Whether the running Claude Code reports what it does with each message (`command_lifecycle`).
   * Every version this engine accepts does; without it, steers are matched to the IDs on a result.
   */
  private receipts = false;
  /** Claude has started the current turn's own prompt. */
  private promptStarted = false;
  /** The current turn has had a result already, and goes on with a message that was queued behind it. */
  private followingOn = false;
  /**
   * A result kept back while Claude still has input for the turn: a steer that arrived too late for this
   * reply runs straight after it. If that doesn't start in time, the turn ends with this result.
   */
  private earlier?: { turn: TurnHandle; result: Record<string, any>; timer: ReturnType<typeof setTimeout> };
  private expectedModel?: string;
  private prompted: boolean;
  private closed = false;
  private model?: string;
  private effort?: string;
  private fastMode?: boolean;
  private access?: Access;
  private mode?: ThreadMode;
  /** Claude's model list, from the running process. */
  private catalogue: SDKControlInitializeResponse["models"] = [];
  /** A new process being opened, shared by every call that needs one. */
  private opening?: Promise<void>;
  /** Settles when the current process's messages end, and, after a forced stop, when the old one's do. */
  private pumping?: Promise<void>;
  private leaving?: Promise<void>;
  /** The options as they were when the thread opened, for `planChange`. */
  private openedWith: ReturnType<typeof optionKeys>;
  /** The thread's system prompt when it opened: all of it, and what of it came from `claude`. */
  private readonly openedPrompt: { whole: string; claude: string };
  /** The thread's own MCP servers, which a later process has to start with too. */
  private mcpServers?: Record<string, McpServer>;
  /** The output schema the running process was started with, as JSON; empty for none. */
  private processSchema = "";
  /** Whether the running process was started able to skip permissions, and with the tools that write turned off. */
  private processCanBypass = false;
  private processReadOnly = false;
  /**
   * The session's running totals when the last turn ended, which the next turn's usage is measured from.
   * Undefined while they aren't known: a process that resumes a session carries on from totals it read
   * from the transcript, which aren't always those this handle last saw (a process that crashed saved none).
   */
  private totals?: ClaudeTotals;
  /** Settles once the latest turn's own prompt has gone to Claude, or can't. */
  private prompting?: Promise<void>;
  /** The totals a resumed process started from, still being read. */
  private startingTotals?: Promise<ClaudeTotals | undefined>;
  /** Where the next process resumes the session from, after a rewind. */
  private resumeAt?: { at: string; dropsTurn?: string };
  /** A seed still to put before the first message. */
  private seedPending: boolean;
  /** The turn whose prompt carries the seed. If that prompt never ran, the next one carries it. */
  private seeding?: TurnHandle;

  constructor(
    private readonly engine: ClaudeEngine,
    private readonly sdk: ClaudeSdk,
    private readonly options: ThreadOptions,
    readonly id: string,
    resumed: boolean,
  ) {
    if (!isAbsolute(options.cwd)) throw new AgentEngineError("A thread needs an absolute cwd.");
    if (options.serviceTier !== undefined) throw new UnsupportedFeatureError("select a service tier", "Claude", "use fastMode instead");
    stopSettings(options.interrupt, undefined, STOP);
    this.normalizer = new ClaudeNormalizer(id);
    this.steers = new SteerLedger((steerId, status, turnId) => this.dispatch({ threadId: id, turnId, type: "steer.updated", steerId, status }));
    this.openedWith = optionKeys(options);
    this.openedPrompt = { whole: valueKey(systemPrompt(options)), claude: valueKey(claudePrompt(options)) };
    this.prompted = resumed;
    this.model = options.model;
    this.effort = options.effort;
    this.fastMode = options.fastMode;
    this.mcpServers = options.mcpServers;
    this.access = options.access;
    this.mode = options.mode;
    this.processSchema = options.outputSchema ? JSON.stringify(options.outputSchema) : "";
    this.seedPending = !resumed && Boolean(options.seed?.turns.length);
    this.knowMcpServers(options.mcpServers);
    for (const agent of Object.values(options.agents ?? {})) for (const entry of agent.claude?.mcpServers ?? []) if (typeof entry !== "string") this.knowMcpServers(entry);
  }

  private knowMcpServers(servers: Record<string, McpServer> | undefined): void {
    for (const name of Object.keys(servers ?? {})) this.normalizer.mcpServers.add(name);
  }

  get activeTurn(): Turn | undefined {
    return this.current && !this.current.done ? this.current : undefined;
  }

  /** @internal */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Starts the Claude Code process and checks, before any prompt, the sign-in,
   * the version and (unless `strictModel` is false) that the model and effort
   * are in the catalogue.
   */
  async open(): Promise<void> {
    if (this.leaving) await this.leaving;
    if (this.closed) throw new AgentEngineError("This thread is closed.");
    const deadline = new OpenDeadline(this.options.openTimeoutMs, "Claude Code");
    const input = new InputQueue();
    const abortController = new AbortController();
    // A turn can have moved a running process to a model without the thread's effort, and Claude Code then
    // uses the nearest level below. It does here too, so the thread mustn't be refused for it.
    const checkedEffort = this.offers(this.effort) ? this.effort : undefined;
    const options = this.sdkOptions(abortController);
    const query = this.sdk.query({ prompt: input, options });
    this.input = input;
    this.query = query;
    this.processCanBypass = options.allowDangerouslySkipPermissions === true;
    this.processReadOnly = this.access === "read-only";
    this.receipts = false;
    let init: SDKControlInitializeResponse;
    try {
      init = await deadline.race(query.initializationResult());
      const state = accountAvailability(init, this.engine.options.requireSubscription !== false, this.engine.minimumVersion);
      if (state.reason === "unsupported-version") throw new RuntimeCompatibilityError(state.message);
      if (!state.ready) throw new RuntimeAuthError(state.message);
      this.catalogue = init.models ?? [];
      this.checkModel(checkedEffort);
    } catch (error) {
      input.end();
      query.close();
      if (this.query === query) this.query = undefined;
      throw error;
    }
    // A forced stop, or close(), can have ended this process while it was being checked.
    if (this.query !== query) throw new RuntimeConnectionError("The Claude Code process has ended.");
    this.totals = this.prompted ? undefined : {};
    this.startingTotals = this.prompted ? readUsageData(query).then((data) => data?.session?.model_usage, () => undefined) : undefined;
    this.pumping = this.pump(query);
  }

  run(input: TurnInput, turnOptions: TurnOptions = {}): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; steer it or wait for it to end.");
    const turn = this.newTurn();
    this.localPrompt = (typeof input === "string" ? input : input.text).trimStart().startsWith("/");
    // A turn stopped while its settings were on their way has ended, but they can still arrive.
    const earlier = this.prompting;
    this.prompting = (async () => {
      await earlier;
      if (turn.done) return;
      const { model, effort, fastMode } = this;
      try {
        if (turnOptions.serviceTier !== undefined) throw new UnsupportedFeatureError("select a service tier", "Claude", "use fastMode instead");
        const schema = turnOptions.outputSchema === null ? undefined : (turnOptions.outputSchema ?? this.options.outputSchema);
        const schemaKey = schema ? JSON.stringify(schema) : "";
        // These stick, so a process started from now on has to start with them.
        this.model = turnOptions.model || model;
        this.effort = turnOptions.effort || effort;
        this.fastMode = turnOptions.fastMode ?? fastMode;
        try {
          await this.applySettings(turnOptions.access ?? this.access, turnOptions.mode ?? this.mode, schemaKey);
          const query = await this.ready();
          if (turnOptions.model) await query.setModel(turnOptions.model);
          const flags: Record<string, unknown> = {};
          if (turnOptions.effort) flags.effortLevel = turnOptions.effort;
          if (turnOptions.fastMode !== undefined) flags.fastMode = turnOptions.fastMode;
          if (Object.keys(flags).length) await query.applyFlagSettings(flags as Parameters<Query["applyFlagSettings"]>[0]);
        } catch (error) {
          Object.assign(this, { model, effort, fastMode });
          throw error;
        }
        if (turnOptions.model) this.expectModel();
        turn.expectsOutput = Boolean(schema);
        if (turn.done) return;
        const preamble = this.seedPending && this.options.seed ? seedPreamble(this.options.seed) : "";
        if (preamble) this.seeding = turn;
        this.seedPending = false;
        await this.sendPrompt(turn, await claudeContent(prefixInput(input, preamble)));
      } catch (error) {
        this.failTurn(turn, error);
      }
    })();
    return turn;
  }

  compact(): Turn {
    if (this.activeTurn) throw new AgentEngineError("A turn is already running on this thread; compact after it ends.");
    const turn = this.newTurn();
    this.localPrompt = true;
    this.prompting = Promise.resolve(this.prompting).then(() => this.ready()).then(() => this.sendPrompt(turn, "/compact")).catch((error: unknown) => this.failTurn(turn, error));
    return turn;
  }

  /** Sends a turn's own prompt, once it's known what the session had used before it. */
  private async sendPrompt(turn: TurnHandle, content: SDKUserMessage["message"]["content"]): Promise<void> {
    await this.readTotals();
    // The process can die, or the thread close, while this waits. That ended the turn, so its prompt mustn't run.
    if (turn.done) return;
    // A stop sent before now reached Claude with nothing to stop.
    if (this.interruptRequested) return this.finish(turn, { status: "interrupted" });
    this.send(userMessage(content, { uuid: turn.turnId! }));
    turn.prompt = "unknown";
  }

  /**
   * Gives the process the access, mode and schema a turn asks for. Claude Code switches most of them while it
   * runs. The rest it takes only at launch, so those restart it, which would stop its background work: with
   * any running, this throws and changes nothing.
   */
  private async applySettings(access: Access | undefined, mode: ThreadMode | undefined, schema: string): Promise<void> {
    const schemaChanged = schema !== this.processSchema;
    const accessChanged = access !== this.access;
    if (!schemaChanged && !accessChanged && mode === this.mode) return;
    const query = this.query;
    const live = query === undefined || (!schemaChanged && await this.switchPermissions(query, access, mode, accessChanged));
    // A process that died, or was closed, while it was asked hasn't refused: its turn has ended.
    if (this.query !== query) throw new RuntimeConnectionError("The Claude Code process has ended.");
    if (!live) {
      const work = this.losses();
      if (work.length) {
        const what = [...(accessChanged ? ["access level"] : []), ...(schemaChanged ? ["output schema"] : [])].join(" and ") || "mode";
        const scheduled = work.every((item) => item.kind === "wakeup");
        throw new AgentEngineError(
          `Claude Code has to restart to change the ${what}, which would ${scheduled ? "cancel what it has scheduled" : "stop its background work"} (${work.map((item) => item.description || item.id).join(", ")}). `
          + (scheduled ? "Wait for that to run, or close the thread and resume it to go without." : "Wait for that to end or stop it with stopTask(), then send this again."),
        );
      }
    }
    this.access = access;
    this.mode = mode;
    this.processSchema = schema;
    if (!live) await this.relaunch();
  }

  /** Switches the running process's permissions, if it can: false when only a restart will do. */
  private async switchPermissions(query: Query, access: Access | undefined, mode: ThreadMode | undefined, accessChanged: boolean): Promise<boolean> {
    if (this.needsRestart(access)) return false;
    const target = (accessChanged ? this.launchPermissionMode(access, mode) : permissionModeFor(access, mode)) ?? "default";
    const answer = await query.setPermissionMode(target).catch(() => ({ mode: undefined, refused: true }));
    if (answer && "refused" in answer) return false;
    if (answer?.mode === undefined || answer.mode === target) return true;
    // Claude Code chose another mode (an account without `auto`, say). Put back the one it had, as the turn may not go ahead.
    await query.setPermissionMode(this.launchPermissionMode(this.access, this.mode) ?? "default").catch(() => undefined);
    return false;
  }

  /** Whether an access level is one the running process can't switch to. */
  private needsRestart(access: Access | undefined): boolean {
    // Skipping permissions has to be allowed at launch, and `read-only` turns tools off there.
    return (access === "full" && !this.processCanBypass) || (access === "read-only") !== this.processReadOnly;
  }

  /** What ending the process would lose: background work, and what it has scheduled once. */
  private losses(): PendingWork[] {
    return [
      ...this.normalizer.backgroundWork().map(({ id, kind, description }) => ({ id, kind, description, lostOnClose: true })),
      ...this.normalizer.wakeups.pending().filter((wakeup) => wakeup.lostOnClose),
      ...this.steers.held(),
    ];
  }

  async pendingWork(): Promise<PendingWork[]> {
    const turn = this.activeTurn && this.current ? [{ id: this.current.turnId!, kind: "turn", description: "The running turn", lostOnClose: true }] : [];
    return [...turn, ...this.losses(), ...this.normalizer.wakeups.pending().filter((wakeup) => !wakeup.lostOnClose)];
  }

  async planChange(options: ThreadOptions): Promise<ChangePlan> {
    const changes: Array<[keyof ThreadOptions, ChangePlan["how"]]> = [];
    for (const name of ["model", "effort", "fastMode"] as const) {
      if (options[name] !== undefined && options[name] !== this[name]) changes.push([name, "live"]);
    }
    if (options.mode !== undefined && options.mode !== (this.mode ?? "default")) changes.push(["mode", "live"]);
    const access = options.access ?? this.access;
    if (access !== this.access) changes.push(["access", this.query && this.needsRestart(access) ? "restart" : "live"]);
    if ((options.outputSchema ? JSON.stringify(options.outputSchema) : "") !== this.processSchema) changes.push(["outputSchema", this.query ? "restart" : "live"]);
    if (options.serviceTier !== undefined) changes.push(["serviceTier", "refused"]);
    if (options.cwd !== this.options.cwd) changes.push(["cwd", "new-thread"]);
    // Claude Code records a session's system prompt with its first request and uses that one from then on,
    // whatever it's resumed with, unless it's told not to.
    const prompt = systemPrompt(options);
    const newPrompt = (prompt as { snapshot?: unknown }).snapshot === false ? "reopen" : "new-thread";
    const claudeChanged = valueKey(claudePrompt(options)) !== this.openedPrompt.claude;
    if (optionChanged(this.openedWith, options, "claude")) changes.push(["claude", claudeChanged ? newPrompt : "reopen"]);
    // Claude isn't given instructions when there's a whole prompt, so then they don't count.
    if (!claudeChanged && valueKey(prompt) !== this.openedPrompt.whole) changes.push(["instructions", newPrompt]);
    for (const name of changedOptions(this.openedWith, options, PLANNED_APART)) changes.push([name, "reopen"]);
    const plan = costliest(changes);
    const ends = plan.how === "restart" || plan.how === "reopen";
    return { ...plan, blockedBy: ends ? (await this.pendingWork()).filter((work) => work.lostOnClose) : [] };
  }

  /** An explicit Claude permission mode wins, except that plan mode is the thread's mode. One in `extra` wins over both, as at launch. */
  private launchPermissionMode(access: Access | undefined, mode: ThreadMode | undefined): PermissionMode | undefined {
    const extra = this.options.claude?.extra?.permissionMode as PermissionMode | undefined;
    if (extra) return extra;
    return mode === "plan" ? "plan" : ((this.options.claude?.permissionMode as PermissionMode | undefined) ?? permissionModeFor(access, mode));
  }

  /** Before a resumed process's first prompt: waits, briefly, for the totals it started from. */
  private async readTotals(): Promise<void> {
    const reading = this.startingTotals;
    if (!reading) return;
    this.startingTotals = undefined;
    let totals: ClaudeTotals | undefined;
    await bounded(reading.then((read) => (totals = read)), TOTALS_LIMIT_MS);
    this.totals ??= totals;
  }

  /**
   * The tokens used since the last turn ended, from the session's running totals in a result. Undefined when it
   * isn't known where they stood: this result's totals are then where the next turn is measured from.
   */
  private usageSinceLastTurn(result: Record<string, any>): TokenUsage | undefined {
    const now = result.modelUsage as ClaudeTotals | undefined;
    // A result for a failed start or a crash carries zeros, or nothing, in place of the totals.
    if (!now || (result.is_error && !claudeTurnUsage(now, {})?.totalTokens)) return undefined;
    const before = this.totals;
    this.totals = now;
    return before && claudeTurnUsage(now, before);
  }

  review(target: ReviewTarget): Turn {
    return this.run(reviewPrompt(target));
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async subagentTranscript(agentId: string): Promise<TranscriptEntry[]> {
    const messages = await this.engine.sessions.getSubagentMessages(this.id, agentId, { dir: this.options.cwd });
    return claudeTranscript(messages, this.normalizer.mcpServers);
  }

  async lastTurn(): Promise<LastTurn | undefined> {
    if (this.current && !this.current.done) return { turnId: this.current.turnId!, status: "running", text: "" };
    if (this.last) return this.last;
    const messages = await this.engine.sessions.getSessionMessages(this.id, { dir: this.options.cwd }).catch(() => []);
    const entries = claudeTranscript(messages.filter((message) => !message.parent_tool_use_id));
    if (!entries.length) return undefined;
    const reply = [...entries].reverse().find((entry) => entry.kind === "message" && entry.role === "assistant");
    return { status: "unknown", text: reply?.kind === "message" ? reply.text : "" };
  }

  async interruptTurn(turnId: string, options?: InterruptOptions): Promise<void> {
    stopSettings(this.options.interrupt, options, STOP);
    if (this.current && !this.current.done && this.current.turnId === turnId) await this.current.interrupt(options);
  }

  async mcpStatus(): Promise<McpServerState[]> {
    const query = await this.ready();
    return (await query.mcpServerStatus()).map((server) => ({
      name: server.name,
      status: server.status,
      tools: (server.tools ?? []).map((tool) => tool.name),
    }));
  }

  /**
   * Restores files first (they need the running process and the prompt's
   * checkpoint), then starts a new process that resumes the session from the
   * last entry before `beforeTurnId`.
   */
  async rewind(beforeTurnId: string, options: { files?: boolean } = {}): Promise<RewindResult> {
    if (this.activeTurn) throw new AgentEngineError("A turn is running; rewind after it ends.");
    if (options.files && !this.options.fileCheckpoints) {
      throw new UnsupportedFeatureError("put files back on rewind", "Claude", "start the thread with fileCheckpoints: true");
    }
    const messages = await this.engine.sessions.getSessionMessages(this.id, { dir: this.options.cwd, includeSystemMessages: true });
    const index = messages.findIndex((message) => message.uuid === beforeTurnId);
    if (index < 0 || !isPrompt(messages[index]!)) throw new AgentEngineError(`No turn ${beforeTurnId} on this thread.`);
    const anchor = messages[index - 1]?.uuid;
    if (!anchor) throw new AgentEngineError("There is nothing before the first turn to go back to; start a new thread instead.");
    const later = messages.slice(index).filter(isPrompt);
    let files: RewindResult["files"];
    if (options.files) {
      const result = await (await this.ready()).rewindFiles(beforeTurnId);
      if (!result.canRewind) throw new AgentEngineError(`Claude could not put the files back: ${result.error ?? "no checkpoint for that turn"}.`);
      files = {
        method: "checkpoint",
        paths: result.filesChanged ?? [],
        ...(result.insertions !== undefined ? { insertions: result.insertions } : {}),
        ...(result.deletions !== undefined ? { deletions: result.deletions } : {}),
      };
      // Claude gives only a count, so these can't be listed in `files.skipped`.
      const left = result.skippedForFailedBackup ?? 0;
      if (left > 0) {
        this.dispatch({
          threadId: this.id, turnId: "", type: "notice", kind: "warning",
          message: `Claude left ${left === 1 ? "1 file as it was" : `${left} files as they were`} in the rewind, because a backup had failed.`,
        });
      }
    }
    // Claude checks the dropped range is one turn when told which; with several it is left unchecked.
    this.resumeAt = { at: anchor, ...(later.length === 1 ? { dropsTurn: beforeTurnId } : {}) };
    this.last = undefined;
    await this.relaunch();
    return { droppedTurns: later.length, ...(files ? { files } : {}) };
  }

  async history(): Promise<HistoryTurn[]> {
    return claudeHistory(await this.engine.sessions.getSessionMessages(this.id, { dir: this.options.cwd }), this.normalizer.mcpServers);
  }

  async rename(title: string): Promise<void> {
    await this.engine.sessions.renameSession(this.id, title, { dir: this.options.cwd });
    this.dispatch({ threadId: this.id, turnId: "", type: "thread.renamed", title });
  }

  async contextUsage(): Promise<ContextUsage> {
    const usage = await (await this.ready()).getContextUsage();
    return {
      usedTokens: usage.totalTokens,
      maxTokens: usage.maxTokens,
      percent: usage.percentage,
      categories: usage.categories.map((category) => ({ name: category.name, tokens: category.tokens, kind: category.kind })),
    };
  }

  async setGoal(_objective: string): Promise<Goal> {
    throw new UnsupportedFeatureError("keep a goal across turns", "Claude", "re-prompt from the app until the work is done");
  }

  async goal(): Promise<Goal | undefined> {
    throw new UnsupportedFeatureError("keep a goal across turns", "Claude");
  }

  async clearGoal(): Promise<void> {
    throw new UnsupportedFeatureError("keep a goal across turns", "Claude");
  }

  async shell(_command: string): Promise<void> {
    throw new UnsupportedFeatureError("run a user shell command in a thread", "Claude", "ask the agent to run it, or run it in the app");
  }

  async tasks(): Promise<TaskInfo[]> {
    return this.normalizer.runningTasks();
  }

  async stopTask(taskId: string): Promise<void> {
    await (await this.ready()).stopTask(taskId);
  }

  async setMcpServers(servers: Record<string, McpServer>): Promise<McpChangeResult> {
    const result = await (await this.ready()).setMcpServers(claudeMcpServers(servers));
    this.mcpServers = servers;
    this.openedWith = new Map([...this.openedWith, ...optionKeys({ cwd: this.options.cwd, mcpServers: servers })]);
    this.knowMcpServers(servers);
    return { added: result.added, removed: result.removed, errors: result.errors };
  }

  async reconnectMcp(server: string): Promise<void> {
    await (await this.ready()).reconnectMcpServer(server);
  }

  async toggleMcp(server: string, enabled: boolean): Promise<void> {
    await (await this.ready()).toggleMcpServer(server, enabled);
  }

  async mcpLogin(_server: string): Promise<{ url: string }> {
    throw new UnsupportedFeatureError("start an MCP server's sign-in", "Claude", "a server that needs one asks through a url elicitation request");
  }

  async readMcpResource(server: string, uri: string): Promise<McpResourceContent[]> {
    const response = await (await this.ready()).readMcpResource(server, uri);
    return response.contents.map((content) => ({
      uri: content.uri,
      ...(content.mimeType ? { mimeType: content.mimeType } : {}),
      ...(content.text !== undefined ? { text: content.text } : {}),
      ...(content.blob !== undefined ? { blob: content.blob } : {}),
    }));
  }

  async reloadSkills(): Promise<CommandInfo[]> {
    const query = await this.ready();
    await query.reloadSkills();
    return claudeCommands({ commands: await query.supportedCommands() });
  }

  async reloadPlugins(): Promise<void> {
    await (await this.ready()).reloadPlugins();
  }

  async export(): Promise<PortableTranscript> {
    return { provider: "claude", threadId: this.id, turns: await this.history() };
  }

  async realtime(): Promise<RealtimeSession> {
    throw new UnsupportedFeatureError("open a realtime voice session", "Claude");
  }

  async settings(): Promise<ThreadSetting[]> {
    throw new UnsupportedFeatureError("list session settings", "Claude", "set model, effort and mode with run options");
  }

  async setSetting(): Promise<ThreadSetting[]> {
    throw new UnsupportedFeatureError("change session settings", "Claude", "set model, effort and mode with run options");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelRequests();
    clearTimeout(this.giveUp);
    this.processGone();
    if (this.current && !this.current.done) this.finish(this.current, { status: "interrupted", unread: "dropped" });
    this.engine.forget(this);
    this.input?.end();
    this.query?.close();
    this.query = undefined;
  }

  /** A new current turn. One Claude starts for a steer it kept has that steer's ID. */
  private newTurn(id: string = randomUUID()): TurnHandle {
    const sending = new Set<Promise<void>>();
    /** Stops still waiting for the turn to end. */
    let stops = 0;
    const turn: TurnHandle = new TurnHandle(this.id, {
      steer: async (input) => {
        if (turn.done || this.current !== turn) throw new SteerRejectedError("The turn has ended; start a new one.");
        if (this.interruptRequested) throw new SteerRejectedError("The turn is being stopped; start a new one.");
        // Its ID is the message's own, so Claude's receipts name it.
        const uuid = randomUUID();
        const steer = this.steers.begin(uuid, turn.turnId!);
        const earlier = Promise.allSettled([...sending]);
        const sent = (async () => {
          const content = await claudeContent(input);
          // Never ahead of the prompt it steers, or of a steer sent before it.
          await this.prompting;
          await earlier;
          if (turn.done) throw new SteerRejectedError("The turn has ended; start a new one.");
          this.send(userMessage(content, { priority: "next", uuid }));
          this.steers.accept(uuid);
        })();
        sending.add(sent);
        try {
          await sent;
        } catch (error) {
          this.steers.refuse(uuid);
          throw error;
        } finally {
          sending.delete(sent);
        }
        return steer;
      },
      interrupt: async (options) => {
        const { forceAfterMs, scope } = stopSettings(this.options.interrupt, options, STOP);
        if (turn.done || this.current !== turn) return;
        this.interruptRequested = true;
        const stop = async () => {
          // A prompt that hasn't gone to Claude yet won't go now, so nothing else would end its turn.
          const endUnsent = () => {
            if (turn.prompt === "dropped") this.finish(turn, { status: "interrupted" });
          };
          const query = this.query;
          if (!query) return endUnsent();
          const settled = (async () => {
            // Steers sent before the interrupt reach Claude first, so its receipt lists them.
            await bounded(Promise.allSettled([...sending]).then(() => this.input?.flushed()), FLUSH_LIMIT_MS);
            if (turn.done || this.query !== query) return;
            // Claude spares these, as `perTaskStopAffordance` asks. They go first, as it hears of most that
            // way while the turn still runs. One it hears of later wakes it, which `hush` is for.
            const tasks = this.stoppedWith(scope);
            if (tasks.length) this.quietUntil = Infinity;
            for (const id of tasks) void Promise.resolve(query.stopTask(id)).catch(() => undefined);
            const receipt = await query.interrupt();
            if (receipt) await this.withdraw(turn, query, receipt.still_queued);
            endUnsent();
          })();
          this.hold(settled);
          await settled;
        };
        if (!this.turnRunning) this.pendingStop = stop;
        stops += 1;
        try {
          await endWithin(turn, stop(), forceAfterMs, () => this.forceEnd(turn, { status: "interrupted" }));
        } catch (error) {
          // Claude wouldn't stop it, and the app chose to wait: it runs on, and can be steered again.
          if (stops === 1 && this.current === turn && !turn.done) {
            this.interruptRequested = false;
            this.pendingStop = undefined;
            this.quietUntil = 0;
          }
          throw error;
        } finally {
          stops -= 1;
        }
      },
    });
    turn.setId(id);
    this.current = turn;
    // Lets go of a finished turn: nobody may have read its events, and an idle thread would keep them all.
    void turn.result.then(() => {
      if (this.current === turn) this.current = undefined;
    });
    this.interruptRequested = false;
    this.turnRunning = false;
    this.pendingStop = undefined;
    this.abandoned = false;
    this.localPrompt = false;
    this.promptStarted = false;
    this.followingOn = false;
    this.lastText = "";
    this.normalizer.startTurn();
    this.dispatch({ threadId: this.id, turnId: turn.turnId!, type: "turn.started" });
    return turn;
  }

  /** A turn Claude starts itself: there's no message of the app's to lose. */
  private ownTurn(id?: string): TurnHandle {
    const turn = this.newTurn(id);
    turn.prompt = "kept";
    this.promptStarted = true;
    return turn;
  }

  /**
   * Whether `m` is part of a turn Claude started only to answer that Stop ended its background work. Such a
   * turn is interrupted as it starts, and the app never hears of it. One of the app's own prompts sent
   * meanwhile stays queued through that, and runs next.
   */
  private hush(m: Record<string, any>): boolean {
    const ownPrompt = this.activeTurn && this.promptStarted;
    if (!this.hushed && m.type === "system" && m.subtype === "init" && this.receipts && !ownPrompt && Date.now() < this.quietUntil) {
      this.hushed = true;
      void this.query?.interrupt().catch(() => undefined);
    }
    if (!this.hushed || m.parent_tool_use_id || m.agent_id) return false;
    if (m.type === "result") {
      this.hushed = false;
      this.quietUntil = Date.now() + QUIET_MS;
      // Its tokens aren't the next turn's.
      this.usageSinceLastTurn(m);
      return true;
    }
    return m.type === "stream_event" || m.type === "assistant" || m.type === "user" || m.subtype === "init" || m.subtype === "status";
  }

  /** Background tasks a stop reaches beyond the turn. */
  private stoppedWith(scope: StopScope): string[] {
    if (scope === "turn") return [];
    return this.normalizer.backgroundWork().filter(({ kind }) => scope === "all" || kind === "subagent" || kind === "workflow").map(({ id }) => id);
  }

  /**
   * Ends a turn Claude Code won't end, by ending the process. The next call starts a new one on the same
   * session. `unread` steers are lost with the process, as is its background work.
   */
  private async forceEnd(turn: TurnHandle, outcome: { status: "interrupted" | "failed"; error?: TurnResult["error"] }): Promise<void> {
    if (turn.done || this.current !== turn) return;
    const work = this.normalizer.backgroundWork().map((task) => task.description || task.id);
    this.dispatch({
      threadId: this.id, turnId: turn.turnId!, type: "notice", kind: "warning",
      message: `Claude Code didn't stop in time, so its process was ended${work.length ? `, and its background work with it (${work.join(", ")})` : ""}. A command it was running can carry on by itself.`,
    });
    const { query, input, pumping } = this;
    this.query = undefined;
    if (query) {
      const leaving: Promise<void> = bounded(Promise.resolve(pumping), EXIT_LIMIT_MS).then(() => {
        if (this.leaving === leaving) this.leaving = undefined;
      });
      this.leaving = leaving;
      input?.end();
      query.close();
    }
    this.processGone();
    this.finish(turn, { ...outcome, unread: "dropped" });
  }

  /**
   * Claude keeps queued input across an interrupt and runs it next. This takes
   * back what the interrupted turn still has waiting: its steers, and its own
   * prompt if Claude had not started it. Whatever cannot be taken back runs as
   * a new turn, and a warning says so.
   */
  private async withdraw(turn: TurnHandle, query: Query, stillQueued: string[]): Promise<void> {
    const waiting = new Set(this.steers.waiting(turn.turnId!));
    const ours = stillQueued.filter((uuid) => uuid === turn.turnId || waiting.has(uuid));
    if (!ours.length) return this.endEarlier(turn);
    // The SDK has the method but does not type it yet.
    const cancel = (query as unknown as { cancelAsyncMessage?: (uuid: string) => Promise<boolean> }).cancelAsyncMessage;
    let kept = 0;
    let prompt: "withdrawn" | "kept" | undefined;
    for (const uuid of ours) {
      const cancelled = typeof cancel === "function" ? await cancel.call(query, uuid).catch(() => false) : false;
      if (uuid === turn.turnId) {
        prompt = cancelled ? "withdrawn" : "kept";
      } else if (cancelled) {
        this.steers.drop(uuid);
      } else {
        // Settled once, so a second interrupt does not warn about it again.
        this.steers.hold(uuid);
        kept++;
      }
    }
    // Sent before the turn can end, so it reaches the turn as well as the thread's listeners.
    if (kept) {
      this.dispatch({
        threadId: this.id, turnId: turn.turnId!, type: "notice", kind: "warning",
        message: `Claude kept ${kept === 1 ? "a steer" : `${kept} steers`} sent before the interrupt and will run ${kept === 1 ? "it" : "them"} as a new turn.`,
      });
    }
    // A withdrawn prompt never produces a result, so the turn ends here.
    if (prompt === "withdrawn") {
      turn.prompt = "dropped";
      this.finish(turn, { status: "interrupted", unread: "dropped" });
    }
    // A prompt Claude would not give back either starts soon, and the interrupt is
    // sent again when it does, or was held back and is dropped without a result.
    // The wait is bounded so a dropped prompt cannot leave the turn open.
    else if (prompt === "kept" && !this.turnRunning) this.waitForPrompt(turn, kept === 0);
    else this.endEarlier(turn);
  }

  /** Ends a turn on the result it already had, if nothing it sent is still to be read. */
  private endEarlier(turn: TurnHandle): void {
    const { earlier } = this;
    if (earlier?.turn === turn && !this.steers.waiting(turn.turnId!).length) this.endWith(turn, earlier.result);
  }

  /**
   * Ends `turn` as interrupted if Claude has not started it within the grace
   * period. With `stopLate`, a turn Claude starts afterwards, before the next
   * prompt, is taken to be the late prompt and stopped. Not when steers were
   * kept, since those are meant to run.
   */
  private waitForPrompt(turn: TurnHandle, stopLate: boolean): void {
    clearTimeout(this.giveUp);
    this.giveUp = setTimeout(() => {
      this.giveUp = undefined;
      if (turn.done || this.current !== turn || this.turnRunning) return;
      this.finish(turn, { status: "interrupted", unread: "dropped" });
      this.abandoned = stopLate;
    }, this.engine.options.interruptGraceMs ?? INTERRUPT_GRACE_MS);
    this.giveUp.unref?.();
  }

  /** Holds Claude's messages until `work` settles, for at most `SETTLE_LIMIT_MS`. */
  private hold(work: Promise<unknown>): void {
    const gate: Promise<void> = Promise.all([this.settling, bounded(work, SETTLE_LIMIT_MS)])
      .then(() => undefined)
      .finally(() => {
        if (this.settling === gate) this.settling = undefined;
      });
    this.settling = gate;
  }

  /** The live query, starting a new process on the same session if the last one ended. */
  private async ready(): Promise<Query> {
    if (this.closed) throw new AgentEngineError("This thread is closed.");
    if (!this.query || this.opening) await (this.opening ??= this.open().finally(() => (this.opening = undefined)));
    if (!this.query) throw new RuntimeConnectionError("The Claude Code process has ended.");
    return this.query;
  }

  /** Replaces the process with a new one on the same session, for settings Claude Code takes only at launch. */
  private async relaunch(): Promise<void> {
    const old = this.query;
    this.query = undefined;
    this.input?.end();
    old?.close();
    this.processGone();
    await (this.opening = this.open().finally(() => (this.opening = undefined)));
  }

  /** Reports the tasks and subagents that stopped with their process, and the steers that were never read. */
  private processGone(): void {
    for (const event of this.normalizer.processEnded(this.activeTurn ? this.current!.turnId! : "")) this.dispatch(event);
    this.steers.processEnded("dropped");
    this.hushed = false;
    this.quietUntil = 0;
  }

  private send(message: SDKUserMessage): void {
    if (!this.input) throw new RuntimeConnectionError("The Claude Code process has ended.");
    this.input.push(message);
    this.prompted = true;
    // Once a prompt follows the rewind point, a plain resume carries on from it.
    this.resumeAt = undefined;
  }

  /** Reads the process's messages until it ends. */
  private async pump(query: Query): Promise<void> {
    let failure: unknown;
    try {
      for await (const message of query) {
        if (this.settling) await this.settling;
        this.handle(message);
      }
    } catch (error) {
      failure = error;
    }
    if (this.query !== query) return;
    this.query = undefined;
    this.input?.end();
    this.cancelRequests();
    this.processGone();
    if (this.current && !this.current.done && !this.closed) {
      // The SDK throws when the process dies; that is a lost connection, not the turn's own failure.
      const lost = failure instanceof AgentEngineError
        ? failure
        : new RuntimeConnectionError(failure instanceof Error ? `Claude Code exited: ${failure.message}` : "Claude Code exited before the turn finished.", { cause: failure });
      this.failTurn(this.current, lost);
    }
  }

  private handle(message: SDKMessage): void {
    const m = message as Record<string, any>;
    if (m.type === "command_lifecycle") return this.receipt(String(m.command_uuid), m.state);
    if (this.hush(m)) return;
    if (m.type === "system" && m.subtype === "init") {
      if (Array.isArray(m.capabilities) && m.capabilities.includes("msg_lifecycle_v1")) this.receipts = true;
      if (!this.receipts) this.promptStarted = true;
      this.followOn();
      const allowed = new Set([this.expectedModel, this.model, ...(this.options.fallbackModels ?? [])]);
      if (this.expectedModel && this.options.strictModel !== false && !allowed.has(m.model) && this.current && !this.current.done) {
        this.failTurn(this.current, new RuntimeModelSubstitutionError(String(this.model), m.model, "Claude Code"));
        void this.query?.interrupt().catch(() => undefined);
      }
      const turn = this.current && !this.current.done ? this.current : undefined;
      for (const event of this.normalizer.normalize(message, turn?.turnId ?? "")) this.dispatch(event);
      return;
    }
    // The agent can start a turn on its own, such as when a background subagent reports back.
    const mainOutput = !m.parent_tool_use_id && !m.agent_id && (m.type === "assistant" || (m.type === "stream_event" && m.event?.type === "message_start"));
    if (mainOutput && (!this.current || this.current.done)) {
      const late = this.abandoned;
      this.ownTurn();
      // Most likely the prompt an interrupt gave up on, starting after all: stop it too.
      if (late) {
        this.interruptRequested = true;
        this.turnRunning = true;
        void this.query?.interrupt().catch(() => undefined);
      }
    }
    const turn = this.current && !this.current.done ? this.current : undefined;
    if (turn && !m.parent_tool_use_id && !m.agent_id && (m.type === "assistant" || m.type === "stream_event")) {
      this.turnRunning = true;
      if (!this.receipts) this.promptStarted = true;
      if (this.promptStarted) turn.prompt = "kept";
      this.followOn();
      const stop = this.pendingStop;
      this.pendingStop = undefined;
      if (stop) void stop().catch(() => undefined);
    }
    if (!this.receipts && (m.type === "assistant" || m.type === "result") && Array.isArray(m.user_message_uuids)) {
      for (const uuid of m.user_message_uuids) this.steers.read(String(uuid));
    }
    for (const event of this.normalizer.normalize(message, turn?.turnId ?? "")) {
      if (event.type === "text.done" && !event.agentId) this.lastText = event.text;
      this.dispatch(event);
      const fallback = event.type === "model.rerouted" && (this.options.fallbackModels ?? []).includes(event.to);
      if (event.type === "model.rerouted" && this.options.strictModel !== false && turn && !fallback) {
        this.failTurn(turn, new RuntimeModelSubstitutionError(event.from, event.to, "Claude"));
        void this.query?.interrupt().catch(() => undefined);
      }
    }
    if (m.type === "result" && turn) {
      if (this.isStrayResult(m)) return;
      this.followOn();
      if (!this.receipts) this.promptStarted = true;
      // A steer Claude could not fold into this reply runs straight after it, even when this result says nothing
      // is queued: the steer can have arrived as it was written. The turn covers both. So too when the reply was
      // to a steer kept from an earlier turn, and this turn's own prompt is still to come. After an interrupt the
      // turn ends here, and anything still queued runs as a new turn.
      const unread = this.receipts && (!this.promptStarted || this.steers.waiting(turn.turnId!).length > 0);
      if (!this.interruptRequested && (unread || (typeof m.queued_turn_count === "number" && m.queued_turn_count > 0))) {
        const timer = setTimeout(() => this.endWith(turn, m), FOLLOW_ON_LIMIT_MS);
        timer.unref?.();
        this.earlier = { turn, result: m, timer };
        this.followingOn = true;
        // Nothing is running now, so an interrupt has to be sent again once something is.
        this.turnRunning = false;
        return;
      }
      this.endWith(turn, m);
    } else if (m.type === "result") {
      // The turn this answers has already ended, such as one stopped for the wrong model. Its tokens aren't the next one's.
      this.usageSinceLastTurn(m);
    }
  }

  /** Claude is at work again, so the result it gave before isn't the turn's last. */
  private followOn(): void {
    clearTimeout(this.earlier?.timer);
    this.earlier = undefined;
  }

  /** What Claude says it did with a message this thread sent: a steer, or a turn's own prompt. */
  private receipt(uuid: string, state: unknown): void {
    this.receipts = true;
    const turn = this.current && !this.current.done ? this.current : undefined;
    const gone = state === "cancelled" || state === "discarded" || state === "refused";
    if (turn?.turnId === uuid) {
      if (state === "started") this.promptStarted = true;
      // Dropped before it began, so no result will come for it.
      if (gone && !this.promptStarted) {
        turn.prompt = "dropped";
        if (this.interruptRequested) this.finish(turn, { status: "interrupted", unread: "dropped" });
        else this.failTurn(turn, new AgentEngineError("Claude Code dropped the message before starting on it."));
      }
      return;
    }
    if (!this.steers.has(uuid)) return;
    if (state === "started" || state === "completed") {
      // One it kept from an earlier turn starts a turn of its own.
      this.steers.read(uuid, (turn ?? this.ownTurn(uuid)).turnId);
    } else if (gone) {
      this.steers.drop(uuid);
      if (turn) this.endEarlier(turn);
    }
  }

  /** Ends a turn with one of Claude's results. */
  private endWith(turn: TurnHandle, m: Record<string, any>): void {
    if (turn.done) return;
    const usage = this.usageSinceLastTurn(m);
    // A turn that finished just as it was stopped has its whole reply.
    const finished = m.subtype === "success" && !m.is_error && (!this.interruptRequested || (m.terminal_reason === "completed" && m.num_turns !== 0));
    if (finished) {
      const text = String(m.result ?? this.lastText);
      const output = m.structured_output !== undefined ? m.structured_output : turn.expectsOutput ? parseOutput(text) : undefined;
      this.finish(turn, { status: "completed", text, usage, ...(output !== undefined ? { output } : {}) });
    } else if (this.interruptRequested) {
      this.finish(turn, { status: "interrupted", usage, unread: this.receipts ? "dropped" : "unknown" });
    } else {
      const detail = m.subtype === "success" ? String(m.result ?? "") : (m.errors ?? []).filter(Boolean).join("; ") || m.subtype;
      // Running out of the thread's own turns or budget is a limit the app set, not a runtime failure.
      const error = m.subtype === "error_max_turns" || m.subtype === "error_max_budget_usd"
        ? turnFailure("limit", detail)
        : classifyClaudeError(detail, this.normalizer.assistantError, this.normalizer.lastLimit);
      this.finish(turn, { status: "failed", usage, error });
    }
  }

  /**
   * Whether a result belongs to no prompt of the current turn. A resumed
   * session whose previous process left background tasks behind first reports
   * them stopped, then writes an empty success result with `num_turns: 0` and
   * no `user_message_uuid`, before it reads the waiting prompt. Taking that as
   * the prompt's answer would end the turn empty and leave the real answer to
   * run as a turn nobody asked for. A slash command also ends with zero turns
   * and no output, so a turn whose prompt is one is never skipped; nor is a
   * result after an interrupt, or one that echoes the prompt it answers.
   */
  private isStrayResult(m: Record<string, any>): boolean {
    if (this.turnRunning || this.followingOn || this.interruptRequested || this.localPrompt) return false;
    if (m.subtype !== "success" || m.is_error || m.num_turns !== 0) return false;
    const echoed = typeof m.user_message_uuid === "string" || (Array.isArray(m.user_message_uuids) && m.user_message_uuids.length > 0);
    return !echoed;
  }

  /** Ends a turn. `unread` is what becomes of its steers Claude hasn't read: left running, Claude still runs them. */
  private finish(turn: TurnHandle, outcome: {
    status: TurnResult["status"]; text?: string; output?: unknown; usage?: TokenUsage; error?: TurnResult["error"]; unread?: SteerOutcome;
  }): void {
    if (turn.done) return;
    if (this.quietUntil === Infinity) this.quietUntil = Date.now() + QUIET_MS;
    if (turn === this.current) {
      this.pendingStop = undefined;
      clearTimeout(this.giveUp);
      this.giveUp = undefined;
      this.followOn();
      // Claude saves a prompt as it starts on it, so one it started is kept unless the process died with it.
      if (turn.prompt === "unknown" && this.promptStarted && this.query) turn.prompt = "kept";
    }
    if (this.seeding === turn) {
      this.seedPending = turn.prompt === "dropped";
      this.seeding = undefined;
    }
    this.steers.endOfTurn(turn.turnId!, outcome.unread ?? (this.receipts ? "held" : "unknown"));
    const base = { threadId: this.id, turnId: turn.turnId! };
    const ending = { threadState: "reusable" as const, prompt: turn.prompt };
    const usage = outcome.usage ? { usage: outcome.usage } : {};
    const output = outcome.output !== undefined ? { output: outcome.output } : {};
    const event: AgentEvent = outcome.status === "failed"
      ? { ...base, type: "turn.failed", error: outcome.error ?? turnFailure("other", "The Claude turn failed."), ...usage, ...ending }
      : { ...base, type: "turn.completed", status: outcome.status, text: outcome.text ?? (outcome.status === "interrupted" ? this.lastText : ""), ...output, ...usage, ...ending };
    this.dispatch(event);
    this.cancelRequests();
    this.last = { turnId: base.turnId, status: outcome.status, text: event.type === "turn.completed" ? event.text : "" };
    turn.finish({
      ...base,
      status: outcome.status,
      text: event.type === "turn.completed" ? event.text : "",
      ...output,
      ...usage,
      ...ending,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }

  private failTurn(turn: TurnHandle, error: unknown): void {
    this.finish(turn, { status: "failed", error: turnError(error) });
  }

  private dispatch(event: AgentEvent): void {
    // Claude sends SessionStart's hook messages even with hook events off, so the opt-out is kept here.
    if ((event.type === "hook.started" || event.type === "hook.completed") && this.options.claude?.extra?.includeHookEvents === false) return;
    const turn = this.current;
    if (turn && !turn.done && event.turnId === turn.turnId) turn.push(event);
    emitTo(this.listeners, event);
  }

  /** Requires the model and effort to be in the catalogue, so a typo fails before the turn. */
  private checkModel(effort: string | undefined): void {
    const { model } = this;
    if (!model || this.options.strictModel === false) return;
    if (!this.modelRow()) throw new RuntimeModelUnavailableError(`Claude does not offer ${model}.`);
    if (!this.offers(effort)) throw new RuntimeModelUnavailableError(`Claude does not offer ${model} with ${effort} effort.`);
    this.expectModel();
  }

  /** False when the catalogue, as last read, says the thread's model doesn't have this effort. */
  private offers(effort: string | undefined): boolean {
    if (!effort || !this.model || this.options.strictModel === false) return true;
    return this.modelRow()?.supportedEffortLevels?.includes(effort as never) !== false;
  }

  private modelRow() {
    return this.catalogue.find((entry) => entry.value === this.model || entry.resolvedModel === this.model);
  }

  /** The model Claude Code should say it's using: the current one's full name, when the catalogue has it. */
  private expectModel(): void {
    const row = this.modelRow();
    this.expectedModel = row && (row.resolvedModel ?? row.value);
  }

  /** SDK options for this thread: neutral settings first, Claude-specific overrides after. */
  private sdkOptions(abortController: AbortController): Options {
    const { options } = this;
    const claude = options.claude ?? {};
    const access = this.access;
    const settings: Record<string, unknown> = {};
    if (this.fastMode !== undefined) settings.fastMode = this.fastMode;
    const permissionMode = this.launchPermissionMode(access, this.mode);
    const disallowed = [...(access === "read-only" ? WRITE_TOOLS : []), ...(claude.disallowedTools ?? [])];
    const limits = options.limits ?? {};
    const schema = this.processSchema ? JSON.parse(this.processSchema) as Record<string, unknown> : undefined;
    const fresh = !this.prompted;
    return {
      cwd: options.cwd,
      env: this.engine.environment(options.env),
      abortController,
      includePartialMessages: true,
      includeHookEvents: true,
      forwardSubagentText: claude.forwardSubagentText ?? true,
      ...(options.progressSummaries ? { agentProgressSummaries: true } : {}),
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort as Options["effort"] } : {}),
      // So that Stop ends only what its `scope` says; without it, Claude stops background subagents too.
      perTaskStopAffordance: true,
      systemPrompt: systemPrompt(options),
      ...(permissionMode ? { permissionMode } : {}),
      // Bypass needs the launch flag even while plan mode is on, so leaving plan mode can return to it.
      ...(access === "full" || permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      ...(this.mcpServers ? { mcpServers: claudeMcpServers(this.mcpServers) } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
      // Named because the SDK's default will change to one that Claude Code before 2.1.327 can't start with.
      settingsDelivery: "argv",
      ...(claude.settingSources ? { settingSources: claude.settingSources } : {}),
      ...(claude.tools ? { tools: claude.tools } : {}),
      ...(claude.allowedTools ? { allowedTools: claude.allowedTools } : {}),
      ...(disallowed.length ? { disallowedTools: disallowed } : {}),
      ...(claude.strictMcpConfig !== undefined ? { strictMcpConfig: claude.strictMcpConfig } : {}),
      ...(claude.skills !== undefined ? { skills: claude.skills } : {}),
      ...(claude.plugins ? { plugins: claude.plugins } : {}),
      ...((claude.executable ?? this.engine.options.executable) ? { pathToClaudeCodeExecutable: claude.executable ?? this.engine.options.executable } : {}),
      // `extra` can also start a different Claude Code, and it's merged after this.
      mcpServersDelivery: this.engine.mcpServersDelivery(Boolean(
        claude.executable ?? this.engine.options.executable ?? claude.extra?.pathToClaudeCodeExecutable ?? claude.extra?.spawnClaudeCodeProcess,
      )),
      ...(schema ? { outputFormat: { type: "json_schema", schema } } : {}),
      ...(limits.maxTurns !== undefined ? { maxTurns: limits.maxTurns } : {}),
      ...(limits.maxBudgetUsd !== undefined ? { maxBudgetUsd: limits.maxBudgetUsd } : {}),
      ...(limits.tokenBudget !== undefined ? { taskBudget: { total: limits.tokenBudget } } : {}),
      ...(options.agents ? { agents: claudeAgents(options.agents) } : {}),
      ...(options.additionalDirectories?.length ? { additionalDirectories: options.additionalDirectories } : {}),
      ...(options.fileCheckpoints ? { enableFileCheckpointing: true } : {}),
      ...(options.fallbackModels?.length ? { fallbackModel: options.fallbackModels.join(",") } : {}),
      ...(options.promptSuggestions ? { promptSuggestions: true } : {}),
      ...(fresh && options.title ? { title: options.title } : {}),
      canUseTool: this.canUseTool,
      onElicitation: this.onElicitation,
      // A session exists once a prompt reached Claude; before that, a new process opens it fresh under the same ID.
      ...(this.prompted ? { resume: this.id } : { sessionId: this.id }),
      ...(this.resumeAt ? { resumeSessionAt: this.resumeAt.at, ...(this.resumeAt.dropsTurn ? { resumeDropsTurn: this.resumeAt.dropsTurn } : {}) } : {}),
      ...(claude.extra ?? {}),
      hooks: this.withWakeupHook((claude.extra?.hooks ?? claude.hooks) as Record<string, unknown[]> | undefined),
    } as Options;
  }

  /** The app's hooks and one of our own: Claude lists what it has scheduled only to a `Stop` hook. */
  private withWakeupHook(hooks: Record<string, unknown[]> = {}): Options["hooks"] {
    const listen = async (input: { session_crons?: unknown }) => {
      this.normalizer.wakeups.list(input.session_crons);
      return {};
    };
    return { ...hooks, Stop: [...(hooks.Stop ?? []), { hooks: [listen] }] } as Options["hooks"];
  }

  /** Permission prompts and AskUserQuestion, surfaced as `request` events. */
  private readonly canUseTool: CanUseTool = (toolName, input, context) =>
    new Promise<PermissionResult>((resolve) => {
      let settled = false;
      const settle = (result: PermissionResult) => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(cancel);
        resolve(result);
      };
      const cancel = () => settle({ behavior: "deny", message: "The request was cancelled." });
      this.pendingRequests.add(cancel);
      context.signal.addEventListener("abort", cancel, { once: true });
      const id = (context as { toolUseID?: string }).toolUseID ?? randomUUID();
      let request: AgentRequest;
      if (toolName === "AskUserQuestion") {
        const questions: Array<Record<string, any>> = Array.isArray(input.questions) ? input.questions : [];
        request = {
          kind: "question",
          id,
          questions: questions.map((question) => ({
            id: String(question.question),
            header: String(question.header ?? ""),
            question: String(question.question ?? ""),
            options: (question.options ?? []).map((option: Record<string, unknown>) => ({ label: String(option.label), description: String(option.description ?? "") })),
            multiSelect: question.multiSelect === true,
            allowOther: true,
            secret: false,
          })),
          raw: input,
          respond: async (answers) => {
            if (!Object.keys(answers).length) return settle({ behavior: "deny", message: "The user chose not to answer." });
            const joined = Object.fromEntries(Object.entries(answers).map(([question, labels]) => [question, labels.join(", ")]));
            settle({ behavior: "allow", updatedInput: { ...input, answers: joined } });
          },
        };
      } else {
        const planning = toolName === "ExitPlanMode";
        const action = planning ? "plan" : toolName === "Bash" ? "command" : ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(toolName) ? "file-change" : "tool";
        request = {
          kind: "approval",
          id,
          action,
          title: planning ? "Approve the plan" : (context.title ?? `Use ${toolName}`),
          tool: toolName,
          input,
          ...(planning && typeof input.plan === "string" ? { plan: input.plan } : {}),
          ...(typeof input.command === "string" ? { command: input.command } : {}),
          ...(context.decisionReason ? { reason: context.decisionReason } : {}),
          raw: { toolName, input, suggestions: context.suggestions },
          respond: async ({ decision, message }) => {
            if (decision === "allow" || decision === "allow-session") {
              // An approved plan ends plan mode; the thread goes back to its access level's mode.
              if (planning) this.mode = "default";
              settle({ behavior: "allow", updatedInput: input, ...(decision === "allow-session" && context.suggestions ? { updatedPermissions: context.suggestions } : {}) });
              if (planning) void this.query?.setPermissionMode(permissionModeFor(this.access, "default") ?? "default").catch(() => undefined);
            } else {
              settle({ behavior: "deny", message: message ?? (planning ? "Keep planning; the user has not approved the plan yet." : "The user declined this."), ...(decision === "cancel" ? { interrupt: true } : {}) });
            }
          },
        };
      }
      this.dispatch({ threadId: this.id, turnId: this.current && !this.current.done ? this.current.turnId! : "", type: "request", request });
    });

  /** MCP elicitations, surfaced as `request` events. */
  private readonly onElicitation: OnElicitation = (elicitation, context) =>
    new Promise((resolve) => {
      let settled = false;
      const settle = (result: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }) => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(cancel);
        resolve(result as never);
      };
      const cancel = () => settle({ action: "cancel" });
      this.pendingRequests.add(cancel);
      context.signal.addEventListener("abort", cancel, { once: true });
      const request: AgentRequest = {
        kind: "elicitation",
        id: context.requestId,
        server: elicitation.serverName,
        message: elicitation.message,
        mode: elicitation.mode === "url" ? "url" : "form",
        ...(elicitation.url ? { url: elicitation.url } : {}),
        ...(elicitation.requestedSchema ? { schema: elicitation.requestedSchema } : {}),
        raw: elicitation,
        respond: async ({ action, content }) => settle({ action, ...(content ? { content } : {}) }),
      };
      this.dispatch({ threadId: this.id, turnId: this.current && !this.current.done ? this.current.turnId! : "", type: "request", request });
    });

  private cancelRequests(): void {
    for (const cancel of [...this.pendingRequests]) cancel();
  }
}

/** Custom subagents in the SDK's shape: neutral fields, then Claude's own, then `extra`. */
function claudeAgents(agents: NonNullable<ThreadOptions["agents"]>): Record<string, SdkAgentDefinition> {
  return Object.fromEntries(Object.entries(agents).map(([name, agent]) => {
    const own = agent.claude ?? {};
    const mcpServers = own.mcpServers?.map((entry) => {
      if (typeof entry === "string") return entry;
      for (const [server, spec] of Object.entries(entry)) {
        if (spec.type === "sdk") throw new AgentEngineError(`Subagent ${name} cannot have the in-process MCP server ${server}; give it to the thread and name it here.`);
      }
      return claudeMcpServers(entry);
    });
    const definition = {
      description: agent.description,
      prompt: agent.prompt,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.effort ? { effort: agent.effort } : {}),
      ...(agent.tools ? { tools: agent.tools } : {}),
      ...(agent.disallowedTools ? { disallowedTools: agent.disallowedTools } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(own.skills ? { skills: own.skills } : {}),
      ...(own.maxTurns !== undefined ? { maxTurns: own.maxTurns } : {}),
      ...(own.background !== undefined ? { background: own.background } : {}),
      ...(own.omitClaudeMd !== undefined ? { omitClaudeMd: own.omitClaudeMd } : {}),
      ...(own.memory ? { memory: own.memory } : {}),
      ...(own.permissionMode ? { permissionMode: own.permissionMode } : {}),
      ...(own.autoCompactWindow !== undefined ? { autoCompactWindow: own.autoCompactWindow } : {}),
      ...(own.initialPrompt ? { initialPrompt: own.initialPrompt } : {}),
      ...(own.observer ? { observer: own.observer } : {}),
      ...(own.observerMessage ? { observerMessage: own.observerMessage } : {}),
      ...(own.extra ?? {}),
    };
    return [name, definition as SdkAgentDefinition];
  }));
}

/** Thread MCP servers in the SDK's shape. */
function claudeMcpServers(servers: NonNullable<ThreadOptions["mcpServers"]>): Record<string, McpServerConfig> {
  const config: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) throw new AgentEngineError(`MCP server name ${JSON.stringify(name)} cannot be used safely.`);
    const alwaysLoad = server.type !== "sdk" && server.alwaysLoad !== undefined ? { alwaysLoad: server.alwaysLoad } : {};
    if (server.type === "http") {
      config[name] = { type: "http", url: server.url, ...(server.headers ? { headers: server.headers } : {}), ...alwaysLoad };
    } else if (server.type === "sdk") {
      config[name] = server as McpServerConfig;
    } else {
      if (server.cwd) throw new AgentEngineError(`Claude cannot set a working directory for MCP server ${name}; wrap the command instead.`);
      config[name] = { type: "stdio", command: server.command, args: server.args ?? [], ...(server.env ? { env: server.env } : {}), ...alwaysLoad };
    }
  }
  return config;
}
