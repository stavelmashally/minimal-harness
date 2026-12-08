/** The shape of a binding tree: `true` marks a host function. The worker builds the globals from it. */
export interface Shape {
  readonly [name: string]: true | Shape;
}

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
  | { type: "host_call"; id: number; path: readonly string[]; args: unknown }
  | { type: "eval_done"; result: WireResult };
