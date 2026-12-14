# Spec: Trajectory, version 1

Vocabulary: see `GLOSSARY.md`. Decision: ADR 0005. Research: `docs/research/eval-trajectories.md`.

## Problem Statement

The operator wants to build an eval dataset for this agent: a set of tasks, each with a check that tells if the agent did the task. Before the eval system exists, the harness must record each task attempt in a form that a grader can read.

- The OTel trace can lose spans, cuts long values, and has no content by default. A grader cannot trust it.
- The checkpoint has no timing, no cost, no gateway calls and no retries, and summarization replaces old messages.
- The operator cannot get the cost and the latency of one task from the harness.
- Nothing records the state of the sandbox when the agent stops, and `end` destroys it.

## Solution

The harness records a **trajectory** for each thread: an append-only list of events in Postgres. Each event is one thing that happened: a user message, a model call, an action of the agent, an observation from the environment, a gateway tool call, a run boundary. Events have full content, timestamps, and for model calls the token use and the cost.

A new CLI command exports the trajectory of a thread to a folder: the events as JSONL, the same data as ATIF v1.8, the task summary with cost and latency, and the final state of the workspace.

Grading, datasets and an eval runner are not in this spec. This spec gives them their input.

## Terms

These terms are added to `GLOSSARY.md` when this spec is accepted.

- **Trajectory**: the ordered, append-only events of one thread.
- **Event**: one record of the trajectory. It has a kind, a source and timestamps.
- **Action**: an event in which the agent asks for an execute or eval call. It is written with the intent record.
- **Observation**: the event that holds the result of an action. It links to the action by the tool call ID.
- **Task Summary**: the cost, latency and counts of a trajectory. It is calculated from the events and never stored.
- **Final State**: the workspace data that the export copies from the sandbox.

## User Stories

### Record

1. As an eval author, I want every model call, action, observation and gateway call of a thread recorded in order, so that a grader sees the full attempt.
2. As an eval author, I want full content with no length limit, so that a grader sees the same text that the model saw.
3. As an eval author, I want the exact input messages of each model call, so that I can see what the model knew at each step, also after summarization.
4. As an eval author, I want a record of each summarization of the context, so that I know when the model lost old messages.
5. As an eval author, I want each model-call attempt recorded, including the failed attempts, so that retries are visible in cost and latency.
6. As an eval author, I want an interrupted action recorded as interrupted, so that a grader knows its result is unknown.
7. As an eval author, I want the gateway tool calls of an eval call recorded under that eval call, with arguments, result and state, so that a grader can check the external side effects.
8. As an eval author, I want each run to record the model, the config, the git commit, the harness version and the sandbox image, so that I know what produced the attempt.
9. As an eval author, I want to attach a task ID to a thread when I start it, so that an attempt links to its dataset item.
10. As an operator, I want no harness secret in the trajectory, so that I can share an export.
11. As an operator, I want the run to stop with an error when an event cannot be written, so that a trajectory never has silent gaps.

### Cost and latency

12. As an eval author, I want the cost in USD of each model call, so that I can measure the cost of a task.
13. As an eval author, I want to know if a cost came from the provider or from a price table, so that I know how far to trust it.
14. As an eval author, I want the token counts (input, output, cached, reasoning) beside each cost, so that I can calculate the cost again when prices change.
15. As an eval author, I want the start and end time of each model call, action and gateway call, so that I can measure where the time went.
16. As an eval author, I want the working time of a task separate from its wall time, so that the time between a crash and a resume does not count as agent time.
17. As an eval author, I want the sandbox setup time separate from the agent time, so that a slow image pull does not count as agent latency.
18. As an eval author, I want a task summary with the totals for cost, latency, tokens and counts, so that I do not add them up myself.

### Export

19. As an eval author, I want to export a thread to a folder, so that a grader or another tool can read it without Postgres.
20. As an eval author, I want the export in ATIF v1.8, so that Harbor, Phoenix and similar tools can read it.
21. As an eval author, I want the export to copy the workspace and list its files with hashes, so that a grader can check the final state after the sandbox is gone.
22. As an eval author, I want an export to give the same files each time for the same trajectory, so that exports can be compared.

## Implementation Decisions

### Event model

One table, insert only:

```sql
create table trajectory_events (
  event_id     bigint generated always as identity primary key,
  thread_id    text not null,
  run_id       uuid,             -- null for thread-level events
  kind         text not null,
  source       text not null check (source in ('user', 'agent', 'environment', 'harness')),
  tool_call_id text,             -- links action, observation, gateway_call and action_interrupted
  started_at   timestamptz not null,
  ended_at     timestamptz,      -- set for events that take time
  payload      jsonb not null
);
create index on trajectory_events (thread_id, event_id);
```

- The order of a trajectory is `event_id`. One thread has at most one run at a time (run lock), so the order of the events of a thread is the order in which they happened.
- No `update` and no `delete` ever runs on this table. `end <thread>` does not delete the trajectory.
- `payload` has the fields of the kind. The TypeScript type of each kind is a discriminated union in a new `trajectory` module.

Event kinds:

| kind | source | Written when | payload |
|---|---|---|---|
| `thread_started` | harness | First run of a thread | `task_id` (optional), `schema_version` |
| `run_started` | harness | Start of each run | `mode` (`new` or `resume`), `trace_id`, `span_id`, `model`, `model_params`, `config_hash`, `git_commit`, `harness_version`, `package_versions`, `sandbox_image`, `sandbox_image_digest`, `system_prompt_ref`, `tool_definitions_ref`, `limits` |
| `sandbox_setup` | harness | The harness creates or connects the sandbox | `sandbox_id`, `created` (true or false), `workspace_reset` |
| `user_message` | user | A run starts with a prompt | `text` |
| `model_call` | agent | A model-call attempt ends | `attempt`, `status` (`ok` or `error`), `input_refs`, `output` (text, reasoning, tool calls), `finish_reason`, `response_id`, `usage`, `cost` |
| `compaction` | harness | The input of a model call does not start with the input of the last model call | `removed_refs`, `added_refs` |
| `action` | agent | With the intent record, before the tool runs | `tool` (`execute` or `eval`), `command` or `code` |
| `gateway_call` | environment | A gateway call ends | `call_id`, `server`, `tool`, `arguments`, `state` (`succeeded`, `failed`, `unknown`), `result` or `error` |
| `observation` | environment | The tool returns | `output`, `exit_code` (execute), `background` (`command_id`, `log_path`) or null, `truncated`, `error` |
| `action_interrupted` | harness | On resume, for an intent with no result | `tool`, `gateway_calls` (as `interruptedEvalError` lists them) |
| `final_answer` | agent | The last model call of a run has no tool calls | `text` |
| `run_ended` | harness | End of each run | `outcome` (`completed`, `failed`, `stopped_at_limit`), `error`, `model_calls` |

### Content and size

- Content is not cut.
- A string value over 64 KiB goes to a `trajectory_blobs` table (`sha256` primary key, `bytes`, `media_type`). The event holds `{ "$blob": "<sha256>" }` in its place. A blob is written before the event that refers to it.
- `input_refs` of a `model_call` is the list of the SHA-256 hashes of the input messages, each message stored one time as a blob. The full prompt of every call is exact, and the storage grows with the number of new messages, not with the number of calls. Inspect AI uses the same deduplication.
- The system prompt and the tool definitions are blobs too, referred to from `run_started`.

### Compaction

The recorder does not depend on the internals of the Deep Agents summarization middleware. It compares the `input_refs` of a model call with the `input_refs` of the last model call of the thread. If the new list does not start with the old list, it writes a `compaction` event before the `model_call`.

### Secrets

Before a write, the recorder replaces every exact match of a known secret value with `[REDACTED:<name>]`. The known values are the model API key, the OpenSandbox API key, the Postgres password and every gateway credential from the configuration. A value shorter than 8 characters is not matched, so that short common strings are not replaced.

### Where events come from

- **Model calls**: a second LangChain callback handler, beside `GenAiCallbackHandler`. It uses `handleChatModelStart` (input, start time) and `handleLLMEnd` / `handleLLMError` (output, usage, cost, end time). Each attempt of `modelRetryMiddleware` is a separate model call with its own `attempt` number.
- **action**: the interruption guard. It writes the `action` event in the same transaction as the intent record, so that an action exists exactly when an intent exists.
- **observation**: the interruption guard, when the wrapped tool call returns or throws.
- **action_interrupted**: the interruption guard, when it gives the interrupted error on resume.
- **gateway_call**: the tool gateway, when it writes the end state of a call record.
- **run_started, run_ended, sandbox_setup, user_message, thread_started, final_answer**: the thread runner.
- The `RunEvent` feed of the CLI stays as it is. It is a live view for the operator, not a record.

### Cost

- The cost of a model call comes from the `usage.cost` field of the OpenRouter response, in USD. `cost.source` is `provider`.
- If the response has no cost, the recorder calculates it from the token counts and a price table in the configuration. `cost.source` is `computed`, and `cost.price_table_date` gives the date of the prices.
- If neither is possible, `cost` is null. A task summary with a null cost says how many model calls have no cost. The total is `null` if any call has no cost. The subtotals include the known charges.
- A failed attempt has the cost that the provider reports for it, or null.
- `usage` has `input_tokens`, `output_tokens`, `cached_input_tokens`, `cache_write_tokens` and `reasoning_tokens`, as the provider gives them.
- The cost of graders is not part of a trajectory.

### Latency

The task summary uses event timestamps. Within each category, it counts overlapping intervals once.

| Value | Definition |
|---|---|
| `wall_ms` | From `thread_started` to the last `run_ended` |
| `working_ms` | Sum over runs of `run_ended − run_started` |
| `setup_ms` | Sum of the `sandbox_setup` durations. It is part of `working_ms`, and it is reported separately. |
| `model_ms` | Sum of the `model_call` durations, all attempts |
| `execute_ms` / `eval_ms` | Sum of `observation.ended_at − action.started_at` for each tool |
| `gateway_ms` | Time with at least one gateway call in progress inside its parent eval interval. |
| `harness_ms` | Working time outside the combined setup, model, execute and eval intervals |

- A background command counts only for the time that execute waited. The time that the agent spends to wait for it again with the command helper is in later execute actions.
- An action with no observation counts from its start to the end of its run. After a crash, the last saved event gives the last known time of that run. The gap before a resume does not count as working time.

### Task summary

The task summary is a pure function of the events. It is never stored, so a change to a definition applies to old trajectories too.

```json
{
  "schema_version": "trajectory-v1",
  "thread_id": "…",
  "task_id": "fix-failing-test",
  "runs": 1,
  "last_outcome": "completed",
  "latency_ms": { "wall": 0, "working": 0, "setup": 0, "model": 0, "execute": 0, "eval": 0, "gateway": 0, "harness": 0 },
  "cost_usd": { "total": 0.0, "provider": 0.0, "computed": 0.0, "model_calls_without_cost": 0 },
  "tokens": { "input": 0, "output": 0, "cached_input": 0, "cache_write": 0, "reasoning": 0 },
  "counts": { "model_calls": 0, "failed_model_calls": 0, "execute": 0, "eval": 0, "gateway_calls": 0, "interrupted_actions": 0, "compactions": 0 }
}
```

### CLI

- `run "<prompt>" --task <id>`: writes `task_id` into `thread_started`. The option is accepted only for a new thread.
- `export <thread> [--out <dir>]`: writes the export folder. The sandbox must still exist for the final state. If it does not exist, the export writes the trajectory files and a `final/MISSING` note, and it exits with a non-zero code.
- An export runs only when the thread has no run in progress.

### Export folder

```
<out>/<thread_id>/
  summary.json          the task summary
  events.jsonl          one event for each line, in order, with blobs inlined
  trajectory.json       ATIF v1.8
  final/
    workspace.tar.gz    the full /workspace
    files.tsv           path, size, sha256 for each file in /workspace
```

- `events.jsonl` and `summary.json` have sorted keys and no time of export, so that the same trajectory gives the same bytes.
- ATIF mapping: one step for each `user_message`, `model_call` and `final_answer`. The tool calls of a model call and their observations go into that step. Gateway calls go into the step `extra`. `cost.usd` goes into `metrics.cost_usd`. The task summary totals go into `final_metrics`. For a thread with several runs, `runs/1.json` starts the sequence. Each run file links to the next file with `continued_trajectory_ref`. The main file contains the full thread.
- The diff against the original workspace is the job of the task, not of the export. The task knows its starting state.

### Verification before the build

The results are in [Platform facts](../research/platform-facts.md#trajectory-callbacks). Repeat these checks after a change to the model adapter or retry middleware.

1. **Cost reaches the callback.** `@langchain/openrouter` 0.4.26 keeps the raw `usage` in `llmOutput.tokenUsage` for a call that does not stream (`chat_models/index.js:294`). For a streamed call it keeps only the converted token counts (`chat_models/index.js:359`), and the cost is lost. Find which path the agent uses, and check with one real call that `usage.cost` arrives. If it does not, request it from OpenRouter (the `usage` request parameter) or call the generation endpoint with the response ID.
2. **Callback order under retry.** Check that `modelRetryMiddleware` gives one `handleChatModelStart` and one `handleLLMEnd` or `handleLLMError` for each attempt.

## Testing Decisions

The seam stays the CLI, as in `minimal-harness-v1.md`, with the scripted model and the test MCP server. Tests read the export folder, not the table.

- **Order and links**: a scripted run with execute, eval and one gateway call gives the expected kinds in the expected order, and every observation and gateway call has the tool call ID of its action.
- **Full content**: an output of 1 MB comes back whole in `events.jsonl`.
- **Kill tests**: after `kill -9` during a command and a resume, the export has `action`, then `action_interrupted`, then a second `run_started`, and no observation for that action.
- **Retries**: a scripted model that fails one time gives two `model_call` events, the first with `status: error`.
- **Compaction**: a script that makes summarization run gives a `compaction` event.
- **Cost**: the scripted model reports a fixed `usage.cost`. The summary total is the sum. A model call with no cost and no price gives `model_calls_without_cost: 1`.
- **Latency**: the summary values are not negative, `gateway_ms ≤ eval_ms`, and `working_ms ≤ wall_ms`.
- **Secrets**: a gateway token and the model key do not appear anywhere in the export folder.
- **Determinism**: two exports of the same thread give the same `events.jsonl` and `summary.json`.
- **ATIF**: `trajectory.json` passes the Harbor ATIF v1.8 validator, if one is available for Node or as a container.
- **Write failure**: when the trajectory table cannot be written, the run ends as `failed` with a clear error.

## Out of Scope

- Datasets, tasks, verifiers, graders, scores and an eval runner.
- Agent comparisons.
- A trajectory viewer.
- Sending trajectories to Langfuse, Phoenix or another platform.
- Replay of a trajectory against the model.
- Sandbox compute cost in USD. The summary has no sandbox cost.
- Changes to the OTel telemetry, except that `run_started` stores the trace ID.
- Retention and deletion of old trajectories.
