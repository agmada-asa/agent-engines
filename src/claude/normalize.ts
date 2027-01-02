/**
 * @file Turns Claude Agent SDK messages into the neutral `AgentEvent` stream.
 * One normaliser per thread. Turn boundaries (a user message in, a `result` out)
 * are the engine's job; this maps everything in between.
 *
 * Subagents (the Agent/Task tool) are tracked by task ID: `task_started` and
 * `task_notification` mark their lifetime, and their own messages, which carry
 * `parent_tool_use_id` or `agent_id`, are tagged with that ID as `agentId`.
 * Other tasks (background shells, monitors, workflows, MCP tasks) surface as
 * `task.*` events, and `task_progress` reports progress on either kind.
 *
 * Streamed partial messages give `text.delta` and `reasoning.delta`, and
 * `tool.input.progress` while a tool call's input is still being written.
 */

import { USAGE_LIMIT_ERROR_PREFIXES, type ModelUsage, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentEvent,
  FileChange,
  HistoryTurn,
  PlanStep,
  RateLimit,
  RuntimeStatus,
  TaskInfo,
  TaskStatus,
  TaskUsage,
  TokenUsage,
  ToolCall,
  TranscriptEntry,
  TurnError,
} from "../types.ts";
import { hunksDiff, wholeFileDiff } from "../diff.ts";
import { turnFailure } from "../errors.ts";
import { ClaudeWakeups } from "./wakeups.ts";

type Json = Record<string, any>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

/**
 * Sums Claude's per-model usage. Input counts cache reads and writes, matching
 * Codex's input total.
 */
export function claudeUsage(modelUsage: Readonly<Record<string, ModelUsage>> | undefined): TokenUsage | undefined {
  if (!modelUsage || !Object.keys(modelUsage).length) return undefined;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningOutputTokens = 0;
  let contextWindow = 0;
  for (const usage of Object.values(modelUsage)) {
    inputTokens += usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
    cachedInputTokens += usage.cacheReadInputTokens;
    outputTokens += usage.outputTokens;
    reasoningOutputTokens += usage.thinkingTokens ?? 0;
    contextWindow = Math.max(contextWindow, usage.contextWindow ?? 0);
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(contextWindow ? { contextWindow } : {}),
  };
}

/** Claude's running totals for a session, by model. */
export type ClaudeTotals = Readonly<Record<string, ModelUsage>>;

/** Every token a model was sent or wrote. */
function tokensOf(usage: ModelUsage | undefined): number {
  return usage ? usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens + usage.outputTokens : 0;
}

/**
 * One turn's tokens: what Claude's running totals grew by since `before`. The
 * context window is that of the models this turn used. A total that fell means
 * the session's count started again (`/clear`), so all of `now` is new.
 */
export function claudeTurnUsage(now: ClaudeTotals, before: ClaudeTotals): TokenUsage | undefined {
  const restarted = Object.entries(before).some(([model, usage]) => tokensOf(now[model]) < tokensOf(usage));
  const spent = Object.entries(now).map(([model, usage]): [string, ModelUsage] => {
    const earlier = restarted ? undefined : before[model];
    if (!earlier) return [model, usage];
    const grown = (key: "inputTokens" | "outputTokens" | "cacheReadInputTokens" | "cacheCreationInputTokens") => Math.max(0, usage[key] - earlier[key]);
    return [model, {
      ...usage,
      inputTokens: grown("inputTokens"),
      outputTokens: grown("outputTokens"),
      cacheReadInputTokens: grown("cacheReadInputTokens"),
      cacheCreationInputTokens: grown("cacheCreationInputTokens"),
      thinkingTokens: Math.max(0, (usage.thinkingTokens ?? 0) - (earlier.thinkingTokens ?? 0)),
    }];
  });
  const used = spent.filter(([, usage]) => tokensOf(usage) > 0);
  return claudeUsage(Object.fromEntries(used.length ? used : spent));
}

/** A Claude subscription rate limit report in the neutral shape. */
export function claudeRateLimit(info: Json | undefined): RateLimit | undefined {
  if (!info) return undefined;
  const status = info.status === "rejected" ? "rejected" : info.status === "allowed_warning" ? "warning" : "ok";
  const utilization = typeof info.utilization === "number" ? (info.utilization <= 1 ? info.utilization * 100 : info.utilization) : undefined;
  return {
    status,
    ...(typeof info.rateLimitType === "string" ? { window: info.rateLimitType } : {}),
    ...(utilization !== undefined ? { usedPercent: Math.round(utilization * 10) / 10 } : {}),
    ...(typeof info.resetsAt === "number" ? { resetsAt: new Date(info.resetsAt * 1000) } : {}),
  };
}

/** Built-in tools that write files; their results become `file.changed` events. */
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Content block types that are tool calls. */
const TOOL_BLOCKS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

/**
 * Input characters streamed between two `tool.input.progress` events for one
 * call, about 500 tokens. Small enough to show a long write moving, large
 * enough not to send an event per token.
 */
const INPUT_PROGRESS_STEP = 2_000;

/** A tool call block's name; an MCP block is named after its server too, as Claude Code names MCP tools. */
function toolUseName(block: Json): string {
  return block.type === "mcp_tool_use" ? `mcp__${block.server_name}__${block.name}` : String(block.name);
}

/** A tool call whose input is still streaming: how much has arrived and how much was last reported. */
interface StreamingTool {
  itemId: string;
  name: string;
  characters: number;
  reported: number;
}

/** An MCP server's name as Claude Code writes it in its tools' names. */
function mcpNamespace(server: string): string {
  return server.replace(/[^A-Za-z0-9_-]/gu, "_");
}

/**
 * A Claude tool_use block as a neutral tool call. An MCP tool is named
 * `mcp__<server>__<tool>`, and either part can hold a `__` of its own, so the
 * server is the longest of `servers` that fits. Without one, the name is split
 * at the first `__`.
 */
export function claudeTool(name: string, input: unknown, servers: Iterable<string> = []): ToolCall {
  if (name.startsWith("mcp__")) {
    const known = [...servers].map(mcpNamespace).filter((server) => name.startsWith(`mcp__${server}__`)).sort((a, b) => b.length - a.length)[0];
    const server = known ?? name.split("__")[1];
    return { kind: "mcp", name, ...(server ? { server } : {}), input };
  }
  if (name === "Bash") return { kind: "command", name, input };
  if (name === "WebSearch") return { kind: "web-search", name, input };
  return { kind: "builtin", name, input };
}

/** TodoWrite's list as plan steps; undefined when the input is not a list. */
function todoSteps(input: unknown): PlanStep[] | undefined {
  const todos = record(input)?.todos;
  if (!Array.isArray(todos)) return undefined;
  return todos.map((todo: Json) => ({
    step: String(todo?.content ?? ""),
    status: todo?.status === "completed" ? "completed" : todo?.status === "in_progress" ? "in-progress" : "pending",
  }));
}

/** Friendly names for the task types the SDK documents; anything else keeps its own name. */
const TASK_KINDS: Readonly<Record<string, string>> = { local_agent: "subagent", local_bash: "shell", local_workflow: "workflow", mcp_task: "mcp" };

/** A task's usage counters in the neutral shape. */
function taskUsage(usage: Json | undefined): TaskUsage | undefined {
  if (!usage) return undefined;
  return { totalTokens: Number(usage.total_tokens ?? 0), toolUses: Number(usage.tool_uses ?? 0), durationMs: Number(usage.duration_ms ?? 0) };
}

/** A `task_updated` status in the neutral shape. */
function taskStatus(status: unknown): TaskStatus | undefined {
  if (status === "killed") return "stopped";
  return status === "pending" || status === "running" || status === "paused" || status === "completed" || status === "failed" ? status : undefined;
}

/** Text of a tool_result block's content. */
function resultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text = content.map((block: Json) => (block?.type === "text" ? block.text : "")).filter(Boolean).join("\n");
  return text || undefined;
}

/** How Claude Code words a spent allowance: "Claude AI usage limit reached", "You've hit your limit", "5-hour limit reached ∙ resets 3pm". */
const USAGE_LIMIT_TEXT = /^(?:Claude AI usage limit reached|You (?:hit|reached) your (?:usage )?limit|(?:5-hour|five-hour|session|weekly|daily|opus|sonnet) limit (?:reached|hit))\b/iu;

/**
 * Classifies a failed Claude turn from what the turn showed: the assistant
 * message error code, the last rate limit report and the result text.
 */
export function classifyClaudeError(message: string, assistantError: string | undefined, limit: RateLimit | undefined): TurnError {
  const text = message || "The Claude turn failed.";
  const resetsAt = limit?.status === "rejected" ? limit.resetsAt : undefined;
  // Explicit errors take precedence over an earlier allowance report.
  if (assistantError === "authentication_failed" || assistantError === "oauth_org_not_allowed" || assistantError === "billing_error" || /not logged in|please run \/login|invalid api key/iu.test(text)) {
    return turnFailure("auth", text);
  }
  if (/prompt is too long|context window|context length/iu.test(text)) return turnFailure("context-window", text);
  if (assistantError === "overloaded" || /\boverloaded\b|\b529\b/iu.test(text)) return turnFailure("rate-limit", text);
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE)\b|fetch failed|socket hang up|can'?t reach the api|check your internet|network (?:error|is unreachable)|connection (?:error|reset|refused|closed|lost|dropped)|stream (?:disconnected|closed|ended) before|error sending request|\btimed? ?out\b|\btimeout\b|repeated api errors|bad gateway|service unavailable|gateway time-?out|internal server error|\b(?:api error|status|http)\b\D{0,12}\b(?:500|502|503|504)\b/iu.test(text)) {
    return turnFailure("connection", text);
  }
  const errorText = text.trim().replace(/^API Error:\s*/iu, "");
  const usageText = USAGE_LIMIT_ERROR_PREFIXES.some((prefix) => errorText.startsWith(prefix) && !/^ rate[ _-]?limit\b/iu.test(errorText.slice(prefix.length)));
  if (limit?.status === "rejected" || usageText || USAGE_LIMIT_TEXT.test(errorText)) {
    return turnFailure("usage-limit", text, resetsAt);
  }
  // The SDK also uses rate_limit for transient 429s, including "not your usage limit".
  if (assistantError === "rate_limit" || /\brate[ _-]?limit|\b429\b|too many requests/iu.test(text)) return turnFailure("rate-limit", text);
  return turnFailure("other", text);
}

/** SDK messages for one Claude session, as neutral events. */
export class ClaudeNormalizer {
  /** Last rate limit report, kept to date a usage-limit failure. */
  lastLimit?: RateLimit;
  /** Error code of the last assistant message that carried one, this turn. */
  assistantError?: string;
  private readonly tools = new Map<string, ToolCall>();
  private readonly taskByToolUse = new Map<string, string>();
  private readonly subagents = new Set<string>();
  private readonly endedSubagents = new Set<string>();
  /** Latest run of each subagent; SDK run IDs sort in the order the runs opened. */
  private readonly subagentRuns = new Map<string, string>();
  /** The model each agent last answered on, by subagent ID ("" for the main agent), so `model.confirmed` is sent only on a change. */
  private readonly confirmedModels = new Map<string, string>();
  /** Non-agent tasks seen so far → the subagent that launched each, if any; and those that have ended. */
  private readonly tasks = new Map<string, string | undefined>();
  private readonly endedTasks = new Set<string>();
  /** What each task and subagent is, for `Thread.tasks`. */
  private readonly taskInfo = new Map<string, TaskInfo>();
  /** Claude's own list of live background tasks, whole each time; undefined until this process sends one. */
  private background?: Array<{ id: string; kind: string; description: string; ambient: boolean }>;
  /** When the session will start a turn by itself. */
  readonly wakeups = new ClaudeWakeups();
  /** MCP servers the session may have, by name, to tell a server's name from its tool's. */
  readonly mcpServers = new Set<string>();
  /** message id → block index → item id, for streamed blocks. */
  private readonly streamBlocks = new Map<string, Map<number, string>>();
  /** message id → block type → count, so streamed and whole blocks get the same item IDs. */
  private readonly streamCounts = new Map<string, Map<string, number>>();
  private readonly wholeCounts = new Map<string, Map<string, number>>();
  /** message id → block index → tool call whose input is streaming, until its block stops. */
  private readonly streamTools = new Map<string, Map<number, StreamingTool>>();
  private currentMessageId = new Map<string, string>();

  constructor(readonly threadId: string) {}

  /** Subagent task IDs seen so far. */
  get subagentIds(): string[] {
    return [...this.subagents];
  }

  /** Tasks and subagents still running, as far as this thread saw. */
  runningTasks(): TaskInfo[] {
    return [...this.taskInfo.values()].filter((task) => task.status === "running" || task.status === "pending" || task.status === "paused");
  }

  /**
   * Work that stopping the process would lose, for a caller deciding whether it
   * may. Claude's list is used once it has sent one, since a task whose end was
   * missed can't linger there. Watchers it calls ambient are no work.
   */
  backgroundWork(): Array<{ id: string; kind: string; description: string }> {
    const running = this.runningTasks();
    if (!this.background) return running;
    return this.background.filter((task) => !task.ambient && (!this.taskInfo.has(task.id) || running.some(({ id }) => id === task.id)));
  }

  /**
   * The process is gone: ends every task and subagent still open, since nothing will report on them again.
   * One that was killed can leave a shell command running on its own.
   */
  processEnded(turnId: string): AgentEvent[] {
    this.background = undefined;
    this.wakeups.processEnded();
    const base = { threadId: this.threadId, turnId };
    const open = [...this.tasks.keys(), ...this.subagents].filter((id) => !this.endedTasks.has(id) && !this.endedSubagents.has(id));
    return open.flatMap((id) => {
      // One can have finished without its closing notification arriving.
      const status = this.taskInfo.get(id)?.status;
      const end = status === "completed" || status === "failed" ? { status } : { status: "stopped", summary: "Its Claude Code process ended." };
      return this.ended({ ...end, task_id: id }, base);
    });
  }

  /** Clears per-turn state. */
  startTurn(): void {
    this.assistantError = undefined;
    this.lastLimit = undefined;
  }

  /** Maps one SDK message to zero or more events for `turnId`. */
  normalize(message: SDKMessage, turnId: string): AgentEvent[] {
    const m = message as Json;
    const agentId = this.agentOf(m);
    const base = { threadId: this.threadId, turnId, ...(agentId ? { agentId } : {}) };

    switch (m.type) {
      case "stream_event":
        return this.streamEvent(record(m.event) ?? {}, base, agentId ?? "");
      case "assistant":
        return this.assistant(m, base);
      case "user":
        return this.user(m, base);
      case "rate_limit_event": {
        const limit = claudeRateLimit(record(m.rate_limit_info));
        if (!limit) return [];
        this.lastLimit = limit;
        return [{ threadId: this.threadId, turnId, type: "rate-limit", limit }];
      }
      case "tool_progress":
        return [{
          ...base,
          type: "tool.progress",
          itemId: String(m.tool_use_id),
          ...(typeof m.elapsed_time_seconds === "number" ? { elapsedSeconds: m.elapsed_time_seconds } : {}),
        }];
      case "system":
        return this.system(m, { threadId: this.threadId, turnId });
      case "prompt_suggestion":
        return typeof m.suggestion === "string" && m.suggestion ? [{ threadId: this.threadId, turnId, type: "prompt.suggestion", suggestion: m.suggestion }] : [];
      default:
        return [];
    }
  }

  /** The subagent a message belongs to, if any. */
  private agentOf(m: Json): string | undefined {
    if (typeof m.agent_id === "string" && m.agent_id) return m.agent_id;
    const parent = m.parent_tool_use_id;
    if (typeof parent !== "string" || !parent) return undefined;
    return this.taskByToolUse.get(parent) ?? parent;
  }

  private streamEvent(event: Json, base: { threadId: string; turnId: string; agentId?: string }, stream: string): AgentEvent[] {
    if (event.type === "message_start") {
      const id = String(event.message?.id ?? "");
      this.currentMessageId.set(stream, id);
      return [];
    }
    const messageId = this.currentMessageId.get(stream) ?? "";
    const index = Number(event.index);
    if (event.type === "content_block_start") {
      const block = record(event.content_block) ?? {};
      const type = String(block.type ?? "");
      // A tool call's input can take minutes to stream (a whole file for Write), and
      // `tool.started` waits for all of it, so its start and growth are reported here.
      if (TOOL_BLOCKS.has(type) && typeof block.id === "string" && block.id) {
        const tool: StreamingTool = { itemId: block.id, name: toolUseName(block), characters: 0, reported: 0 };
        if (!this.streamTools.has(messageId)) this.streamTools.set(messageId, new Map());
        this.streamTools.get(messageId)!.set(index, tool);
        return [{ ...base, type: "tool.input.progress", itemId: tool.itemId, name: tool.name, characters: 0 }];
      }
      if (type !== "text" && type !== "thinking") return [];
      const itemId = this.itemId(this.streamCounts, messageId, type);
      if (!this.streamBlocks.has(messageId)) this.streamBlocks.set(messageId, new Map());
      this.streamBlocks.get(messageId)!.set(index, itemId);
      return [];
    }
    if (event.type === "content_block_stop") {
      const tools = this.streamTools.get(messageId);
      if (tools?.delete(index) && !tools.size) this.streamTools.delete(messageId);
      return [];
    }
    if (event.type === "content_block_delta") {
      const delta = record(event.delta) ?? {};
      if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const tool = this.streamTools.get(messageId)?.get(index);
        if (!tool) return [];
        tool.characters += delta.partial_json.length;
        if (tool.characters - tool.reported < INPUT_PROGRESS_STEP) return [];
        tool.reported = tool.characters;
        return [{ ...base, type: "tool.input.progress", itemId: tool.itemId, name: tool.name, characters: tool.characters }];
      }
      const itemId = this.streamBlocks.get(messageId)?.get(index);
      if (!itemId) return [];
      if (delta.type === "text_delta" && typeof delta.text === "string") return [{ ...base, type: "text.delta", itemId, delta: delta.text }];
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") return [{ ...base, type: "reasoning.delta", itemId, delta: delta.thinking }];
    }
    return [];
  }

  private assistant(m: Json, base: { threadId: string; turnId: string; agentId?: string }): AgentEvent[] {
    if (typeof m.error === "string") this.assistantError = m.error;
    const message = record(m.message) ?? {};
    const messageId = String(message.id ?? m.uuid ?? "");
    const events: AgentEvent[] = [];
    // Claude Code stamps messages it writes itself (API errors, for one) "<synthetic>"; no model answered those.
    if (typeof message.model === "string" && message.model && !message.model.startsWith("<")) {
      const agent = base.agentId ?? "";
      if (this.confirmedModels.get(agent) !== message.model) {
        this.confirmedModels.set(agent, message.model);
        events.push({ ...base, type: "model.confirmed", model: message.model });
      }
    }
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "text" && typeof block.text === "string") {
        events.push({ ...base, type: "text.done", itemId: this.itemId(this.wholeCounts, messageId, "text"), text: block.text });
      } else if (block?.type === "thinking" && typeof block.thinking === "string") {
        events.push({ ...base, type: "reasoning.done", itemId: this.itemId(this.wholeCounts, messageId, "thinking"), text: block.thinking });
      } else if (TOOL_BLOCKS.has(block?.type)) {
        const name = toolUseName(block);
        if (block.type === "mcp_tool_use") this.mcpServers.add(String(block.server_name));
        const tool = claudeTool(name, block.input, this.mcpServers);
        this.tools.set(String(block.id), tool);
        events.push({ ...base, type: "tool.started", itemId: String(block.id), tool });
        const steps = name === "TodoWrite" ? todoSteps(block.input) : undefined;
        if (steps) events.push({ ...base, type: "plan.updated", steps, itemId: String(block.id) });
        // Plan mode ends with the plan put to the user, as Codex's plan proposal is.
        const plan = name === "ExitPlanMode" ? record(block.input)?.plan : undefined;
        if (typeof plan === "string" && plan) events.push({ ...base, type: "plan.proposal.done", itemId: String(block.id), text: plan });
      }
    }
    return events;
  }

  private user(m: Json, base: { threadId: string; turnId: string; agentId?: string }): AgentEvent[] {
    const content = record(m.message)?.content;
    const events: AgentEvent[] = [];
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type !== "tool_result") continue;
      const id = String(block.tool_use_id);
      const tool = this.tools.get(id) ?? claudeTool("unknown", undefined);
      const output = resultText(block.content);
      const isError = block.is_error === true;
      events.push({ ...base, type: "tool.completed", itemId: id, tool, ...(output ? { output } : {}), isError });
      if (!isError && FILE_TOOLS.has(tool.name)) {
        const change = fileChange(tool, record(m.tool_use_result));
        if (change) events.push({ ...base, type: "file.changed", itemId: id, changes: [change] });
      }
      if (!isError) this.wakeups.toolResult(tool.name, tool.input, m.tool_use_result);
      this.tools.delete(id);
    }
    return events;
  }

  private system(m: Json, base: { threadId: string; turnId: string }): AgentEvent[] {
    const runId = typeof m.run_id === "string" ? m.run_id : undefined;
    const previousRun = this.subagentRuns.get(String(m.task_id));
    // Late progress, status and completion frames must not change the new run.
    if (runId !== undefined && previousRun !== undefined && runId < previousRun
      && ["task_started", "task_progress", "task_updated", "task_notification"].includes(m.subtype)) return [];
    switch (m.subtype) {
      case "task_started": {
        const id = String(m.task_id);
        // Shell and monitor tasks are tasks too; only agents are subagents.
        if (m.task_type && m.task_type !== "local_agent" && !m.subagent_type) return this.taskStarted(m, base, id);
        // A replay of an ended run is not more work. Older SDKs have no run ID.
        if (runId !== undefined && previousRun !== undefined && runId === previousRun) return [];
        const newRun = runId !== undefined && previousRun !== undefined && runId > previousRun;
        if (this.subagents.has(id) && !this.endedSubagents.has(id) && !newRun) return [];
        this.endedSubagents.delete(id);
        if (runId !== undefined) this.subagentRuns.set(id, runId);
        if (typeof m.tool_use_id === "string") this.taskByToolUse.set(m.tool_use_id, id);
        this.subagents.add(id);
        this.taskInfo.set(id, { id, kind: "subagent", description: String(m.description ?? ""), status: "running" });
        return [{
          ...base,
          type: "subagent.started",
          subagentId: id,
          ...(typeof m.description === "string" ? { description: m.description } : {}),
          ...(typeof m.prompt === "string" ? { prompt: m.prompt } : {}),
        }];
      }
      case "task_progress": {
        const usage = taskUsage(record(m.usage));
        return [{
          ...this.taskBase(base, String(m.task_id)),
          type: "task.progress",
          taskId: String(m.task_id),
          ...(typeof m.description === "string" && m.description ? { description: m.description } : {}),
          ...(typeof m.summary === "string" && m.summary ? { summary: m.summary } : {}),
          ...(typeof m.last_tool_name === "string" ? { lastTool: m.last_tool_name } : {}),
          ...(usage ? { usage } : {}),
        }];
      }
      case "task_updated": {
        const patch = record(m.patch) ?? {};
        const status = taskStatus(patch.status);
        const known = this.taskInfo.get(String(m.task_id));
        if (known && status) known.status = status;
        const update = {
          ...(status ? { status } : {}),
          ...(typeof patch.description === "string" && patch.description ? { description: patch.description } : {}),
          ...(typeof patch.is_backgrounded === "boolean" ? { background: patch.is_backgrounded } : {}),
          ...(typeof patch.error === "string" && patch.error ? { error: patch.error } : {}),
        };
        return Object.keys(update).length ? [{ ...this.taskBase(base, String(m.task_id)), type: "task.progress", taskId: String(m.task_id), ...update }] : [];
      }
      case "task_notification":
        return this.ended(m, base);
      case "background_tasks_changed":
        this.background = (Array.isArray(m.tasks) ? m.tasks : []).map((task: Json) => ({
          id: String(task.task_id), kind: TASK_KINDS[task.task_type] ?? String(task.task_type ?? "task"), description: String(task.description ?? ""), ambient: task.ambient === true,
        }));
        return [];
      case "compact_boundary": {
        const meta = record(m.compact_metadata) ?? {};
        return [{
          ...base,
          type: "compacted",
          ...(typeof meta.pre_tokens === "number" ? { beforeTokens: meta.pre_tokens } : {}),
          ...(typeof meta.post_tokens === "number" ? { afterTokens: meta.post_tokens } : {}),
        }];
      }
      case "status":
        if (m.status === "requesting") return [{ ...base, type: "status", status: { state: "working" } }];
        if (m.status === "compacting") return [{ ...base, type: "status", status: { state: "compacting" } }];
        return [];
      case "api_retry": {
        const retry: NonNullable<RuntimeStatus["retry"]> = {
          ...(typeof m.attempt === "number" ? { attempt: m.attempt } : {}),
          ...(typeof m.max_retries === "number" ? { maxAttempts: m.max_retries } : {}),
          ...(typeof m.retry_delay_ms === "number" ? { delayMs: m.retry_delay_ms } : {}),
          ...(typeof m.error === "string" ? { message: typeof m.error_status === "number" ? `${m.error} (HTTP ${m.error_status})` : m.error } : {}),
        };
        return [{ ...base, type: "status", status: { state: "retrying", retry } }];
      }
      case "session_state_changed": {
        // Only sent when the session opts in to state events; mapped when it arrives.
        const state = m.state === "idle" ? "idle" : m.state === "requires_action" ? "waiting" : m.state === "running" ? "working" : undefined;
        return state ? [{ ...base, type: "status", status: { state } }] : [];
      }
      case "model_refusal_fallback":
        return [{ ...base, type: "model.rerouted", from: String(m.original_model), to: String(m.fallback_model) }];
      case "model_refusal_no_fallback":
        return [{ ...base, type: "notice", kind: "refusal", message: String(m.message ?? m.reason ?? "The model declined this request."), raw: m }];
      case "hook_started":
        return [{ ...base, type: "hook.started", hookId: String(m.hook_id), event: String(m.hook_event ?? ""), ...(typeof m.hook_name === "string" ? { name: m.hook_name } : {}) }];
      case "hook_response": {
        const output = [m.output, m.stdout, m.stderr].find((text) => typeof text === "string" && text.trim());
        return [{
          ...base,
          type: "hook.completed",
          hookId: String(m.hook_id),
          event: String(m.hook_event ?? ""),
          ...(typeof m.hook_name === "string" ? { name: m.hook_name } : {}),
          status: m.outcome === "error" ? "failed" : m.outcome === "cancelled" ? "stopped" : "completed",
          ...(output ? { output } : {}),
        }];
      }
      case "notification":
        return typeof m.text === "string" && m.text ? [{ ...base, type: "notice", kind: "info", message: m.text, raw: m }] : [];
      case "informational":
        return typeof m.content === "string" && m.content
          ? [{ ...base, type: "notice", kind: m.level === "warning" ? "warning" : "info", message: m.content, raw: m }]
          : [];
      case "session_writes_lost": {
        // This can arrive after the final result; completed turns remain valid.
        const lost = (Array.isArray(m.lost) ? m.lost : []).map((kind: string) => kind === "transcript" ? "session transcript" : kind === "global_config" ? "global configuration" : kind);
        const reason = m.error_code === "ENOSPC" ? "the disk is full" : m.error_code === "EDQUOT" ? "the disk quota is exhausted" : m.error_code ? `error ${String(m.error_code)}` : "a write error";
        return [{ ...base, type: "notice", kind: "warning", message: `Claude Code could not save ${lost.length ? lost.join(" and ") : "session data"}: ${reason}.`, raw: m }];
      }
      case "permission_denied":
        return [{
          ...base,
          ...(typeof m.agent_id === "string" && m.agent_id ? { agentId: m.agent_id } : {}),
          type: "notice",
          kind: "permission-denied",
          message: String(m.message ?? `${m.tool_name} was not allowed.`),
          ...(typeof m.decision_reason === "string" && m.decision_reason ? { details: m.decision_reason } : {}),
          raw: m,
        }];
      case "init":
        for (const server of Array.isArray(m.mcp_servers) ? m.mcp_servers : []) if (typeof server?.name === "string") this.mcpServers.add(server.name);
        return (Array.isArray(m.mcp_servers) ? m.mcp_servers : []).map((server: Json) => ({ ...base, type: "mcp.status" as const, server: String(server?.name ?? ""), status: String(server?.status ?? "unknown") }));
      default:
        return [];
    }
  }

  private taskStarted(m: Json, base: { threadId: string; turnId: string }, id: string): AgentEvent[] {
    if (this.tasks.has(id)) return [];
    // A task a subagent launched belongs to that subagent's events.
    const parent = typeof m.parent_task_id === "string" && this.subagents.has(m.parent_task_id) ? m.parent_task_id : undefined;
    this.tasks.set(id, parent);
    this.taskInfo.set(id, { id, kind: TASK_KINDS[m.task_type] ?? String(m.task_type), description: String(m.description ?? ""), status: "running" });
    return [{
      ...this.taskBase(base, id),
      type: "task.started",
      taskId: id,
      kind: TASK_KINDS[m.task_type] ?? String(m.task_type),
      description: String(m.description ?? ""),
      ...(typeof m.tool_use_id === "string" ? { itemId: m.tool_use_id } : {}),
      ...(typeof m.is_backgrounded === "boolean" ? { background: m.is_backgrounded } : {}),
    }];
  }

  /** Event fields for a task, tagged with the subagent that launched it. */
  private taskBase(base: { threadId: string; turnId: string }, id: string): { threadId: string; turnId: string; agentId?: string } {
    const parent = this.tasks.get(id);
    return parent ? { ...base, agentId: parent } : base;
  }

  /** A task or subagent ending, once. */
  private ended(m: Json, base: { threadId: string; turnId: string }): AgentEvent[] {
    const id = String(m.task_id);
    if (this.tasks.has(id)) return this.taskEnded(m, base, id);
    if (!this.subagents.has(id) || this.endedSubagents.has(id)) return [];
    this.endedSubagents.add(id);
    const status = m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "stopped";
    const known = this.taskInfo.get(id);
    if (known) known.status = status;
    return [{ ...base, type: "subagent.ended", subagentId: id, status, ...(typeof m.summary === "string" && m.summary ? { summary: m.summary } : {}) }];
  }

  private taskEnded(m: Json, base: { threadId: string; turnId: string }, id: string): AgentEvent[] {
    if (this.endedTasks.has(id)) return [];
    this.endedTasks.add(id);
    const known = this.taskInfo.get(id);
    if (known) known.status = m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "stopped";
    const usage = taskUsage(record(m.usage));
    return [{
      ...this.taskBase(base, id),
      type: "task.ended",
      taskId: id,
      status: m.status === "completed" ? "completed" : m.status === "failed" ? "failed" : "stopped",
      ...(typeof m.summary === "string" && m.summary ? { summary: m.summary } : {}),
      ...(typeof m.output_file === "string" && m.output_file ? { outputFile: m.output_file } : {}),
      ...(usage ? { usage } : {}),
    }];
  }

  private itemId(counts: Map<string, Map<string, number>>, messageId: string, type: string): string {
    if (!counts.has(messageId)) counts.set(messageId, new Map());
    const byType = counts.get(messageId)!;
    const index = byType.get(type) ?? 0;
    byType.set(type, index + 1);
    return `${messageId}:${type}:${index}`;
  }
}

/** The file a successful Edit, MultiEdit, Write or NotebookEdit call changed, from its result. */
function fileChange(tool: ToolCall, result: Json | undefined): FileChange | undefined {
  const input = record(tool.input) ?? {};
  const path = result?.filePath ?? result?.notebook_path ?? input.file_path ?? input.notebook_path;
  if (typeof path !== "string") return undefined;
  if (result?.type === "create") {
    const content = typeof result.content === "string" ? result.content : typeof input.content === "string" ? input.content : "";
    const diff = wholeFileDiff("+", content);
    return { path, kind: "add", ...(diff ? { diff } : {}) };
  }
  const diff = Array.isArray(result?.structuredPatch) ? hunksDiff(result.structuredPatch) : "";
  return { path, kind: "update", ...(diff ? { diff } : {}) };
}

/** Stored session messages (a subagent's transcript) as transcript entries. `servers` are the MCP servers known, as for `claudeTool`. */
export function claudeTranscript(messages: ReadonlyArray<{ type: string; message: unknown }>, servers?: Iterable<string>): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const tools = new Map<string, Extract<TranscriptEntry, { kind: "tool" }>>();
  for (const entry of messages) {
    const content = record(entry.message)?.content;
    if (entry.type === "user") {
      if (typeof content === "string") {
        if (content.trim()) entries.push({ kind: "message", role: "user", text: content });
        continue;
      }
      const text = (Array.isArray(content) ? content : []).filter((block: Json) => block?.type === "text").map((block: Json) => block.text).join("\n");
      if (text.trim()) entries.push({ kind: "message", role: "user", text });
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== "tool_result") continue;
        const tool = tools.get(String(block.tool_use_id));
        if (!tool) continue;
        const output = resultText(block.content);
        if (output) tool.output = output;
        if (block.is_error === true) tool.isError = true;
      }
    } else if (entry.type === "assistant") {
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === "text" && block.text?.trim()) entries.push({ kind: "message", role: "assistant", text: block.text });
        else if (block?.type === "thinking" && block.thinking?.trim()) entries.push({ kind: "reasoning", text: block.thinking });
        else if (block?.type === "tool_use") {
          const tool: Extract<TranscriptEntry, { kind: "tool" }> = { kind: "tool", tool: claudeTool(String(block.name), block.input, servers) };
          tools.set(String(block.id), tool);
          entries.push(tool);
        }
      }
    }
  }
  return entries;
}

/** Whether a stored message is a prompt (the start of a turn) rather than tool results or a subagent's. */
export function isPrompt(message: { type: string; message: unknown; parent_tool_use_id?: string | null }): boolean {
  if (message.type !== "user" || message.parent_tool_use_id) return false;
  const content = record(message.message)?.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return !content.some((block: Json) => block?.type === "tool_result") && content.some((block: Json) => block?.type === "text" || block?.type === "image" || block?.type === "document");
}

/**
 * A stored session as turns. A turn starts at each prompt and its ID is the
 * prompt's UUID, which is the turn ID the engine gave it.
 */
export function claudeHistory(messages: ReadonlyArray<{ type: string; uuid: string; message: unknown; parent_tool_use_id?: string | null }>, servers?: Iterable<string>): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let group: typeof messages[number][] = [];
  const flush = () => {
    if (!group.length) return;
    const entries = claudeTranscript(group, servers);
    const answered = entries.some((entry) => entry.kind === "message" && entry.role === "assistant");
    turns.push({ id: group[0]!.uuid, status: answered ? "completed" : "unknown", entries });
    group = [];
  };
  for (const message of messages) {
    if (message.parent_tool_use_id) continue;
    if (isPrompt(message)) flush();
    if (group.length || isPrompt(message)) group.push(message);
  }
  flush();
  return turns;
}
