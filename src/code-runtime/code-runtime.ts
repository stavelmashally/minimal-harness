import { ToolMessage } from "@langchain/core/messages";
import { tool } from "langchain";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import type {
  FromWorker,
  Shape,
  ToWorker,
  WireResult,
  WorkerInit,
} from "./code-runtime-protocol.ts";
import { capturedResult } from "../trajectory/observation.ts";
import { renderEvalResult, type EvalResult } from "./eval-output.ts";

/** Where a host call comes from. A host function may keep it, for example in a record. */
export interface HostContext {
  readonly threadId: string;
  /** The tool call ID of the `eval` call that made the host call. */
  readonly toolCallId: string;
}

/**
 * One async host function. Its argument and result are JSON values. Eval code that passes
 * more than one argument gives the function one array. The signal aborts when the eval call
 * times out or the code runtime stops.
 */
export type HostFunction = (
  args: unknown,
  signal: AbortSignal,
  context: HostContext,
) => Promise<unknown>;

/**
 * Host functions in a tree. Each top-level name becomes a frozen global in the
 * code runtime, frozen at every level, so `{ sandbox: { readFile } }` gives the
 * eval code `sandbox.readFile(...)`.
 */
export interface BindingTree {
  readonly [name: string]: HostFunction | BindingTree;
}

export const EVAL_TOOL_NAME = "eval";

const NO_CONTEXT: HostContext = { threadId: "", toolCallId: "" };

const WORKER_URL = new URL("./code-runtime-worker.ts", import.meta.url);

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_STACK_SIZE_BYTES = 320 * 1024;

const topLevelNamePattern = /^[A-Za-z_$][\w$]*$/;

function shapeOf(tree: BindingTree, path: readonly string[] = []): Shape {
  const shape: Record<string, true | Shape> = {};
  for (const [name, node] of Object.entries(tree)) {
    // Assigning to `shape["__proto__"]` sets the prototype and drops the binding without a sound.
    if (name === "__proto__") throw new Error("A binding cannot be named __proto__.");
    if (path.length === 0 && !topLevelNamePattern.test(name)) {
      throw new Error(`The binding name ${name} is not a valid identifier.`);
    }
    shape[name] = typeof node === "function" ? true : shapeOf(node, [...path, name]);
  }
  return shape;
}

function findFunction(tree: BindingTree, path: readonly string[]): HostFunction {
  let node: HostFunction | BindingTree = tree;
  for (const name of path) {
    if (typeof node === "function" || !Object.hasOwn(node, name)) {
      throw new Error(`${path.join(".")} does not exist.`);
    }
    node = node[name]!;
  }
  if (typeof node !== "function") throw new Error(`${path.join(".")} is not a function.`);
  return node;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function resultOf(result: WireResult): EvalResult {
  return result.kind === "failed" ? { kind: "runtime_lost", reason: result.message } : result;
}

interface Running {
  readonly controller: AbortController;
  readonly context: HostContext;
  readonly resolve: (result: EvalResult) => void;
  readonly timer: NodeJS.Timeout;
}

/** One worker thread and its QuickJS session. When it stops, a new one starts with no variables. */
class EvalWorker {
  alive = true;
  private running: Running | undefined;
  private readonly worker: Worker;
  private readonly started: Promise<void>;
  private readonly bindings: BindingTree;
  private readonly limitSeconds: number;
  private fault: string | undefined;

  constructor(bindings: BindingTree, limitSeconds: number) {
    this.bindings = bindings;
    this.limitSeconds = limitSeconds;
    const init: WorkerInit = {
      shape: shapeOf(bindings),
      memoryLimitBytes: MEMORY_LIMIT_BYTES,
      maxStackSizeBytes: MAX_STACK_SIZE_BYTES,
    };
    // The worker gets no environment variables: the credentials of the harness stay out of its thread.
    this.worker = new Worker(WORKER_URL, {
      workerData: init,
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32 },
    });
    this.worker.unref();
    this.started = new Promise((resolve, reject) => {
      this.worker.on("message", (message: FromWorker) => {
        switch (message.type) {
          case "ready":
            return resolve();
          case "start_failed":
            return reject(new Error(`it did not start. ${message.message}`));
          case "host_call":
            return void this.callHost(message.id, message.path, message.argsJson);
          case "eval_done": {
            const result = resultOf(message.result);
            return result.kind === "runtime_lost" ? this.stop(result) : this.finish(result);
          }
        }
      });
      // V8 cannot read a message that nests too deep, and it drops the message without a reply.
      this.worker.on("messageerror", () => {
        this.finish({
          kind: "threw",
          error: new Error("The result is nested too deep to leave the code runtime."),
        });
      });
      this.worker.on("error", (error: Error) => {
        this.fault = error.message;
      });
      this.worker.on("exit", (code) => {
        const wasAlive = this.alive;
        this.alive = false;
        const reason = this.fault ?? `the worker thread ended with exit code ${code}`;
        reject(new Error(reason));
        if (wasAlive) this.finish({ kind: "runtime_lost", reason });
      });
    });
    // Unhandled until a caller awaits it.
    this.started.catch(() => undefined);
  }

  ready(): Promise<void> {
    return this.started;
  }

  run(code: string, context: HostContext): Promise<EvalResult> {
    return new Promise((resolve) => {
      if (!this.alive) return resolve({ kind: "runtime_lost", reason: "the worker thread ended" });
      const timer = setTimeout(() => {
        this.stop({ kind: "timed_out", limitSeconds: this.limitSeconds });
      }, this.limitSeconds * 1000);
      this.running = { controller: new AbortController(), context, resolve, timer };
      this.post({ type: "eval", code });
    });
  }

  /** End the worker thread. This stops code that no limit inside the VM can stop. */
  stop(result: EvalResult): void {
    this.alive = false;
    this.finish(result);
    void this.worker.terminate();
  }

  private finish(result: EvalResult): void {
    const running = this.running;
    if (!running) return;
    this.running = undefined;
    clearTimeout(running.timer);
    running.controller.abort();
    running.resolve(result);
  }

  private post(message: ToWorker): void {
    try {
      this.worker.postMessage(message);
    } catch {
      // The worker has ended. Its exit event ends the eval call that waits.
    }
  }

  private async callHost(id: number, path: readonly string[], argsJson: string): Promise<void> {
    const running = this.running;
    const signal = running?.controller.signal;
    try {
      if (!running || !signal) throw new Error("No eval call is running.");
      const result = await findFunction(this.bindings, path)(
        JSON.parse(argsJson),
        signal,
        running.context,
      );
      const json = JSON.stringify(result ?? null) ?? "null";
      if (!signal.aborted) this.post({ type: "host_reply", id, ok: true, json });
    } catch (error) {
      if (!signal?.aborted)
        this.post({ type: "host_reply", id, ok: false, message: reasonOf(error) });
    }
  }
}

export class CodeRuntime {
  private readonly limitSeconds: number;
  private readonly bindings: BindingTree;
  private worker: EvalWorker | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(options: { limitSeconds: number; bindings?: BindingTree }) {
    this.limitSeconds = options.limitSeconds;
    this.bindings = options.bindings ?? {};
    shapeOf(this.bindings);
  }

  /** The `eval` tool for the agent. */
  readonly evalTool = tool(
    async ({ code }, config) => {
      const toolCallId = config.toolCall?.id ?? "";
      const threadId = String(config.configurable?.thread_id ?? "");
      const result = await this.run(code, { threadId, toolCallId });
      const { text, isError } = renderEvalResult(result);
      const observation = capturedResult.getStore();
      if (observation) {
        observation.output = renderEvalResult(result, Infinity).text;
        observation.truncated = observation.output !== text;
      }
      return new ToolMessage({
        content: text,
        name: EVAL_TOOL_NAME,
        tool_call_id: toolCallId,
        status: isError ? "error" : "success",
      });
    },
    {
      name: EVAL_TOOL_NAME,
      description:
        "Run JavaScript in an isolated code runtime. Top-level await works. " +
        "Only the value of the last expression, or the value that the code returns, comes back. " +
        "Variables last for the whole run, unless the code runtime stops. " +
        "The code has no network or environment. It reaches files only through the sandbox binding.",
      schema: z.object({ code: z.string().describe("The JavaScript to run.") }),
    },
  );

  /** Run code. Calls run one at a time, in call order. The promise never rejects. */
  run(code: string, context: HostContext = NO_CONTEXT): Promise<EvalResult> {
    const result = this.queue.then(() => this.runNow(code, context));
    this.queue = result;
    return result;
  }

  /** Stop the code runtime. The variables of the run are gone. */
  dispose(): void {
    this.disposed = true;
    this.worker?.stop({ kind: "runtime_lost", reason: "the harness shut it down" });
  }

  private async runNow(code: string, context: HostContext): Promise<EvalResult> {
    if (this.disposed) return { kind: "runtime_lost", reason: "the harness shut it down" };
    try {
      if (!this.worker?.alive) {
        this.worker = new EvalWorker(this.bindings, this.limitSeconds);
        await this.worker.ready();
      }
      return await this.worker.run(code, context);
    } catch (error) {
      this.worker?.stop({ kind: "runtime_lost", reason: reasonOf(error) });
      return { kind: "runtime_lost", reason: reasonOf(error) };
    }
  }
}
