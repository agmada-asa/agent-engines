/**
 * @file The parts of a thread's life that are the same on every runtime: what
 * became of each steer, a Stop that always ends, a deadline on opening, and
 * what a change of options would take. The engines supply what only they know.
 */

import { AgentEngineError, RuntimeConnectionError, UnsupportedFeatureError } from "./errors.ts";
import { type TurnHandle, bounded } from "./turn.ts";
import type { ChangePlan, InterruptOptions, PendingWork, Steer, SteerOutcome, StopScope, ThreadOptions } from "./types.ts";

/** Default `InterruptOptions.forceAfterMs`. */
const FORCE_AFTER_MS = 10_000;

/** Default `ThreadOptions.openTimeoutMs`. */
const OPEN_TIMEOUT_MS = 60_000;

/** Longest a Stop waits, once its turn has ended, for the work around the turn to be told. */
export const REACH_LIMIT_MS = 2_000;

/** Longest a shared process has to show it's still responding before a forced stop replaces it. */
const PING_LIMIT_MS = 2_000;

/** Longest a new process waits for the one it replaces to be gone. A stuck one is killed 2 seconds after it's told to end. */
const EXIT_LIMIT_MS = 5_000;

/** Longest delay a timer takes; a longer one would fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

interface LedgerEntry {
  turnId: string;
  state: "sent" | "accepted" | "held";
  settle(outcome: SteerOutcome): void;
  /** Set when the turn ended before the runtime had answered for this steer. */
  rest?: SteerOutcome;
}

/**
 * Every steer of one thread, from being sent to its fate. It owns their events
 * and promises, so a steer is always accounted for, and only once.
 */
export class SteerLedger {
  private readonly entries = new Map<string, LedgerEntry>();

  /** `changed` is told of each step, with the turn it belongs to. */
  constructor(private readonly changed: (steerId: string, status: "accepted" | SteerOutcome, turnId: string) => void) {}

  /** A steer about to be sent. Its receipt can arrive before the runtime's answer to sending it. */
  begin(id: string, turnId: string): Steer {
    let settle!: (outcome: SteerOutcome) => void;
    const outcome = new Promise<SteerOutcome>((resolve) => (settle = resolve));
    this.entries.set(id, { turnId, state: "sent", settle });
    return { id, outcome };
  }

  /** The runtime has taken it. */
  accept(id: string): void {
    const entry = this.entries.get(id);
    if (entry?.state !== "sent") return;
    entry.state = "accepted";
    this.changed(id, "accepted", entry.turnId);
    if (entry.rest) this.end(id, entry.rest);
  }

  /** It wasn't delivered: as if it had never been sent. */
  refuse(id: string): void {
    this.entries.delete(id);
  }

  /** Whether `id` is a steer whose fate isn't settled, held ones included. */
  has(id: unknown): id is string {
    return typeof id === "string" && this.entries.has(id);
  }

  /** A turn's steers that the runtime has taken and the model hasn't read. */
  waiting(turnId: string): string[] {
    return [...this.entries].filter(([, entry]) => entry.turnId === turnId && entry.state === "accepted").map(([id]) => id);
  }

  /** The model was given it, in `turnId` when that isn't the turn that took it. */
  read(id: string, turnId?: string): void {
    this.accept(id);
    this.end(id, "read", turnId);
  }

  /** The runtime kept it and will run it later. */
  hold(id: string): void {
    this.end(id, "held");
  }

  /** It was never read, and won't be. */
  drop(id: string): void {
    this.end(id, "dropped");
  }

  /** The turn is ending: whatever is left of its steers becomes `rest`. */
  endOfTurn(turnId: string, rest: SteerOutcome = "unknown"): void {
    for (const [id, entry] of [...this.entries]) {
      if (entry.turnId !== turnId) continue;
      if (entry.state === "sent") entry.rest = rest;
      else if (entry.state === "accepted") this.end(id, rest);
    }
  }

  /** The runtime's process is gone, and every steer it had taken becomes `rest`, those it was holding too. */
  processEnded(rest: SteerOutcome = "unknown"): void {
    for (const [id, entry] of [...this.entries]) if (entry.state !== "sent") this.end(id, rest);
  }

  /** Steers the runtime is holding, to run later, as pending work. */
  held(): PendingWork[] {
    return [...this.entries].filter(([, entry]) => entry.state === "held")
      .map(([id]) => ({ id, kind: "steer", description: "A message the agent will read next", lostOnClose: true }));
  }

  private end(id: string, outcome: SteerOutcome, turnId?: string): void {
    const entry = this.entries.get(id);
    if (!entry || (outcome === "held" && entry.state === "held")) return;
    // A held one stays known, since the runtime can still run it.
    if (outcome === "held") entry.state = "held";
    else this.entries.delete(id);
    entry.settle(outcome);
    this.changed(id, outcome, turnId ?? entry.turnId);
  }
}

/** One Stop's settings: the call's own, then the thread's, then the defaults. Throws for a scope the runtime can't do. */
export function stopSettings(
  defaults: InterruptOptions | undefined,
  options: InterruptOptions | undefined,
  runtime: { name: string; scopes: readonly StopScope[] },
): Required<InterruptOptions> {
  const forceAfterMs = options?.forceAfterMs ?? defaults?.forceAfterMs ?? FORCE_AFTER_MS;
  const scope = options?.scope ?? defaults?.scope ?? "work";
  if (typeof forceAfterMs !== "number" || Number.isNaN(forceAfterMs) || forceAfterMs < 0) throw new AgentEngineError("interrupt.forceAfterMs must be 0 or more, or Infinity.");
  if (!runtime.scopes.includes(scope)) throw new UnsupportedFeatureError(`stop with scope ${JSON.stringify(scope)}`, runtime.name, `it can do ${runtime.scopes.join(", ")}`);
  return { forceAfterMs: Number.isFinite(forceAfterMs) ? Math.min(forceAfterMs, LONGEST_TIMER_MS) : forceAfterMs, scope };
}

/**
 * Waits for a turn that was asked to stop, and calls `force` if it hasn't ended
 * in time. `asked` settles once the runtime has been told everything; when that
 * fails and there is no time limit, its error is thrown, since nothing else
 * would end the turn.
 */
export async function endWithin(turn: TurnHandle, asked: Promise<unknown>, forceAfterMs: number, force: () => Promise<void>): Promise<void> {
  let failure: unknown;
  const asking = asked.then(() => undefined, (error: unknown) => void (failure = error));
  if (Number.isFinite(forceAfterMs)) {
    await bounded(turn.result, forceAfterMs);
    if (!turn.done) return force();
  } else {
    await Promise.race([turn.result, asking.then(() => (failure === undefined ? turn.result : undefined))]);
    if (!turn.done) throw failure;
  }
  await bounded(asking, REACH_LIMIT_MS);
}

/**
 * Whether a process that won't stop a turn should be left running: only when it
 * still answers and another thread is busy on it. Silence counts as no. When it
 * answers but the busy check isn't done in time, the other threads get the
 * benefit of the doubt.
 */
export async function keepsProcess(busy: Promise<boolean>, answers: Promise<boolean>): Promise<boolean> {
  let free = false;
  let answered = false;
  const asked = [
    busy.then((yes) => {
      free = !yes;
      if (free) throw new Error("no");
    }),
    answers.then((yes) => {
      answered = yes;
      if (!yes) throw new Error("no");
    }),
  ];
  // The first no settles it, without waiting for the other.
  await bounded(Promise.all(asked), PING_LIMIT_MS);
  return answered && !free;
}

/** Waits for a process that was ended to be gone, so its replacement can open what it held. */
export function goneBy(exited: Promise<void>): Promise<void> {
  return bounded(exited, EXIT_LIMIT_MS);
}

/** What a turn that ended on a process left running says, and every later one until the runtime lets go. */
export function stillHeld(runtime: string): string {
  return `${runtime} is still holding a turn that was stopped by force, and other threads are using its process. Turns on this thread fail until it lets go. To carry on now, close the engine and resume the thread on a new one.`;
}

/** A time limit on opening a thread. It can be paused, and started again when the runtime shows it's getting on with it. */
export class OpenDeadline {
  private readonly limitMs: number;
  private readonly passed: Promise<never>;
  private fail!: (error: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private startedAt = 0;
  private leftMs: number;

  constructor(limitMs: number | undefined, private readonly runtime: string) {
    this.limitMs = limitMs ?? OPEN_TIMEOUT_MS;
    if (typeof this.limitMs !== "number" || !(this.limitMs > 0)) throw new AgentEngineError("openTimeoutMs must be more than 0.");
    this.leftMs = this.limitMs;
    this.passed = new Promise<never>((_resolve, reject) => (this.fail = reject));
    this.passed.catch(() => undefined);
  }

  /** `work`'s result, or `RuntimeConnectionError` once the time is up. */
  async race<T>(work: Promise<T>): Promise<T> {
    this.resume();
    try {
      return await this.within(work);
    } finally {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** One step of the work being raced, given up on with the rest of it. */
  within<T>(step: Promise<T>): Promise<T> {
    return Promise.race([step, this.passed]);
  }

  /** Stops the clock, for time that isn't the runtime's. */
  pause(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.leftMs = Math.max(1, this.leftMs - (Date.now() - this.startedAt));
  }

  resume(): void {
    clearTimeout(this.timer);
    this.startedAt = Date.now();
    if (!Number.isFinite(this.leftMs)) return;
    this.timer = setTimeout(
      () => this.fail(new RuntimeConnectionError(`${this.runtime} did not open the thread in ${this.limitMs} ms.`)),
      Math.min(this.leftMs, LONGEST_TIMER_MS),
    );
  }

  /** Gives the whole time again. */
  restart(): void {
    if (!this.timer) return;
    this.leftMs = this.limitMs;
    this.resume();
  }
}

/** Numbers for values compared by identity, the same for as long as the value lives. */
const identities = new WeakMap<object, number>();
let nextIdentity = 0;

/**
 * A key that is equal for equal options: plain values by content, functions and
 * objects such as in-process MCP servers by identity.
 */
export function valueKey(value: unknown): string {
  const identity = (object: object) => {
    if (!identities.has(object)) identities.set(object, nextIdentity++);
    return `#${identities.get(object)}`;
  };
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === "function") return identity(entry);
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const proto = Object.getPrototypeOf(entry);
      if (proto !== Object.prototype && proto !== null) return identity(entry);
      return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
    }
    return entry;
  }) ?? "";
}

/** An option's key, the same for a value that means its default as for none. */
function optionKey(name: string, value: unknown): string {
  if (value === undefined || value === false && name !== "strictModel" || value === true && name === "strictModel") return "";
  if (value && typeof value === "object" && !Object.keys(value).length) return "";
  return valueKey(value);
}

/** The keys of a thread's options when it opened, for `changedOptions`. */
export type OptionKeys = ReadonlyMap<string, string>;

/** Each option's key, taken when a thread opens, so changing the object afterwards isn't missed. */
export function optionKeys(options: ThreadOptions): OptionKeys {
  return new Map(Object.entries(options).map(([name, value]) => [name, optionKey(name, value)]));
}

/** Options that are never a change: they only matter for a new thread, or only to this library. */
const NEVER_A_CHANGE = new Set<string>(["title", "seed", "interrupt", "openTimeoutMs"]);

/** The options that differ between a thread and `next`, apart from those in `except`. */
export function changedOptions(opened: OptionKeys, next: ThreadOptions, except: ReadonlySet<string>): Array<keyof ThreadOptions> {
  const names = new Set([...opened.keys(), ...Object.keys(next)]);
  return ([...names] as Array<keyof ThreadOptions>).filter((name) => !NEVER_A_CHANGE.has(name) && !except.has(name) && optionChanged(opened, next, name));
}

/** Whether one option differs between a thread and `next`. */
export function optionChanged(opened: OptionKeys, next: ThreadOptions, name: keyof ThreadOptions): boolean {
  return (opened.get(name) ?? "") !== optionKey(name, next[name]);
}

const COSTS: ReadonlyArray<ChangePlan["how"]> = ["none", "live", "restart", "reopen", "new-thread", "refused"];

/** The costliest of several changes, and the options that need it. */
export function costliest(changes: ReadonlyArray<readonly [keyof ThreadOptions, ChangePlan["how"]]>): Pick<ChangePlan, "how" | "because"> {
  const how = COSTS[Math.max(0, ...changes.map(([, cost]) => COSTS.indexOf(cost)))]!;
  return { how, because: how === "none" ? [] : changes.filter(([, cost]) => cost === how).map(([name]) => name) };
}
