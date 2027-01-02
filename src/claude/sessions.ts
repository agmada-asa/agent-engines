/**
 * @file Claude's saved sessions in a config folder other than this process's.
 *
 * The SDK's session functions find the folder in `process.env.CLAUDE_CONFIG_DIR`
 * and take no other. Setting that here would race with every other engine in the
 * process, so they run in a worker thread, which has an environment of its own.
 * The worker starts on the first call, stays for the next ones, and stops once
 * it has had nothing to do for a while.
 */

import { Worker } from "node:worker_threads";
import type * as sdkModule from "@anthropic-ai/claude-agent-sdk";
import { AgentEngineError } from "../errors.ts";

/** The SDK functions that read or change saved sessions and settings, rather than run Claude. */
export type ClaudeSessionCalls = Pick<
  typeof sdkModule,
  "deleteSession" | "getSubagentMessages" | "getSessionInfo" | "getSessionMessages" | "forkSession" | "listSessions" | "renameSession" | "resolveSettings" | "archiveSession" | "unarchiveSession"
>;

/** How long an idle worker is kept for the next call. */
const IDLE_MS = 60_000;

/**
 * The worker's whole program. It's source text rather than a file, so it runs the
 * same from `src`, from `dist` and from an app that bundles this library. The SDK
 * it loads has to be installed, not bundled.
 */
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const sdk = import(workerData.sdk);
sdk.catch(() => undefined);
parentPort.on("message", async ({ id, name, args }) => {
  try {
    parentPort.postMessage({ id, value: await (await sdk)[name](...args) });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
`;

/** Where the SDK is, for the worker to import. */
function sdkLocation(): string {
  try {
    return import.meta.resolve("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    throw new AgentEngineError(
      "Claude sessions in another config folder are read in a worker, which needs @anthropic-ai/claude-agent-sdk installed beside the app. If you bundle the app, leave that package out of the bundle.",
      { cause: error },
    );
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** The SDK's session functions, run against the config folder in `env.CLAUDE_CONFIG_DIR`. */
export class ClaudeSessionWorker {
  private worker?: Worker;
  private idle?: ReturnType<typeof setTimeout>;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  readonly calls: ClaudeSessionCalls;

  constructor(private readonly env: Readonly<Record<string, string>>) {
    const call = (name: keyof ClaudeSessionCalls) => (...args: unknown[]) => this.call(name, args);
    this.calls = {
      deleteSession: call("deleteSession"),
      getSubagentMessages: call("getSubagentMessages"),
      getSessionInfo: call("getSessionInfo"),
      getSessionMessages: call("getSessionMessages"),
      forkSession: call("forkSession"),
      listSessions: call("listSessions"),
      renameSession: call("renameSession"),
      resolveSettings: call("resolveSettings"),
      archiveSession: call("archiveSession"),
      unarchiveSession: call("unarchiveSession"),
    } as ClaudeSessionCalls;
  }

  /** Stops the worker. A later call starts another. */
  close(): void {
    this.stopped(this.worker, new AgentEngineError("The engine closed before Claude's sessions were read."));
  }

  private call(name: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const worker = this.start();
      const id = this.nextId++;
      clearTimeout(this.idle);
      this.pending.set(id, { resolve, reject });
      // Only a call in progress keeps the app's process alive.
      worker.ref();
      worker.postMessage({ id, name, args });
    });
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    // The app's own Node flags are for its main thread, and some are refused in a worker.
    const { NODE_OPTIONS: _flags, ...env } = this.env;
    const worker = new Worker(WORKER, { eval: true, env, execArgv: [], workerData: { sdk: sdkLocation() } });
    worker.on("message", ({ id, value, error }: { id: number; value?: unknown; error?: string }) => {
      const pending = this.pending.get(id);
      this.pending.delete(id);
      if (!this.pending.size) this.rest(worker);
      if (error !== undefined) pending?.reject(new AgentEngineError(error));
      else pending?.resolve(value);
    });
    worker.on("error", (error) => this.stopped(worker, error instanceof Error ? error : new AgentEngineError(String(error))));
    worker.on("exit", () => this.stopped(worker, new AgentEngineError("The worker reading Claude's sessions stopped.")));
    this.worker = worker;
    return worker;
  }

  /** Lets the app exit while the worker waits, and stops it once it has waited long enough. */
  private rest(worker: Worker): void {
    worker.unref();
    this.idle = setTimeout(() => this.stopped(worker), IDLE_MS);
    this.idle.unref?.();
  }

  private stopped(worker: Worker | undefined, error?: Error): void {
    if (!worker || this.worker !== worker) return;
    this.worker = undefined;
    clearTimeout(this.idle);
    void worker.terminate();
    for (const pending of this.pending.values()) pending.reject(error ?? new AgentEngineError("The worker reading Claude's sessions stopped."));
    this.pending.clear();
  }
}
