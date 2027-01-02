/**
 * @file What a Codex thread has running besides its own turn: its subagents,
 * which are threads of their own, and the commands any of them left in
 * background terminals. Interrupting a turn reaches neither, so Stop ends them
 * from here.
 */

import type { StopScope } from "../types.ts";
import type { CodexClient } from "./client.ts";
import type { CodexNormalizer } from "./normalize.ts";
import type { Thread as CodexThreadRecord } from "./protocol/v2/Thread.ts";
import type { ThreadBackgroundTerminal } from "./protocol/v2/ThreadBackgroundTerminal.ts";
import type { ThreadBackgroundTerminalsListResponse } from "./protocol/v2/ThreadBackgroundTerminalsListResponse.ts";
import type { ThreadListParams } from "./protocol/v2/ThreadListParams.ts";
import type { ThreadListResponse } from "./protocol/v2/ThreadListResponse.ts";
import type { ThreadTurnsListResponse } from "./protocol/v2/ThreadTurnsListResponse.ts";

/** Pages read of any one list. */
const MAX_PAGES = 20;

/** A command in a background terminal, and the thread it belongs to. */
type Terminal = ThreadBackgroundTerminal & { threadId: string };

/** What is running around a thread's turn. */
interface RunningWork {
  subagents: Array<{ id: string; description: string }>;
  terminals: Terminal[];
}

/**
 * Every subagent thread spawned under `threadId`, at any depth, as Codex records them. Short or empty when it
 * can't say. `quick` reads only Codex's database, which has every loaded thread: otherwise Codex goes through
 * its session files too, which takes seconds on a large store.
 */
export async function subagentThreads(client: CodexClient, threadId: string, { archived = false, quick = false } = {}): Promise<CodexThreadRecord[]> {
  const threads: CodexThreadRecord[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params: ThreadListParams = { ancestorThreadId: threadId, archived, limit: 100, ...(quick ? { useStateDbOnly: true } : {}), ...(cursor ? { cursor } : {}) };
    const response: ThreadListResponse | undefined = await client.request<ThreadListResponse>("thread/list", params).catch(() => undefined);
    if (!response) break;
    threads.push(...response.data);
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  return threads;
}

async function terminals(client: CodexClient, threadId: string): Promise<Terminal[]> {
  const found: Terminal[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: ThreadBackgroundTerminalsListResponse = await client.request<ThreadBackgroundTerminalsListResponse>(
      "thread/backgroundTerminals/list", { threadId, ...(cursor ? { cursor } : {}) },
    );
    found.push(...response.data.map((terminal) => ({ ...terminal, threadId })));
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  return found;
}

/** What is running around the normaliser's thread. Rejects when Codex can't list the thread's own terminals. */
export async function runningWork(client: CodexClient, normalizer: CodexNormalizer): Promise<RunningWork> {
  const [own, listed] = await Promise.all([terminals(client, normalizer.threadId), subagentThreads(client, normalizer.threadId, { quick: true })]);
  const records = new Map(listed.map((thread) => [thread.id, thread]));
  // Codex's word comes first. One it hasn't listed yet was only just started.
  const unlisted = [...normalizer.runningSubagents.keys()].filter((id) => !records.has(id));
  const active = [...listed.filter((thread) => thread.status?.type === "active").map((thread) => thread.id), ...unlisted];
  const loaded = [...listed.filter((thread) => thread.status && thread.status.type !== "notLoaded").map((thread) => thread.id), ...unlisted];
  // A subagent that has just gone has nothing to list.
  const theirs = await Promise.all(loaded.map((id) => terminals(client, id).catch(() => [])));
  return {
    subagents: active.map((id) => ({ id, description: normalizer.subagentName(id) ?? (records.get(id)?.name || records.get(id)?.preview || "") })),
    terminals: [...own, ...theirs.flat()],
  };
}

/**
 * Asks Codex to stop a turn. It answers only once the turn has ended, so one that won't stop never gets an
 * answer, and that mustn't end an app-server other threads are using.
 */
export async function interruptRequest(client: CodexClient, threadId: string, turnId: string): Promise<void> {
  await client.request("turn/interrupt", { threadId, turnId }, { keepOpen: () => true });
}

/** Interrupts a subagent's turn, if one is running. */
export async function stopSubagent(client: CodexClient, normalizer: CodexNormalizer, id: string): Promise<void> {
  let turnId = normalizer.runningSubagents.get(id);
  if (!turnId) {
    const newest = await client.request<ThreadTurnsListResponse>("thread/turns/list", { threadId: id, sortDirection: "desc", limit: 1, itemsView: "notLoaded" });
    turnId = newest.data.find((turn) => turn.status === "inProgress")?.id;
  }
  if (turnId) await interruptRequest(client, id, turnId);
}

/** Ends one command in a background terminal. */
export async function stopTerminal(client: CodexClient, terminal: { threadId: string; processId: string }): Promise<void> {
  await client.request("thread/backgroundTerminals/terminate", { threadId: terminal.threadId, processId: terminal.processId });
}

/**
 * Ends what `scope` reaches beyond the turn itself: for `work`, the running subagents with their commands
 * and the commands `turnId` started; for `all`, every one. What has ended meanwhile is no failure.
 */
export async function stopAround(client: CodexClient, normalizer: CodexNormalizer, turnId: string, scope: Exclude<StopScope, "turn">): Promise<void> {
  const work = await runningWork(client, normalizer).catch((): RunningWork => ({
    subagents: [...normalizer.runningSubagents.keys()].map((id) => ({ id, description: "" })),
    terminals: [],
  }));
  const running = new Set(work.subagents.map(({ id }) => id));
  const reached = work.terminals.filter((terminal) => scope === "all" || running.has(terminal.threadId)
    || (terminal.threadId === normalizer.threadId && normalizer.commandTurn(terminal.itemId) === turnId));
  await Promise.allSettled([
    ...[...running].map((id) => stopSubagent(client, normalizer, id)),
    ...reached.map((terminal) => stopTerminal(client, terminal)),
  ]);
}
