import type { CallEnd, RecordedCall } from "../tool-gateway/call-records.ts";
import type { Config } from "../config.ts";
import type { RunOutcome } from "../types.ts";

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
}

export interface ModelCall {
  input_refs?: string[];
  input: unknown[];
  attempt: number;
  status: "ok" | "error";
  output: {
    text: string;
    reasoning: unknown;
    tool_calls: { id?: string; name: string; args: Record<string, unknown> }[];
  } | null;
  error: string | null;
  finish_reason: string | null;
  response_id: string | null;
  usage: Usage | null;
  cost:
    | { usd: number; source: "provider" }
    | { usd: number; source: "computed"; price_table_date: string }
    | null;
}

export interface RunStart {
  mode: "new" | "resume";
  trace_id: string | null;
  span_id: string | null;
  model: string;
  system_prompt: string;
  tool_definitions: unknown[];
  system_prompt_ref?: string;
  tool_definitions_ref?: string;
  model_params: Record<string, unknown>;
  config_hash: string;
  git_commit: string | null;
  harness_version: string;
  package_versions: Record<string, string>;
  sandbox_image: string;
  sandbox_image_digest: string | null;
  limits: Config["limits"];
}

export type Action = { tool: "execute"; command: string } | { tool: "eval"; code: string };
export interface Observation {
  output: string;
  exit_code: number | null;
  background: { command_id: string; log_path: string } | null;
  truncated: boolean;
  error: string | null;
}

type Entry<K, S, P> = { kind: K; source: S; payload: P };
export type EventData =
  | Entry<"thread_started", "harness", { schema_version: "trajectory-v1"; task_id?: string }>
  | Entry<"run_started", "harness", RunStart>
  | Entry<
      "sandbox_setup",
      "harness",
      { sandbox_id: string; created: boolean; workspace_reset: boolean }
    >
  | Entry<"user_message", "user", { text: string }>
  | Entry<"compaction", "harness", { removed_refs: string[]; added_refs: string[] }>
  | Entry<"model_call", "agent", ModelCall>
  | Entry<
      "gateway_call",
      "environment",
      {
        call_id: string;
        server: string;
        tool: string;
        arguments: unknown;
        state: CallEnd;
        result?: unknown;
        error?: string;
      }
    >
  | Entry<"action", "agent", Action>
  | Entry<"observation", "environment", Observation>
  | Entry<"action_interrupted", "harness", { tool: Action["tool"]; gateway_calls: RecordedCall[] }>
  | Entry<"final_answer", "agent", { text: string }>
  | Entry<
      "run_ended",
      "harness",
      { outcome: RunOutcome; error: string | null; model_calls: number }
    >;

export type Event = EventData & {
  event_id: string;
  thread_id: string;
  run_id: string | null;
  tool_call_id: string | null;
  started_at: Date;
  ended_at: Date | null;
};
