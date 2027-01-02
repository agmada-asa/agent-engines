/**
 * @file The times a Claude session will start a turn by itself: `ScheduleWakeup`,
 * `/loop` and cron jobs. Claude Code lists them only to a `Stop` hook, which
 * doesn't run after an interrupt, so the tools' own results fill that gap.
 */

import type { PendingWork } from "../types.ts";

type Json = Record<string, any>;

/** How long a one-off stays listed once its time has come: it fires only when Claude is idle. */
const OVERDUE_MS = 60_000;

/** The ID of a wakeup known only from its tool result, which doesn't give one. There is one at a time. */
const UNNAMED = "wakeup";

interface Wakeup {
  description: string;
  due?: number;
  /** A repeating or durable one comes back when the session is resumed. A one-off ends with the process. */
  kept: boolean;
}

/** Claude's scheduled wakeups for one session, as last heard. */
export class ClaudeWakeups {
  private all = new Map<string, Wakeup>();

  /** Claude's own list, whole, as a `Stop` hook gets it. */
  list(crons: unknown): void {
    if (!Array.isArray(crons)) return;
    this.all = new Map(crons.map((cron: Json) => [String(cron.id), {
      description: String(cron.prompt ?? cron.schedule ?? ""),
      // Sent, but not in the SDK's types yet.
      ...(typeof cron.next_fire_at === "number" ? { due: cron.next_fire_at } : {}),
      kept: cron.recurring === true || cron.durable === true,
    }]));
  }

  /** What a scheduling tool's result says it did. Any other tool's is ignored. */
  toolResult(tool: string, input: unknown, result: unknown): void {
    const given = (input ?? {}) as Json;
    const done = (result ?? {}) as Json;
    if (tool === "ScheduleWakeup") {
      this.all.delete(UNNAMED);
      if (!done.stopped && typeof done.scheduledFor === "number") this.all.set(UNNAMED, { description: String(given.prompt ?? given.reason ?? ""), due: done.scheduledFor, kept: false });
    } else if (tool === "CronCreate" && typeof done.id === "string") {
      this.all.set(done.id, {
        description: String(given.prompt ?? given.cron ?? ""),
        ...(typeof done.nextFireAt === "number" ? { due: done.nextFireAt } : {}),
        kept: done.recurring === true || done.durable === true,
      });
    } else if (tool === "CronDelete" && typeof done.id === "string") {
      this.all.delete(done.id);
    }
  }

  /** The process is gone, and its one-offs with it. */
  processEnded(): void {
    for (const [id, wakeup] of [...this.all]) if (!wakeup.kept) this.all.delete(id);
  }

  pending(now = Date.now()): PendingWork[] {
    return [...this.all]
      .filter(([, { kept, due }]) => kept || due === undefined || due > now - OVERDUE_MS)
      .map(([id, { description, due, kept }]) => ({ id, kind: "wakeup", description, ...(due !== undefined ? { due: new Date(due) } : {}), lostOnClose: !kept }));
  }
}
