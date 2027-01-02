/**
 * @file Turns Codex app-server notifications and server requests into the
 * neutral `AgentEvent` stream. One normaliser per thread; it also follows the
 * thread's collab subagents, which Codex runs as threads of their own, and tags
 * their events with `agentId` (the subagent's thread ID).
 *
 * Pure apart from its own bookkeeping, so it is unit-tested with recorded
 * notification shapes and no process.
 */

import type {
  AgentEvent,
  AgentRequest,
  ApprovalDecision,
  ApprovalRule,
  FileChange,
  Goal,
  MessagePhase,
  PlanStep,
  RateLimit,
  RuntimeStatus,
  TokenUsage,
  ToolCall,
  ToolMedia,
  TurnError,
} from "../types.ts";
import { wholeFileDiff } from "../diff.ts";
import { AgentEngineError, turnFailure } from "../errors.ts";
import { addUsage, subtractUsage } from "../usage.ts";

type Json = Record<string, any>;

/** Narrows an unknown value to a plain object. */
function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

/** Codex's token breakdown in the neutral shape: the thread's running `total`, or the `last` model call alone. */
export function codexUsage(tokenUsage: Json | undefined, part: "total" | "last" = "total"): TokenUsage | undefined {
  const counts = record(tokenUsage?.[part]);
  if (!counts) return undefined;
  return {
    inputTokens: Number(counts.inputTokens ?? 0),
    cachedInputTokens: Number(counts.cachedInputTokens ?? 0),
    outputTokens: Number(counts.outputTokens ?? 0),
    reasoningOutputTokens: Number(counts.reasoningOutputTokens ?? 0),
    totalTokens: Number(counts.totalTokens ?? 0),
    ...(typeof tokenUsage?.modelContextWindow === "number" ? { contextWindow: tokenUsage.modelContextWindow } : {}),
  };
}

/**
 * What each turn used. Codex reports running totals, for the main thread and for
 * each subagent's own, so each report counts for what it adds to the one before.
 * It repeats the latest, adding nothing, as a thread is resumed, as a compaction
 * starts, and as a turn is stopped or runs into the usage limit.
 *
 * After a fork or a rewind nothing says where the thread's total stands. The first
 * report of a turn then counts its last model call, unless it is such a repeat:
 * one inside a compaction, or the only one of a turn that ended in one of those ways.
 */
class TurnTokens {
  /** Each thread's last reported total. */
  private readonly totals = new Map<string, TokenUsage>();
  /** Threads with a turn running. */
  private readonly running = new Set<string>();
  /** Threads compacting, until their first report. */
  private readonly compacting = new Set<string>();
  /** By thread, a first report that was counted and could still prove to be a repeat. */
  private readonly unsure = new Map<string, TokenUsage>();
  private spent?: TokenUsage;

  /** A thread with nothing in it yet. */
  threadStarted(threadId: string): void {
    this.totals.set(threadId, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 });
  }

  turnStarted(threadId: string): void {
    this.running.add(threadId);
  }

  /** `repeats` when the turn ended in a way that has Codex repeat its last report. */
  turnEnded(threadId: string, repeats: boolean): void {
    const unsure = this.unsure.get(threadId);
    if (repeats && unsure && this.spent) {
      const rest = subtractUsage(this.spent, unsure);
      this.spent = rest.totalTokens ? rest : undefined;
    }
    this.unsure.delete(threadId);
    this.running.delete(threadId);
    this.compacting.delete(threadId);
  }

  compactionStarted(threadId: string): void {
    this.compacting.add(threadId);
  }

  /** Records a report. Returns the turn's tokens so far when it surely added some. */
  report(threadId: string, tokenUsage: Json | undefined): TokenUsage | undefined {
    const total = codexUsage(tokenUsage);
    if (!total) return undefined;
    const before = this.totals.get(threadId);
    this.totals.set(threadId, total);
    const repeat = this.compacting.delete(threadId);
    // Outside a turn it only says where the thread stands.
    if (!this.running.has(threadId)) return undefined;
    const known = before !== undefined && before.totalTokens <= total.totalTokens;
    const added = known ? subtractUsage(total, before) : repeat ? undefined : codexUsage(tokenUsage, "last");
    // A second report settles the first: a repeat comes alone.
    this.unsure.delete(threadId);
    if (!added?.totalTokens) return undefined;
    this.spent = addUsage(this.spent, added);
    if (known) return this.spent;
    this.unsure.set(threadId, added);
    return undefined;
  }

  /** The tokens counted since this was last called, if any. */
  take(): TokenUsage | undefined {
    const spent = this.spent;
    this.spent = undefined;
    return spent;
  }

  /** The thread's total is about to change without a report. */
  forget(threadId: string): void {
    this.totals.delete(threadId);
  }

  /** The app-server is gone: no turn runs, and the next one may have saved other totals. */
  reset(): void {
    this.totals.clear();
    this.running.clear();
    this.compacting.clear();
    this.unsure.clear();
  }
}

/** Rate limit windows from one Codex snapshot. A window is rejected once it is used up. */
export function codexRateLimits(snapshot: Json | undefined): RateLimit[] {
  if (!snapshot) return [];
  const reached = snapshot.rateLimitReachedType != null;
  const limits: RateLimit[] = [];
  for (const name of ["primary", "secondary"] as const) {
    const window = record(snapshot[name]);
    if (!window) continue;
    const usedPercent = typeof window.usedPercent === "number" ? window.usedPercent : undefined;
    limits.push({
      status: (usedPercent ?? 0) >= 100 || (reached && name === "primary" && usedPercent === undefined) ? "rejected" : "ok",
      window: typeof window.windowDurationMins === "number" ? `${name} (${window.windowDurationMins} min)` : name,
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(typeof window.resetsAt === "number" ? { resetsAt: new Date(window.resetsAt * 1000) } : {}),
    });
  }
  return limits;
}

/** Name of a Codex error kind, whether sent as a string or a one-key object. */
function errorKind(info: unknown): string | undefined {
  if (typeof info === "string") return info;
  const object = record(info);
  return object ? Object.keys(object)[0] : undefined;
}

/**
 * The Responses API ends a persistent-reasoning response that runs out of time
 * as incomplete, reason `reasoning_deadline_exceeded`. Codex has no error kind
 * for it yet and reports it in the message ("Incomplete response returned,
 * reason: …"), so the message is checked as well as the kind.
 */
const DEADLINE_EXCEEDED = /reasoning[_ ]deadline[_ ]exceeded/iu;

/**
 * Classifies a Codex turn error. A usage limit takes its reset time from the
 * latest rate limit snapshot, since the error itself does not carry one.
 * Kinds newer than the pinned protocol are matched as plain strings.
 */
export function classifyCodexError(error: Json | undefined | null, limits: readonly RateLimit[] = []): TurnError {
  const message = typeof error?.message === "string" && error.message ? error.message : "The Codex turn failed.";
  const kind = errorKind(error?.codexErrorInfo);
  const resetsAt = limits.filter((limit) => limit.status === "rejected" && limit.resetsAt).map((limit) => limit.resetsAt!)
    .sort((a, b) => b.getTime() - a.getTime())[0];
  if ((kind && /deadline/iu.test(kind)) || DEADLINE_EXCEEDED.test(message)) return turnFailure("deadline", message);
  switch (kind) {
    case "usageLimitExceeded":
    case "sessionBudgetExceeded":
      return turnFailure("usage-limit", message, resetsAt);
    case "apiKeySpendLimitExceeded": // Codex 0.177+: a spend cap on the key, project or organisation
    case "projectSpendLimitExceeded":
    case "organizationSpendLimitExceeded":
      // A spend cap isn't a subscription window, so a window's reset time would be wrong here.
      return turnFailure("usage-limit", message);
    case "cyberPolicy":
    case "bioPolicy": // Codex 0.177+
    case "misalignmentPolicyViolation":
    case "inferenceHookDenied": // Codex 0.177+: an administrator's inference hook refused the request
      return turnFailure("policy", message);
    case "rateLimitExceeded":
      return turnFailure("rate-limit", message, resetsAt);
    case "serverOverloaded":
    case "policyCapacityUnavailable": // Codex 0.167+
    case "flexUnavailable": // the flex service tier has no capacity just now
      return turnFailure("rate-limit", message);
    case "modelNotFound": // Codex 0.167+
      return turnFailure("model", message);
    case "contextWindowExceeded":
      return turnFailure("context-window", message);
    case "unauthorized":
      return turnFailure("auth", message);
    case "httpConnectionFailed":
    case "responseStreamConnectionFailed":
    case "responseStreamDisconnected":
    case "responseTooManyFailedAttempts":
      return turnFailure("connection", message);
    case "internalServerError":
      // The model's servers failed, not the request.
      return { ...turnFailure("other", message), retryable: true };
    default:
      return turnFailure("other", message);
  }
}

/** A subagent's task name in words: `/root/check_the_docs` is "Check the docs". */
function subagentName(path: unknown): string | undefined {
  const words = typeof path === "string" ? (path.split("/").at(-1) ?? "").replace(/_+/g, " ").trim() : "";
  return words ? words[0]!.toUpperCase() + words.slice(1) : undefined;
}

/** The text of an MCP tool result, joined. */
function mcpOutput(item: Json): string | undefined {
  if (item.error) return typeof item.error.message === "string" ? item.error.message : JSON.stringify(item.error);
  const content = item.result?.content;
  if (!Array.isArray(content)) return undefined;
  return content.map((block: Json) => (typeof block?.text === "string" ? block.text : "")).filter(Boolean).join("\n") || undefined;
}

/** The tool a Codex thread item represents, if it is one. */
export function codexTool(item: Json): ToolCall | undefined {
  switch (item.type) {
    case "commandExecution":
      return { kind: "command", name: "shell", input: { command: item.command, cwd: item.cwd } };
    case "mcpToolCall":
      return { kind: "mcp", name: `mcp__${item.server}__${item.tool}`, server: item.server, input: item.arguments };
    case "dynamicToolCall":
      return { kind: "host", name: item.namespace ? `${item.namespace}.${item.tool}` : item.tool, input: item.arguments };
    case "webSearch":
      return { kind: "web-search", name: "web_search", input: { query: item.query, action: item.action } };
    case "collabAgentToolCall":
      return { kind: "builtin", name: item.tool, input: { prompt: item.prompt, receiverThreadIds: item.receiverThreadIds, model: item.model } };
    case "imageView":
      return { kind: "builtin", name: "view_image", input: { path: item.path } };
    case "imageGeneration":
      return { kind: "builtin", name: "image_generation", input: {} };
    case "sleep": // `clock.sleep`, which a persistent turn uses to wait between checks
      return { kind: "builtin", name: "sleep", input: { durationMs: item.durationMs } };
    default:
      return undefined;
  }
}

/** A Unix millisecond time Codex sent, if it is one. */
function time(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Leaves out the times that are unknown. */
function times(startedAtMs: number | undefined, completedAtMs?: number): { startedAtMs?: number; completedAtMs?: number } {
  return { ...(startedAtMs !== undefined ? { startedAtMs } : {}), ...(completedAtMs !== undefined ? { completedAtMs } : {}) };
}

/** Output and failure of a completed tool item. */
function toolOutcome(item: Json): { output?: string; media?: ToolMedia[]; isError: boolean } {
  switch (item.type) {
    case "commandExecution":
      return {
        ...(typeof item.aggregatedOutput === "string" ? { output: item.aggregatedOutput } : {}),
        isError: item.status === "failed" || item.status === "declined" || (typeof item.exitCode === "number" && item.exitCode !== 0),
      };
    case "mcpToolCall": {
      const output = mcpOutput(item);
      return { ...(output ? { output } : {}), isError: Boolean(item.error) || item.status === "failed" };
    }
    case "dynamicToolCall": {
      const parts: Json[] = Array.isArray(item.contentItems) ? item.contentItems : [];
      const text = parts.map((part) => part?.text ?? "").filter(Boolean).join("\n");
      const media = parts.flatMap((part): ToolMedia[] =>
        part?.type === "inputImage" && typeof part.imageUrl === "string" ? [{ type: "image", url: part.imageUrl }]
        : part?.type === "inputAudio" && typeof part.audioUrl === "string" ? [{ type: "audio", url: part.audioUrl }]
        : []);
      return { ...(text ? { output: text } : {}), ...(media.length ? { media } : {}), isError: item.success === false || item.status === "failed" };
    }
    default:
      return { isError: item.status === "failed" };
  }
}

/**
 * File changes from a `fileChange` item. Codex sends an update as unified hunks
 * but a new or deleted file as its whole text; both become hunks here.
 */
export function fileChanges(item: Json): FileChange[] {
  const changes: FileChange[] = [];
  for (const change of Array.isArray(item.changes) ? item.changes : []) {
    // PatchChangeKind is { type: "add" | "delete" } or { type: "update", move_path }.
    const kindRecord = record(change?.kind);
    const kind = typeof change?.kind === "string" ? change.kind : (kindRecord?.type ?? "update");
    const text = typeof change?.diff === "string" ? change.diff : "";
    const diff = kind === "add" ? wholeFileDiff("+", text) : kind === "delete" ? wholeFileDiff("-", text) : text;
    const movedTo = kindRecord?.move_path;
    changes.push({
      path: String(change.path),
      kind: kind === "add" ? "add" : kind === "delete" ? "delete" : "update",
      ...(typeof movedTo === "string" && movedTo ? { movedTo } : {}),
      ...(diff ? { diff } : {}),
    });
  }
  return changes;
}

/** Codex's message phase in the neutral shape; partial and final answers are both the answer. */
function messagePhase(phase: unknown): MessagePhase | undefined {
  if (phase === "commentary") return "commentary";
  if (phase === "final_answer" || phase === "partial_answer") return "answer";
  return undefined;
}

/** Codex plan steps in the neutral shape. */
function planSteps(plan: unknown): PlanStep[] {
  return (Array.isArray(plan) ? plan : []).map((entry: Json) => ({
    step: String(entry?.step ?? ""),
    status: entry?.status === "completed" ? "completed" : entry?.status === "inProgress" ? "in-progress" : "pending",
  }));
}

/** A Codex thread status as a runtime status; undefined for states with no neutral meaning (not loaded, system error). */
function threadStatus(status: Json | undefined): RuntimeStatus | undefined {
  if (status?.type === "idle") return { state: "idle" };
  if (status?.type !== "active") return undefined;
  const waitingOn: Array<"approval" | "input"> = [];
  for (const flag of Array.isArray(status.activeFlags) ? status.activeFlags : []) {
    if (flag === "waitingOnApproval") waitingOn.push("approval");
    else if (flag === "waitingOnUserInput") waitingOn.push("input");
  }
  return waitingOn.length ? { state: "waiting", waitingOn } : { state: "working" };
}

/** A Codex goal in the neutral shape. */
export function codexGoal(goal: Json | undefined): Goal | undefined {
  if (!goal || typeof goal.objective !== "string") return undefined;
  const status: Goal["status"] =
    goal.status === "usageLimited" ? "usage-limited"
    : goal.status === "budgetLimited" ? "budget-limited"
    : goal.status === "paused" || goal.status === "blocked" || goal.status === "complete" ? goal.status
    : "active";
  return {
    objective: goal.objective,
    status,
    ...(typeof goal.tokenBudget === "number" ? { tokenBudget: goal.tokenBudget } : {}),
    ...(typeof goal.tokensUsed === "number" ? { tokensUsed: goal.tokensUsed } : {}),
    ...(typeof goal.timeUsedSeconds === "number" ? { timeUsedSeconds: goal.timeUsedSeconds } : {}),
  };
}

/** A finished hook run's status in the neutral shape. */
function hookStatus(status: unknown): "completed" | "failed" | "blocked" | "stopped" {
  return status === "failed" || status === "blocked" || status === "stopped" ? status : "completed";
}

/** The text a hook run printed, joined. */
function hookOutput(run: Json): string | undefined {
  const text = (Array.isArray(run.entries) ? run.entries : []).map((entry: Json) => (typeof entry?.text === "string" ? entry.text : "")).filter(Boolean).join("\n");
  return text || (typeof run.statusMessage === "string" && run.statusMessage ? run.statusMessage : undefined);
}

/** A realtime audio chunk in the neutral shape. */
function audioChunk(audio: Json | undefined): { data: string; sampleRate: number; channels: number } {
  return { data: String(audio?.data ?? ""), sampleRate: Number(audio?.sampleRate ?? 24_000), channels: Number(audio?.numChannels ?? 1) };
}

/** Most items of each kind remembered from `item/started` (agent message phases, proposed file changes). */
const MAX_REMEMBERED_ITEMS = 256;

/** Adds to a bounded map, forgetting the oldest entry once it is full. */
function remember<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.size >= MAX_REMEMBERED_ITEMS && !map.has(key)) map.delete(map.keys().next().value!);
  map.set(key, value);
}

const ENDED_AGENT = new Set(["completed", "errored", "shutdown", "interrupted", "notFound"]);

/** Notifications for one thread and its subagents, as neutral events. */
export class CodexNormalizer {
  /** Latest rate limit windows across every bucket, kept to date a usage-limit failure. */
  limits: RateLimit[] = [];
  /** The latest windows of each bucket, by its `limitId`. An update names one bucket and may carry only some of its windows. */
  private readonly limitsByBucket = new Map<string, RateLimit[]>();
  /** The turn currently running on the main thread. */
  currentTurnId = "";
  private readonly subagents = new Set<string>();
  private readonly endedSubagents = new Set<string>();
  /** What each subagent was started for, when Codex said. */
  private readonly subagentNames = new Map<string, string>();
  /** Subagent → the turn it's running. */
  private readonly subagentTurns = new Map<string, string>();
  /** The main thread's shell commands → the turn that started each. */
  private readonly commandTurns = new Map<string, string>();
  private readonly turnText = new Map<string, string>();
  private readonly turnErrors = new Map<string, Json>();
  private readonly phases = new Map<string, MessagePhase>();
  private readonly proposed = new Map<string, FileChange[]>();
  /** When each running tool started, for its `tool.completed` when the completed item leaves the time out. */
  private readonly toolStarts = new Map<string, number>();
  private readonly tokens = new TurnTokens();
  /** Tokens in the context after the last model call, and the window's size. */
  context?: { usedTokens: number; maxTokens?: number };

  /** `fresh` for a thread that was just started, rather than resumed or forked. */
  constructor(readonly threadId: string, options: { fresh?: boolean } = {}) {
    if (options.fresh) this.tokens.threadStarted(threadId);
  }

  /** Subagent thread IDs seen so far, so the engine can route and delete them. */
  get subagentIds(): string[] {
    return [...this.subagents];
  }

  /** Subagents with a turn running, as far as this thread saw, and the turn. */
  get runningSubagents(): ReadonlyMap<string, string> {
    return this.subagentTurns;
  }

  /** What a subagent was started for. */
  subagentName(id: string): string | undefined {
    return this.subagentNames.get(id);
  }

  /** The main thread's turn that started a shell command, by its item ID. */
  commandTurn(itemId: string): string | undefined {
    return this.commandTurns.get(itemId);
  }

  /** Ends a turn Codex is still holding, here only: returns what it had used. */
  abandonTurn(): TokenUsage | undefined {
    this.currentTurnId = "";
    return this.tokens.take();
  }

  /** The changes a `fileChange` item announced when it started, for the approval that follows. */
  proposedChanges(itemId: unknown): FileChange[] | undefined {
    return typeof itemId === "string" ? this.proposed.get(itemId) : undefined;
  }

  /** Whether a notification for `threadId` belongs to this thread. */
  owns(threadId: unknown): boolean {
    return threadId === this.threadId || (typeof threadId === "string" && this.subagents.has(threadId));
  }

  /** The thread dropped turns, so its next token total won't follow on from the last one. */
  rewound(): void {
    this.tokens.forget(this.threadId);
  }

  /**
   * The app-server is gone, and the running turn and every subagent with it.
   * Returns the subagents' ends and what the turn had used.
   */
  connectionLost(): { events: AgentEvent[]; usage?: TokenUsage } {
    const base = { threadId: this.threadId, turnId: this.currentTurnId };
    const events = [...this.subagents].flatMap((id) => this.subagentEnded(base, id, "stopped", "The Codex app-server ended."));
    this.currentTurnId = "";
    this.subagentTurns.clear();
    this.commandTurns.clear();
    this.tokens.reset();
    const usage = this.tokens.take();
    return { events, ...(usage ? { usage } : {}) };
  }

  /** Maps one notification to zero or more events. */
  normalize(method: string, params: unknown): AgentEvent[] {
    const p = record(params) ?? {};
    // Account-wide notifications carry no thread.
    if (method === "account/rateLimits/updated") {
      const snapshot = record(p.rateLimits);
      const updated = codexRateLimits(snapshot);
      // Merged, not replaced: an update for another bucket (a model's own limit), or one carrying only
      // one window, must not forget the window that has filled and dates the failure that follows.
      const bucket = typeof snapshot?.limitId === "string" ? snapshot.limitId : "codex";
      const slot = (limit: RateLimit) => limit.window?.split(" ")[0];
      const kept = (this.limitsByBucket.get(bucket) ?? []).filter((limit) => !updated.some((next) => slot(next) === slot(limit)));
      this.limitsByBucket.set(bucket, [...kept, ...updated]);
      this.limits = [...this.limitsByBucket.values()].flat();
      return updated.map((limit) => this.event({ type: "rate-limit", limit }));
    }
    // An MCP server the app-server started for every thread.
    if (method === "mcpServer/startupStatus/updated" && (p.threadId === null || p.threadId === undefined)) return [this.mcpStatus(p)];
    if (!this.owns(p.threadId)) return [];
    const agentId = p.threadId === this.threadId ? undefined : (p.threadId as string);
    const base = (turnId?: unknown) => ({
      threadId: this.threadId,
      turnId: agentId ? this.currentTurnId : typeof turnId === "string" ? turnId : this.currentTurnId,
      ...(agentId ? { agentId } : {}),
    });

    switch (method) {
      case "turn/started": {
        this.tokens.turnStarted(String(p.threadId));
        // A message can be queued without waking an idle child. Its own turn is the start signal.
        if (agentId) {
          this.subagentTurns.set(agentId, String(record(p.turn)?.id ?? ""));
          return this.subagentStarted(base(), agentId, {});
        }
        const turnId = String(record(p.turn)?.id ?? "");
        this.currentTurnId = turnId;
        return [{ ...base(turnId), type: "turn.started" }];
      }
      case "item/agentMessage/delta": {
        const phase = this.phases.get(String(p.itemId));
        return [{ ...base(p.turnId), type: "text.delta", itemId: String(p.itemId), delta: String(p.delta ?? ""), ...(phase ? { phase } : {}) }];
      }
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        return [{ ...base(p.turnId), type: "reasoning.delta", itemId: String(p.itemId), delta: String(p.delta ?? "") }];
      case "item/commandExecution/outputDelta":
        return [{ ...base(p.turnId), type: "tool.output.delta", itemId: String(p.itemId), delta: String(p.delta ?? "") }];
      case "item/mcpToolCall/progress":
        return [{ ...base(p.turnId), type: "tool.progress", itemId: String(p.itemId), ...(typeof p.message === "string" ? { message: p.message } : {}) }];
      case "item/plan/delta":
        return [{ ...base(p.turnId), type: "plan.proposal.delta", itemId: String(p.itemId), delta: String(p.delta ?? "") }];
      case "item/fileChange/patchUpdated":
        // The patch grew while streaming; keep the approval's proposed changes current.
        remember(this.proposed, String(p.itemId), fileChanges(p));
        return [];
      case "turn/plan/updated":
        return [{
          ...base(p.turnId),
          type: "plan.updated",
          steps: planSteps(p.plan),
          ...(typeof p.explanation === "string" && p.explanation ? { explanation: p.explanation } : {}),
        }];
      case "turn/diff/updated":
        return [{ ...base(p.turnId), type: "diff.updated", diff: String(p.diff ?? "") }];
      case "thread/status/changed": {
        const status = threadStatus(record(p.status));
        return status ? [{ ...base(), type: "status", status }] : [];
      }
      // Codex 0.177 times the item on the notification, and on the item only when it recorded one.
      case "item/started":
        if (record(p.item)?.type === "contextCompaction") this.tokens.compactionStarted(String(p.threadId));
        return this.itemStarted(record(p.item) ?? {}, base(p.turnId), time(record(p.item)?.startedAtMs) ?? time(p.startedAtMs));
      case "item/completed":
        return this.itemCompleted(record(p.item) ?? {}, base(p.turnId), agentId, time(record(p.item)?.completedAtMs) ?? time(p.completedAtMs));
      case "thread/tokenUsage/updated": {
        const usage = this.tokens.report(String(p.threadId), record(p.tokenUsage));
        // A subagent's tokens count towards the turn, but its context is its own.
        const last = agentId ? undefined : record(record(p.tokenUsage)?.last);
        if (last) {
          const window = record(p.tokenUsage)?.modelContextWindow;
          this.context = { usedTokens: Number(last.totalTokens ?? 0), ...(typeof window === "number" ? { maxTokens: window } : {}) };
        }
        return usage && !agentId ? [{ ...base(p.turnId), type: "usage", usage }] : [];
      }
      case "model/rerouted":
        return [{ ...base(p.turnId), type: "model.rerouted", from: String(p.fromModel), to: String(p.toModel) }];
      case "serverRequest/resolved":
        return [{ ...base(), type: "request.resolved", requestId: String(p.requestId) }];
      case "error": {
        // A retried error is not the turn's outcome; the final one arrives with turn/completed.
        if (p.willRetry === true) {
          const message = record(p.error)?.message;
          return [{ ...base(p.turnId), type: "status", status: { state: "retrying", ...(typeof message === "string" && message ? { retry: { message } } : {}) } }];
        }
        if (!agentId && typeof p.turnId === "string") this.turnErrors.set(p.turnId, record(p.error) ?? {});
        return [];
      }
      case "turn/completed": {
        const turn = record(p.turn) ?? {};
        const error = record(turn.error) ?? this.turnErrors.get(String(turn.id));
        this.tokens.turnEnded(String(p.threadId), turn.status === "interrupted" || (turn.status === "failed" && classifyCodexError(error).kind === "usage-limit"));
        if (!agentId) return this.turnCompleted(turn);
        this.subagentTurns.delete(agentId);
        // Its parent reports how a subagent ended, unless they were stopped together.
        return turn.status === "interrupted" ? this.subagentEnded(base(), agentId, "stopped") : [];
      }
      case "hook/started": {
        const run = record(p.run) ?? {};
        return [{ ...base(p.turnId), type: "hook.started", hookId: String(run.id), event: String(run.eventName ?? ""), ...(typeof run.sourcePath === "string" ? { name: run.sourcePath } : {}) }];
      }
      case "hook/completed": {
        const run = record(p.run) ?? {};
        const output = hookOutput(run);
        return [{
          ...base(p.turnId),
          type: "hook.completed",
          hookId: String(run.id),
          event: String(run.eventName ?? ""),
          ...(typeof run.sourcePath === "string" ? { name: run.sourcePath } : {}),
          status: hookStatus(run.status),
          ...(output ? { output } : {}),
        }];
      }
      case "thread/goal/updated": {
        if (agentId) return [];
        const goal = codexGoal(record(p.goal));
        return goal ? [{ ...base(p.turnId), type: "goal.updated", goal }] : [];
      }
      case "thread/goal/cleared":
        return agentId ? [] : [{ ...base(), type: "goal.updated", goal: null }];
      case "mcpServer/startupStatus/updated":
        return [{ ...this.mcpStatus(p), ...(agentId ? { agentId } : {}) } as AgentEvent];
      case "thread/name/updated":
        return agentId || typeof p.threadName !== "string" ? [] : [{ ...base(), type: "thread.renamed", title: p.threadName }];
      case "warning":
      case "guardianWarning":
        return typeof p.message === "string" ? [{ ...base(), type: "notice", kind: "warning", message: p.message, raw: params }] : [];
      case "model/verification":
        return [{ ...base(p.turnId), type: "notice", kind: "moderation", message: `Model verification: ${(Array.isArray(p.verifications) ? p.verifications : []).join(", ")}`, raw: params }];
      case "thread/realtime/started":
        return [{ ...base(), type: "realtime.started", ...(typeof p.realtimeSessionId === "string" ? { sessionId: p.realtimeSessionId } : {}) }];
      case "thread/realtime/transcript/delta":
        return [{ ...base(), type: "realtime.transcript.delta", role: String(p.role ?? ""), delta: String(p.delta ?? "") }];
      case "thread/realtime/transcript/done":
        return [{ ...base(), type: "realtime.transcript.done", role: String(p.role ?? ""), text: String(p.text ?? "") }];
      case "thread/realtime/outputAudio/delta":
        return [{ ...base(), type: "realtime.audio", audio: audioChunk(record(p.audio)) }];
      case "thread/realtime/error":
        return [{ ...base(), type: "realtime.error", message: String(p.message ?? "") }];
      case "thread/realtime/closed":
        return [{ ...base(), type: "realtime.closed", ...(typeof p.reason === "string" && p.reason ? { reason: p.reason } : {}) }];
      default:
        return [];
    }
  }

  private mcpStatus(p: Json): AgentEvent {
    return {
      threadId: this.threadId,
      turnId: this.currentTurnId,
      type: "mcp.status",
      server: String(p.name ?? ""),
      status: String(p.status ?? "unknown"),
      ...(typeof p.error === "string" && p.error ? { error: p.error } : {}),
      ...(p.failureReason === "reauthenticationRequired" ? { needsLogin: true } : {}),
    };
  }

  private itemStarted(item: Json, base: { threadId: string; turnId: string; agentId?: string }, startedAtMs?: number): AgentEvent[] {
    if (item.type === "subAgentActivity" && item.kind === "started") {
      const id = String(item.agentThreadId);
      // This describes the original spawn, even if that child has already finished.
      return this.subagents.has(id) ? [] : this.subagentStarted(base, id, { description: subagentName(item.agentPath), model: item.model });
    }
    if (item.type === "agentMessage") {
      const phase = messagePhase(item.phase);
      if (phase) remember(this.phases, String(item.id), phase);
      return [];
    }
    if (item.type === "fileChange") {
      remember(this.proposed, String(item.id), fileChanges(item));
      return [];
    }
    if (item.type === "contextCompaction") return [{ ...base, type: "status", status: { state: "compacting" } }];
    if (item.type === "commandExecution" && !base.agentId) remember(this.commandTurns, String(item.id), base.turnId);
    const tool = codexTool(item);
    if (!tool) return [];
    if (startedAtMs !== undefined) remember(this.toolStarts, String(item.id), startedAtMs);
    return [{ ...base, type: "tool.started", itemId: String(item.id), tool, ...times(startedAtMs) }];
  }

  private itemCompleted(item: Json, base: { threadId: string; turnId: string; agentId?: string }, agentId?: string, completedAtMs?: number): AgentEvent[] {
    const itemId = String(item.id);
    const startedAtMs = time(item.startedAtMs) ?? this.toolStarts.get(itemId);
    this.toolStarts.delete(itemId);
    switch (item.type) {
      case "agentMessage": {
        const text = String(item.text ?? "");
        const phase = messagePhase(item.phase) ?? this.phases.get(itemId);
        this.phases.delete(itemId);
        // A progress note is not the turn's reply, even when it is the last message so far.
        if (!agentId && text && phase !== "commentary") this.turnText.set(base.turnId, text);
        return [{ ...base, type: "text.done", itemId, text, ...(phase ? { phase } : {}) }];
      }
      case "reasoning": {
        const parts: string[] = [...(item.content ?? []), ...(item.content?.length ? [] : item.summary ?? [])];
        return [{ ...base, type: "reasoning.done", itemId, text: parts.join("\n\n") }];
      }
      case "fileChange":
        this.proposed.delete(itemId);
        return item.status === "completed" ? [{ ...base, type: "file.changed", itemId, changes: fileChanges(item) }] : [];
      case "contextCompaction":
        return [{ ...base, type: "compacted" }];
      case "plan":
        return [{ ...base, type: "plan.proposal.done", itemId, text: String(item.text ?? "") }];
      case "exitedReviewMode": {
        // A review's findings are its turn's reply.
        const text = String(item.review ?? "");
        if (!agentId && text) this.turnText.set(base.turnId, text);
        return text ? [{ ...base, type: "text.done", itemId, text, phase: "answer" }] : [];
      }
      case "subAgentActivity":
        if (item.kind === "completed" || item.kind === "interrupted") {
          return this.subagentEnded(base, String(item.agentThreadId), item.kind === "completed" ? "completed" : "stopped");
        }
        return [];
    }
    const tool = codexTool(item);
    if (!tool) return [];
    const events: AgentEvent[] = [{ ...base, type: "tool.completed", itemId, tool, ...toolOutcome(item), ...times(startedAtMs, completedAtMs) }];
    if (item.type === "collabAgentToolCall") {
      if (item.tool === "spawnAgent") {
        // The spawn call can finish after a quick subagent has: that isn't it starting again.
        for (const id of item.receiverThreadIds ?? []) if (!this.subagents.has(String(id))) events.push(...this.subagentStarted(base, String(id), { prompt: item.prompt, model: item.model }));
      }
      for (const [id, state] of Object.entries(record(item.agentsStates) ?? {})) {
        const status = record(state)?.status;
        if (ENDED_AGENT.has(status)) {
          events.push(...this.subagentEnded(base, id, status === "completed" ? "completed" : status === "errored" ? "failed" : "stopped", record(state)?.message));
        }
      }
    }
    return events;
  }

  private subagentStarted(base: { threadId: string; turnId: string }, id: string, details: { description?: string; prompt?: unknown; model?: unknown }): AgentEvent[] {
    // The same start twice is dropped. A subagent that has ended and starts again was given more work.
    const name = details.description || (typeof details.prompt === "string" ? details.prompt : "");
    if (name && !this.subagentNames.has(id)) this.subagentNames.set(id, name);
    if (!id || (this.subagents.has(id) && !this.endedSubagents.delete(id))) return [];
    this.subagents.add(id);
    return [{
      threadId: base.threadId,
      turnId: base.turnId,
      type: "subagent.started",
      subagentId: id,
      ...(details.description ? { description: details.description } : {}),
      ...(typeof details.prompt === "string" ? { prompt: details.prompt } : {}),
      ...(typeof details.model === "string" ? { model: details.model } : {}),
    }];
  }

  private subagentEnded(base: { threadId: string; turnId: string }, id: string, status: "completed" | "failed" | "stopped", summary?: unknown): AgentEvent[] {
    if (!id || this.endedSubagents.has(id)) return [];
    this.subagents.add(id);
    this.endedSubagents.add(id);
    return [{
      threadId: base.threadId,
      turnId: base.turnId,
      type: "subagent.ended",
      subagentId: id,
      status,
      ...(typeof summary === "string" && summary ? { summary } : {}),
    }];
  }

  private turnCompleted(turn: Json): AgentEvent[] {
    const turnId = String(turn.id ?? this.currentTurnId);
    const base = { threadId: this.threadId, turnId };
    const text = this.turnText.get(turnId) ?? lastAgentMessage(turn) ?? "";
    const usage = this.tokens.take();
    this.turnText.delete(turnId);
    const error = record(turn.error) ?? this.turnErrors.get(turnId);
    this.turnErrors.delete(turnId);
    if (this.currentTurnId === turnId) this.currentTurnId = "";
    // Codex ended it itself, so its message is saved; the thread corrects this when it knows better.
    const ending = { ...(usage ? { usage } : {}), threadState: "reusable" as const, prompt: "kept" as const };
    if (turn.status === "failed") {
      return [{ ...base, type: "turn.failed", error: classifyCodexError(error, this.limits), ...ending }];
    }
    return [{ ...base, type: "turn.completed", status: turn.status === "interrupted" ? "interrupted" : "completed", text, ...ending }];
  }

  private event<T extends Omit<AgentEvent, "threadId" | "turnId">>(body: T): AgentEvent {
    return { threadId: this.threadId, turnId: this.currentTurnId, ...body } as unknown as AgentEvent;
  }
}

/** The final agent message of a turn payload that is not a progress note, if it has one. */
function lastAgentMessage(turn: Json): string | undefined {
  const items: Json[] = Array.isArray(turn.items) ? turn.items : [];
  for (const item of [...items].reverse()) {
    if (item?.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string" && item.text.trim()) return item.text;
  }
  return undefined;
}

/** A neutral request plus the native answer it resolves to. */
export interface PendingCodexRequest {
  request: AgentRequest;
  /** Settles with the JSON-RPC result to send back. */
  response: Promise<unknown>;
  /** Answers with the safe refusal, for a turn or thread that ended first. */
  cancel(): void;
}

const COMMAND_DECISIONS = { allow: "accept", "allow-session": "acceptForSession", deny: "decline", cancel: "cancel" } as const;
const LEGACY_DECISIONS = { allow: "approved", "allow-session": "approved_for_session", deny: "denied", cancel: "abort" } as const;
const PLAIN_DECISIONS: Record<string, ApprovalDecision> = { accept: "allow", acceptForSession: "allow-session", decline: "deny", cancel: "cancel" };

/**
 * Wraps one Codex server request as a neutral `AgentRequest`. Returns undefined
 * for methods that are not questions or approvals (host tool calls and the rest).
 * `context.proposedChanges` are the changes the approved item announced when it
 * started; a file-change approval carries them, since its own params do not.
 */
export function codexRequest(
  id: number | string,
  method: string,
  params: unknown,
  context: { proposedChanges?: FileChange[] } = {},
): PendingCodexRequest | undefined {
  const p = record(params) ?? {};
  let settle!: (value: unknown) => void;
  const response = new Promise<unknown>((resolve) => (settle = resolve));
  let answered = false;
  const answer = async (value: unknown) => {
    if (answered) return;
    answered = true;
    settle(value);
  };
  const requestId = String(id);

  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    const command = method === "item/commandExecution/requestApproval";
    const offered = Array.isArray(p.availableDecisions) ? p.availableDecisions as unknown[] : undefined;
    const decisions = offered?.flatMap((entry) => {
      const plain = PLAIN_DECISIONS[String(entry)];
      return plain ? [plain] : [];
    });
    const rules = command ? approvalRules(p, offered) : [];
    const network = record(p.networkApprovalContext);
    const request: AgentRequest = {
      kind: "approval",
      id: requestId,
      action: command ? "command" : "file-change",
      title: command ? (network?.host ? `Reach ${network.host}` : `Run ${p.command ?? "a command"}`) : "Change files",
      ...(typeof p.command === "string" ? { command: p.command } : {}),
      ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
      ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      ...(!command && context.proposedChanges ? { changes: context.proposedChanges } : {}),
      ...(typeof network?.host === "string" ? { network: { host: network.host, protocol: String(network.protocol ?? "") } } : {}),
      ...(decisions ? { decisions } : {}),
      ...(rules.length ? { rules } : {}),
      raw: params,
      respond: async ({ decision, rule }) => {
        if (rule) {
          if (!rules.some((offer) => sameRule(offer, rule))) throw new AgentEngineError("Codex did not offer that rule for this approval; pick one from `rules`.");
          // A rule that blocks a host goes with a denial; every other rule with an approval.
          const fits = rule.kind === "network" && rule.action === "deny" ? "deny" : "allow";
          if (decision !== fits) throw new AgentEngineError(`That rule goes with the decision "${fits}", not "${decision}".`);
          return answer(rule.kind === "command-prefix"
            ? { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule.prefix } } }
            : { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: { host: rule.host, action: rule.action } } } });
        }
        return answer({ decision: COMMAND_DECISIONS[decision] });
      },
    };
    return { request, response, cancel: () => void answer({ decision: "cancel" }) };
  }

  if (method === "applyPatchApproval" || method === "execCommandApproval") {
    const command = method === "execCommandApproval";
    const request: AgentRequest = {
      kind: "approval",
      id: requestId,
      action: command ? "command" : "file-change",
      title: command ? `Run ${Array.isArray(p.command) ? p.command.join(" ") : "a command"}` : "Change files",
      ...(Array.isArray(p.command) ? { command: p.command.join(" ") } : {}),
      ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      raw: params,
      respond: ({ decision }) => answer({ decision: LEGACY_DECISIONS[decision] }),
    };
    return { request, response, cancel: () => void answer({ decision: "abort" }) };
  }

  if (method === "item/permissions/requestApproval") {
    const request: AgentRequest = {
      kind: "approval",
      id: requestId,
      action: "permissions",
      title: "Widen permissions",
      input: p.permissions,
      ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
      ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
      raw: params,
      respond: ({ decision, grant, strictReview }) =>
        answer(decision === "allow" || decision === "allow-session"
          ? {
            permissions: grantedPermissions(p.permissions, grant),
            scope: decision === "allow" ? "turn" : "session",
            ...(strictReview !== undefined ? { strictAutoReview: strictReview } : {}),
          }
          : { permissions: {}, scope: "turn" }),
    };
    return { request, response, cancel: () => void answer({ permissions: {}, scope: "turn" }) };
  }

  if (method === "item/tool/requestUserInput") {
    const request: AgentRequest = {
      kind: "question",
      id: requestId,
      questions: (Array.isArray(p.questions) ? p.questions : []).map((question: Json) => ({
        id: String(question.id),
        header: String(question.header ?? ""),
        question: String(question.question ?? ""),
        options: (question.options ?? []).map((option: Json) => ({ label: String(option.label), description: String(option.description ?? "") })),
        multiSelect: false,
        allowOther: question.isOther === true,
        secret: question.isSecret === true,
      })),
      raw: params,
      respond: (answers) =>
        answer({ answers: Object.fromEntries(Object.entries(answers).map(([key, values]) => [key, { answers: values }])) }),
    };
    return { request, response, cancel: () => void answer({ answers: {} }) };
  }

  if (method === "mcpServer/elicitation/request") {
    const mode = p.mode === "url" ? "url" : "form";
    const request: AgentRequest = {
      kind: "elicitation",
      id: requestId,
      server: String(p.serverName ?? ""),
      message: String(p.message ?? p.description ?? p.title ?? ""),
      mode,
      ...(typeof p.url === "string" ? { url: p.url } : {}),
      ...(p.requestedSchema !== undefined ? { schema: p.requestedSchema } : {}),
      raw: params,
      respond: ({ action, content }) => answer({ action, content: content ?? null, _meta: null }),
    };
    return { request, response, cancel: () => void answer({ action: "cancel", content: null, _meta: null }) };
  }

  return undefined;
}

/**
 * Grants what was requested, or only the parts `grant` names, dropping nulls
 * the response type does not allow.
 */
function grantedPermissions(requested: unknown, grant?: Record<string, boolean | undefined>): Json {
  const granted: Json = {};
  for (const [key, value] of Object.entries(record(requested) ?? {})) {
    if (value != null && (!grant || grant[key] === true)) granted[key] = value;
  }
  return granted;
}

/**
 * The lasting rules a command approval offers: the ones in its decision list,
 * or, from a server that sends no list, the ones it proposes.
 */
function approvalRules(p: Json, offered: unknown[] | undefined): ApprovalRule[] {
  const fromList = (offered ?? []).flatMap((entry): ApprovalRule[] => {
    const decision = record(entry);
    const prefix = record(decision?.acceptWithExecpolicyAmendment)?.execpolicy_amendment;
    if (Array.isArray(prefix)) return [{ kind: "command-prefix", prefix: prefix.map(String) }];
    const network = record(record(decision?.applyNetworkPolicyAmendment)?.network_policy_amendment);
    if (network && typeof network.host === "string") return [{ kind: "network", host: network.host, action: network.action === "deny" ? "deny" : "allow" }];
    return [];
  });
  if (offered) return fromList;
  const proposed: ApprovalRule[] = [];
  if (Array.isArray(p.proposedExecpolicyAmendment)) proposed.push({ kind: "command-prefix", prefix: p.proposedExecpolicyAmendment.map(String) });
  for (const amendment of Array.isArray(p.proposedNetworkPolicyAmendments) ? p.proposedNetworkPolicyAmendments : []) {
    if (typeof amendment?.host === "string") proposed.push({ kind: "network", host: amendment.host, action: amendment.action === "deny" ? "deny" : "allow" });
  }
  return proposed;
}

function sameRule(a: ApprovalRule, b: ApprovalRule): boolean {
  if (a.kind === "command-prefix" && b.kind === "command-prefix") return a.prefix.length === b.prefix.length && a.prefix.every((part, index) => part === b.prefix[index]);
  return a.kind === "network" && b.kind === "network" && a.host === b.host && a.action === b.action;
}
