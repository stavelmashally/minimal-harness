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

interface Job {
  readonly key: string;
  readonly schema: unknown;
  readonly value: unknown;
  readonly resolve: (result: CheckResult) => void;
}

/**
 * The worker gets one check at a time, and the time limit starts when it gets the check. So a
 * check that waits behind a slow one is not charged for the wait, and ending the thread ends
 * only the check that ran too long.
 */
export class ArgumentChecker {
  private readonly limitMs: number;
  private worker: { thread: Worker; ready: Promise<void> } | undefined;
  private readonly queue: Job[] = [];
  private running: { id: number; job: Job; timer?: NodeJS.Timeout } | undefined;
  private lastId = 0;

  constructor(limitMs: number) {
    this.limitMs = limitMs;
  }

  /** A check that `signal` stops leaves the queue, or ends the thread if it is running. */
  check(key: string, schema: unknown, value: unknown, signal: AbortSignal): Promise<CheckResult> {
    return new Promise((resolve) => {
      const stopped: CheckResult = { kind: "stopped", reason: "The call was stopped." };
      if (signal.aborted) return resolve(stopped);
      const onAbort = () => {
        if (this.running?.job === job && this.worker) {
          return this.stop(this.worker.thread, stopped.reason);
        }
        const index = this.queue.indexOf(job);
        if (index !== -1) this.queue.splice(index, 1);
        job.resolve(stopped);
      };
      const job: Job = {
        key,
        schema,
        value,
        resolve: (result) => {
          signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(job);
      this.next();
    });
  }

  close(): void {
    const reason = "The tool gateway closed.";
    for (const job of this.queue.splice(0)) job.resolve({ kind: "stopped", reason });
    if (this.worker) this.stop(this.worker.thread, reason);
  }

  private next(): void {
    const job = this.running === undefined ? this.queue.shift() : undefined;
    if (job === undefined) return;
    const worker = (this.worker ??= this.start());
    const id = ++this.lastId;
    this.running = { id, job };
    worker.ready.then(
      () => {
        if (this.running?.id !== id) return;
        this.running.timer = setTimeout(
          () =>
            this.stop(worker.thread, `The argument check did not end within ${this.limitMs} ms.`),
          this.limitMs,
        );
        try {
          const { key, schema, value } = job;
          worker.thread.postMessage({ id, key, schema, value } satisfies CheckRequest);
        } catch (error) {
          this.finish(id, { kind: "stopped", reason: String(error) });
        }
      },
      (error: unknown) =>
        this.finish(id, {
          kind: "stopped",
          reason: `The argument check did not start. ${String(error)}`,
        }),
    );
  }

  /** End the running check, then give the worker the next one. */
  private finish(id: number, result: CheckResult): void {
    const running = this.running;
    if (running?.id !== id) return;
    clearTimeout(running.timer);
    this.running = undefined;
    running.job.resolve(result);
    this.next();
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
        const { id, ...result } = message;
        this.finish(id, result);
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

  /** End the thread and the check that runs in it. The next check starts a new thread. */
  private stop(thread: Worker, reason: string): void {
    if (this.worker?.thread !== thread) return;
    this.worker = undefined;
    void thread.terminate();
    if (this.running) this.finish(this.running.id, { kind: "stopped", reason });
  }
}
