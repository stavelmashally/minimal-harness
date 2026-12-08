import { Worker } from "node:worker_threads";

/**
 * Checks the arguments of a gateway tool call against the input schema of the tool. The
 * schema comes from the tool server and the arguments from eval code, so neither is trusted:
 * a schema `pattern` can backtrack for hours. The check runs in a worker thread, and the
 * host ends that thread at the time limit, so a check never holds the harness process.
 */

const WORKER_URL = new URL("./argument-check-worker.ts", import.meta.url);

export interface CheckRequest {
  readonly id: number;
  /** One key for each schema. The worker compiles a schema once for each key. */
  readonly key: string;
  readonly schema: unknown;
  readonly value: unknown;
}

export type CheckResult =
  | { readonly kind: "valid" }
  | { readonly kind: "invalid"; readonly problem: string }
  /** The schema cannot be compiled. */
  | { readonly kind: "uncheckable" }
  /** The check did not end within the limit, or the worker thread ended. */
  | { readonly kind: "stopped"; readonly reason: string };

export type CheckReply = { readonly id: number } & CheckResult;

export class ArgumentChecker {
  private readonly limitMs: number;
  private worker: { thread: Worker; ready: Promise<void> } | undefined;
  private readonly pending = new Map<number, (result: CheckResult) => void>();
  private lastId = 0;

  constructor(limitMs: number) {
    this.limitMs = limitMs;
  }

  async check(key: string, schema: unknown, value: unknown): Promise<CheckResult> {
    const worker = (this.worker ??= this.start());
    try {
      await worker.ready;
    } catch (error) {
      return { kind: "stopped", reason: `The argument check did not start. ${String(error)}` };
    }
    const id = ++this.lastId;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.stop(worker.thread, `The argument check did not end within ${this.limitMs} ms.`),
        this.limitMs,
      );
      this.pending.set(id, (result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(result);
      });
      try {
        worker.thread.postMessage({ id, key, schema, value } satisfies CheckRequest);
      } catch (error) {
        this.pending.get(id)?.({ kind: "stopped", reason: String(error) });
      }
    });
  }

  close(): void {
    if (this.worker) this.stop(this.worker.thread, "The tool gateway closed.");
  }

  private start(): { thread: Worker; ready: Promise<void> } {
    // No environment: the tokens stay out of this thread too.
    const thread = new Worker(WORKER_URL, {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    thread.unref();
    const ready = new Promise<void>((resolve, reject) => {
      thread.on("message", (message: "ready" | CheckReply) => {
        if (message === "ready") return resolve();
        this.pending.get(message.id)?.(message);
      });
      thread.on("error", (error: Error) =>
        this.stop(thread, `The argument check failed. ${error.message}`),
      );
      thread.on("exit", (code) => {
        reject(new Error(`the worker thread ended with exit code ${code}`));
        this.stop(thread, "The argument check stopped.");
      });
    });
    ready.catch(() => undefined);
    return { thread, ready };
  }

  /** End the thread and every check in it. The next check starts a new thread. */
  private stop(thread: Worker, reason: string): void {
    if (this.worker?.thread !== thread) return;
    this.worker = undefined;
    void thread.terminate();
    for (const finish of this.pending.values()) finish({ kind: "stopped", reason });
  }
}
