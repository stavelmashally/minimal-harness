/** The shape of a binding tree: `true` marks a host function. The worker builds the globals from it. */
export interface Shape {
  readonly [name: string]: true | Shape;
}

/**
 * One eval call can make this many host calls, in total over all bindings. The next call
 * fails in the eval code with a clear error. The default of `@langchain/quickjs` is 256, too
 * low for a loop over a few hundred items. A runaway loop still ends at this limit and at
 * the time limit.
 */
export const MAX_HOST_CALLS_PER_EVAL = 1000;

export interface WorkerInit {
  readonly shape: Shape;
  readonly memoryLimitBytes: number;
  readonly maxStackSizeBytes: number;
}

/** What one eval call ends with, as the worker reports it. */
export type WireResult =
  | { kind: "returned"; value: unknown }
  | { kind: "threw"; error: unknown }
  | { kind: "failed"; message: string };

export type ToWorker =
  | { type: "eval"; code: string }
  | { type: "host_reply"; id: number; ok: true; json: string }
  | { type: "host_reply"; id: number; ok: false; message: string };

export type FromWorker =
  | { type: "ready" }
  | { type: "start_failed"; message: string }
  // The arguments travel as JSON text. A value nested too deep for V8 to read back would
  // otherwise drop the whole message and leave the eval call waiting for a reply.
  | { type: "host_call"; id: number; path: readonly string[]; argsJson: string }
  | { type: "eval_done"; result: WireResult };
