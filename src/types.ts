import { randomUUID } from "node:crypto";

export type ThreadId = string & { readonly __brand: "ThreadId" };

export const newThreadId = (): ThreadId => randomUUID() as ThreadId;

/** The operator asked for something that cannot be done. The CLI exits with the usage code. */
export class UsageError extends Error {}

export type RunOutcome = "completed" | "failed" | "stopped_at_limit";

export type RunEvent =
  | { type: "run_started"; threadId: ThreadId }
  | { type: "nothing_to_resume"; threadId: ThreadId }
  | { type: "text"; text: string }
  | { type: "command_started"; toolCallId: string; command: string }
  | { type: "command_output"; toolCallId: string; output: string }
  | { type: "eval_started"; toolCallId: string; code: string }
  | { type: "eval_output"; toolCallId: string; output: string }
  | { type: "run_ended"; threadId: ThreadId; outcome: RunOutcome; error?: string };
