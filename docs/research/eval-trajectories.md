# Trajectories, traces and audit logs for the eval system

Date: 2026-12-13. Method: I read official docs, specs, READMEs, papers by the authors and the source of this repository. I did not run code. Each fact has a label and a source number in brackets. The sources list is at the end.

- **docs**: I read the official docs, spec or README only.
- **read source**: I read source code (in this repository, or a spec file in its repository).
- **paper**: I read a paper by the authors.
- **not verified**: I could not confirm it from a primary source.

Some pages were long, and the fetch tool gave a summary of the end of the page and not the full text. Such facts have the note "(summary)". Release pages on GitHub show a day and a month, not a year. When the year is not on the page, I write "Dec (2026 assumed)".

## 1. Summary

1. No standard trajectory format for evals exists. OTel GenAI semantic conventions are the standard for traces, but they are v0.1.0 and in **Development** status [O1][O2].
2. All the large eval platforms use the same model: a **trace** of nested spans, a **dataset** of items, an **experiment** that runs one agent version over the dataset, and **scores** that attach to a trace or a span [L1–L4][S1–S4][P1][M1].
3. All the agent benchmarks score the **outcome** (tests pass, database state, reward file). They keep the trajectory for diagnosis and for human review, not as the main score [B1–B8][A1].
4. Anthropic says: grade the outcome, and read the transcripts. Do not check that the agent followed exact steps. Use many trials for each task and report pass@k or pass^k [A1].
5. An OTel trace is lossy by design. The exporter can drop spans, the harness cuts each attribute at 16,384 characters, and Jaeger keeps traces in memory [R1][J1]. A trace is not a safe source of truth for scores.
6. The current telemetry is good for observation. It follows OTel GenAI v0.1.0 and joins to `gateway_calls` [R1][R2]. For evals it does not have: the agent variant, the task and trial IDs, the cost, the response ID, reasoning tokens, tool definitions, compaction events, the config and code versions, and the sandbox end state.

**Recommendation.** Use option 1, then add option 2 when human review starts.

1. **Own append-only trial record (recommended).** The eval runner writes one record for each trial into Postgres, as insert-only rows. It also exports the record as a JSON file in the Harbor ATIF v1.8 shape. A second LangChain callback handler, next to the OTel handler, writes it with full content. The outcome grader result and all scores go into the same record. OTel stays as it is, for live debugging.
2. **Also export to a self-hosted Langfuse** through OTLP, for a UI, human annotation, LLM-as-judge and dataset runs. Langfuse is MIT outside `ee/`, it ingests OTLP over HTTP, and it maps `gen_ai.*` attributes [L1][L4][L6].
3. **Inspect AI as the eval runner (not now).** It has the best eval log format (epochs, reducers such as `pass_k`, git revision, attachments). But the harness is TypeScript with its own sandbox and model router. It would run only through the sandbox agent bridge, which is a large integration [I1–I4].

Do not use LangSmith (self-hosting is Enterprise only, and ADR 0001 rules it out), Braintrust or W&B Weave (hosted first, no clear self-hosted path) [L11][S1][S3].

## 2. Standards

### 2.1 OpenTelemetry GenAI semantic conventions

Status and version:

- The conventions moved to a separate repository, `open-telemetry/semantic-conventions-genai`. The latest release is **v0.1.0** (2026-11-21), "First standalone release of the GenAI semantic conventions". It depends on semantic-conventions v1.45.0. **docs** [O1][R3]
- Each doc page has "Status: Development". No part is stable. The README gives the schema URL as "TODO". **docs** [O1][O2]
- Breaking changes in v0.1.0: `invoke_workflow` merged into the internal `invoke_agent` span. `gen_ai.workflow.name` became `gen_ai.agent.name`. `gen_ai.agent.id` and `gen_ai.agent.version` were removed from the internal `invoke_agent` span. **docs** [O1]

Agent spans [O2] (**docs**):

| Span | Operation | Kind | Key attributes |
| --- | --- | --- | --- |
| Create agent | `create_agent` | CLIENT | `gen_ai.provider.name`, `gen_ai.agent.id`, `gen_ai.agent.name`, `gen_ai.agent.version`, `gen_ai.system_instructions` (opt-in) |
| Invoke agent, in process | `invoke_agent`, `invoke_workflow` or `invoke_{framework_entrypoint}` | INTERNAL | `gen_ai.agent.name` (Conditionally Required), `gen_ai.agent.invocation.root` (only `true`), `gen_ai.conversation.id`, `gen_ai.data_source.id`, `gen_ai.output.type`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons` (Recommended) |
| Invoke agent, remote | `invoke_agent` | CLIENT | In `client-invoke-agent.md`. I did not read it. |
| Plan | `plan` | INTERNAL | (summary) |
| Execute tool | `execute_tool` | INTERNAL | `gen_ai.tool.name` (Required), `gen_ai.tool.call.id`, `gen_ai.tool.type` (`function`, `extension`, `datastore`), `gen_ai.tool.description`, `error.type`, opt-in `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` |

- `gen_ai.conversation.id` is set only when a real identifier exists. There is no fallback to a UUID or to the trace ID. **docs** [O2]
- `execute_tool` has refinements for agent-as-tool, load skill, read skill resource and command execution. **docs** [O2] (I did not read the command execution refinement.)
- Token attributes: `gen_ai.usage.input_tokens` (includes cached tokens), `gen_ai.usage.output_tokens` (includes reasoning tokens), `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens`, `gen_ai.usage.reasoning.output_tokens`. **docs** [O3]
- **No cost attribute** exists. I found no `gen_ai.usage.cost`. **docs** [O2][O3]

Events [O4][O5] (**docs**):

- `gen_ai.evaluation.result` is the only event in the events doc. Attributes: `gen_ai.evaluation.name` (Required), `gen_ai.evaluation.score.value` (double) and `gen_ai.evaluation.score.label` (Conditionally Required), `gen_ai.evaluation.explanation`, `gen_ai.response.id`, `error.type`. Parent the event to the span that it evaluates. When no span is available, set `gen_ai.response.id`. **docs** [O4]
- `gen_ai.client.inference.operation.details` exists. It has the full chat history and parameters. Its severity is DEBUG, and it "could be used to store input and output details independently from traces". **docs** [O5] (summary)
- Exception events: `gen_ai.invoke_agent.exception`, `gen_ai.execute_tool.exception`. **docs** [O2]

Content capture [O3] (**docs**, partly summary):

- Content is opt-in. Instrumentations "SHOULD NOT capture them by default".
- The variable "MUST be named `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`". Values: `NO_CONTENT` (default), `SPAN_ONLY`, `EVENT_ONLY`, `SPAN_AND_EVENT`. An invalid value gives `NO_CONTENT`.
- Content is an AnyValue structure, not a JSON string.
- Truncation: "Instrumentation MAY provide a configuration option allowing to truncate properties." The spec gives no limit.
- External storage: an upload hook can store the content outside the trace. The span then holds a reference: `gen_ai.input.messages_ref`, `gen_ai.output.messages_ref`, `gen_ai.system_instructions_ref`, `gen_ai.tool.definitions_ref`. Settings: `OTEL_INSTRUMENTATION_GENAI_CONTENT_HOOK`, `OTEL_INSTRUMENTATION_GENAI_UPLOAD_BASE_PATH`, `OTEL_INSTRUMENTATION_GENAI_UPLOAD_FORMAT` (`json` or `jsonl`). I found no `_ref` for tool arguments or results. (summary)
- "It is NOT RECOMMENDED to embed credentials, such as signed URL query parameters, in the URI." **docs** [O2]
- The spec has no redaction rules. **docs** [O3]

### 2.2 OpenInference (Arize)

- OpenInference is "built on OpenTelemetry". `openinference.span.kind` is required on each span. **docs** [N1]
- Span kinds: `LLM`, `CHAIN`, `TOOL`, `RETRIEVER`, `RERANKER`, `EMBEDDING`, `AGENT`, `GUARDRAIL`, `EVALUATOR`, `PROMPT`, `DECISION`. **docs** [N2]
- Attributes: `input.value`, `output.value`, `llm.input_messages`, `llm.output_messages`, `llm.token_count.prompt|completion|total` with cache and reasoning details, `session.id`, `user.id`, `metadata`, `tag.tags`, `agent.name`, `tool.name`, `tool.parameters`. **docs** [N3]
- **It has cost attributes**: `llm.cost.prompt`, `llm.cost.completion`, `llm.cost.total` (USD). OTel GenAI has none. **docs** [N3]
- Masking: `OPENINFERENCE_HIDE_INPUTS`, `OPENINFERENCE_HIDE_OUTPUTS`, `OPENINFERENCE_HIDE_INPUT_MESSAGES` and other flags. A hidden value becomes `"__REDACTED__"`. All flags are `false` by default. **docs** [N4]
- Bridge to OTel: `OPENINFERENCE_ENABLE_GENAI_SEMCONV` (experimental) also writes `gen_ai.*`. The "GenAI only" mode drops `user.id`, `metadata` and `tag.tags`, and maps `session.id` to `gen_ai.conversation.id`. Python is supported. JavaScript covers only spans from `OITracer`. **docs** [N5]

Result: the harness already writes OTel GenAI names. Keep them. Borrow `llm.cost.total` from OpenInference only if a backend needs it, or use a `minimal_harness.*` cost attribute.

## 3. Observability and eval platforms

### 3.1 Comparison

| Platform | Data model | OTLP ingest | Conventions read | Self-host and licence | Version seen |
| --- | --- | --- | --- | --- | --- |
| Langfuse | trace, observation (span, generation, event, agent, tool, chain, retriever, evaluator, embedding, guardrail), session, score, dataset, dataset item, dataset run, dataset run item | HTTP JSON and protobuf at `/api/public/otel`. "gRPC is not supported yet." | `langfuse.*`, `gen_ai.*`, OpenInference, MLflow | Yes. MIT outside `ee/`. Postgres, ClickHouse, Redis, S3. Some add-ons need a licence key. | v4.98.0, 11 Dec (2026 assumed) |
| LangSmith | run (`run_type` chain, llm, tool, retriever, ...), trace, project, dataset, example, split, version, experiment, feedback | HTTP at `<endpoint>/otel` | `gen_ai.*`, OpenInference, Traceloop, `langsmith.*` | Only as an add-on to the Enterprise plan | not checked |
| Arize Phoenix | trace, span, session, project, annotation, dataset (versioned), example, experiment | HTTP protobuf at `/v1/traces` | OpenInference first. Native `gen_ai.*`: not verified. | Yes, "Every feature is free to self-host". Elastic License 2.0 (summary). SQLite or Postgres. | `arize-phoenix` v23.0.0, 11 Dec (2026 assumed) |
| Braintrust | log, trace, span (`llm`, `task`, `tool`, `eval`, `score`, ...), experiment (`Eval(data, task, scores)`), dataset | HTTP JSON and protobuf at `api.braintrust.dev/otel/v1/traces` | `gen_ai.*` incl. `gen_ai.evaluation.score.value`, OpenInference, `braintrust.*` | No self-host page found. A BYOC data plane is mentioned. `autoevals` is MIT. | Python SDK 0.55.2, TS SDK 4.1.0 |
| W&B Weave | call, op, trace, evaluation, dataset. Agents view: conversation, turn (`invoke_agent`), `chat`, `execute_tool` | HTTP protobuf only, at `trace.wandb.ai/agents/otel/v1/traces` | `gen_ai.*` | Apache-2.0 code. Self-managed: not found. Now CoreWeave "Agent Lens". | not shown |
| MLflow | trace (`TraceInfo` + `TraceData`), span, session, assessment (feedback, expectation), evaluation dataset, `mlflow.genai.evaluate` run | `/v1/traces` | Native `gen_ai.*` ingest and export | Yes. Apache-2.0. | v3.18.1, 09 Dec (2026 assumed) |
| OpenAI Agents SDK | trace (`workflow_name`, `trace_id`, `group_id`, `metadata`), spans (agent, generation, function, guardrail, handoff, custom, ...) | Not an ingest target. Custom trace processors export to other backends. | own | SDK only | not checked |
| Inspect AI | eval log (`EvalLog`), sample (`EvalSample`), events, scores, reductions | Not an OTLP backend. File logs. | own | MIT | 0.3.297, 2026-12-09 |

Sources: Langfuse [L1–L7], LangSmith [L8–L11], Phoenix [P1–P4], Braintrust [S1][S2], Weave [S3], MLflow [M1–M4], OpenAI [X1][X2], Inspect [I1–I5]. All rows are **docs**.

### 3.2 Facts that matter for this project

Langfuse (**docs**):

- A dataset run item links a dataset item to a trace through `traceId`. A dataset item has `input`, `expectedOutput`, `metadata`, `sourceTraceId` and `sourceObservationId`, so an item can come from a production trace. [L3]
- "Each dataset item appears at most once per experiment. Repetitions are not supported yet." So several trials of one task need several experiments, or one item for each trial. [L3]
- Scores: `NUMERIC`, `CATEGORICAL`, `BOOLEAN`, `TEXT`. A score attaches to a trace, an observation, a session or a dataset run. [L2]
- To filter on metadata, put it in `langfuse.trace.metadata.*` or `langfuse.observation.metadata.*`. Set `sessionId`, `userId`, `tags`, `version` and `release` on every span. [L4]
- Trace-level `input` and `output` are deprecated in v4. The root observation holds them. [L4]
- Masking: the JS `LangfuseSpanProcessor` takes a `mask` function. Collector-side masking with the OTel redaction or transform processors also works. [L5]
- JS LangChain integration: `CallbackHandler` from `@langfuse/langchain`. v6 needs `@langchain/core@^1`. [L7]

LangSmith (**docs**):

- A run has `reference_example_id`, which links it to a dataset example. `trace_id` is the ID of the root run. `dotted_order` gives the order. [L8]
- Experiments run on datasets (offline). Online evaluators run on runs and threads. Feedback is `key` plus `score` or `value` plus `comment`. [L9]
- "Self-hosted LangSmith is an add-on to the Enterprise plan." [L11]

agentevals (LangChain, MIT) (**docs**) [L12]:

- Trajectory match evaluators: `strict`, `unordered`, `subset`, `superset`. Tool argument match: `exact`, `ignore`, `subset`, `superset`, with overrides for each tool.
- Trajectory LLM-as-judge, with or without a reference trajectory.
- LangGraph helpers: `extractLangGraphTrajectoryFromThread` and graph trajectory evaluators (summary).
- The JS package is `agentevals`. Its npm version: not verified (npm refused the fetch).

Phoenix (**docs**):

- The Harbor plugin records ATIF trajectories as traces and verifier rewards as experiment evaluations. It needs Harbor 0.21.0+ and Phoenix server 15.0+. [P4]
- Online evaluators run on new spans, traces or sessions. [P1]

MLflow (**docs**):

- Built-in `ToolCallCorrectness` and `ToolCallEfficiency` scorers read the trace. Trace-based judges get the whole trace. [M3]
- Feedback and expectations attach to a trace, each with a source and a rationale. [M2]

OpenAI (**docs**):

- Agents SDK: `trace_include_sensitive_data` is `True` by default. When it is `False`, generation spans omit input and output. `set_trace_processors()` replaces the default exporter. [X1]
- "The grading workflow that ran through the OpenAI Evals dashboard shut down on November 30, 2026." The agent-evals guide now points to Promptfoo. [X2]

## 4. Benchmark trajectory formats

| Benchmark | File and format | Fields | Score |
| --- | --- | --- | --- |
| SWE-agent | `<instance_id>.traj`, JSON | `trajectory[]`: `action`, `observation`, `thought`, `response`, `state`, `query`. `history[]`. `info`: `exit_status`, `submission`, `model_stats` (`instance_cost`, `tokens_sent`, `tokens_received`, `api_calls`) (summary) | Outcome. The trajectory has no pass/fail. Evaluation is "a separate step". |
| mini-swe-agent | `<instance>.traj.json` | `info` (`model_stats`, `exit_status`, `submission`, `mini_version`), `messages` (OpenAI chat shape plus `extra`), `trajectory_format` = `mini-swe-agent-1.1` | Outcome, through SWE-bench |
| SWE-bench | predictions JSONL: `instance_id`, `model_name_or_path`, `model_patch`. Logs under `logs/evaluation/<run_id>/...`: `report.json`, `test_output.txt`, `patch.diff` | Dataset: `FAIL_TO_PASS`, `PASS_TO_PASS`, `environment_setup_commit`, `version`, `test_patch` | Outcome: resolved when the patch applies and all `FAIL_TO_PASS` and `PASS_TO_PASS` tests pass |
| OpenHands | event stream. SDK: `EventLog`, "Immutable append-only store" | Event: ID, timestamp, source (`user`, `agent`, `environment`). `ActionEvent`, `ObservationEvent` | Depends on the benchmark |
| Harbor / Terminal-Bench | ATIF JSON, `agent/trajectory.json` in each trial | See below | Outcome: `tests/test.sh` writes a number to `/logs/verifier/reward.txt` or `reward.json` |
| tau-bench / tau2-bench | results under `data/simulations/` | not verified | Outcome: final DB state against a goal state, times a communication check. pass^k over trials. |
| AgentBench | not verified | not verified | Per environment. Not verified. |
| METR Task Standard | `TaskFamily` with `get_tasks`, `get_instructions`, `install`, `score(t, submission) -> float or None` | Vivaria stored runs in Postgres | Outcome. The repo is archived: METR now uses Inspect. |

Sources: SWE-agent [B1], mini-swe-agent [B2], SWE-bench [B3][B4][B5], OpenHands [B6][B7][B8], Harbor [B9][B10][B11], tau [B12][B13][B14], AgentBench [B15], METR [B16][B17].

Details:

- **ATIF v1.8 (Harbor).** Harbor accepts v1.0 to v1.8. **docs** [B9][B10]
  - Root: `schema_version`, `session_id`, `agent` {`name`, `version`, `model_name`, `tool_definitions`, `extra`}, `steps[]`, `final_metrics`, `notes`, `extra`, `trajectory_id`, `subagent_trajectories`, `continued_trajectory_ref`.
  - Step: `step_id`, `timestamp`, `source` (`system`, `user`, `agent`), `model_name`, `message`, `reasoning_content`, `tool_calls[]` {`tool_call_id`, `function_name`, `arguments`}, `observation.results[]` {`source_call_id`, `content`}, `metrics`, `llm_call_count`, `is_copied_context`, `extra`.
  - Step metrics: `prompt_tokens`, `completion_tokens`, `cached_tokens`, `cost_usd`, optional `prompt_token_ids`, `completion_token_ids`, `logprobs`.
  - Final metrics: `total_prompt_tokens`, `total_completion_tokens`, `total_cached_tokens`, `total_cost_usd`, `total_steps`.
  - `continued_trajectory_ref` fits a resumed run. `is_copied_context` fits context after compaction. `extra` can hold gateway calls.
- **tau2 reward.** The reward is the product of the parts in `reward_basis`. The default is `["DB", "COMMUNICATE"]`. The target DB comes from a replay of the reference actions on a fresh environment. The reference actions are "one reference trajectory", not a required path. `COMMUNICATE` uses an LLM judge by default. **docs** [B13]
- **pass^k.** pass^k = E_task[ C(c,k) / C(n,k) ], with n trials and c successes for each task. pass@k = 1 − E_task[ C(n−c,k) / C(n,k) ]. pass^k is "the chance that all k i.i.d. task trials are successful, averaged across tasks". **paper** [B14]
- **METR.** "METR is no longer maintaining the Task Standard. Instead, we use Inspect to define tasks." Vivaria is archived too. **docs** [B16][B17]

### 4.1 Inspect AI eval logs

- Formats: `.eval` (binary, default since v0.3.46, about 1/8 the size of `.json`) and `.json`. **docs** [I1]
- `EvalLog`: `version`, `status` (`started`, `success`, `cancelled`, `error`), `eval`, `plan`, `results`, `stats` (model usage), `error`, `tags`, `metadata`, `samples`, `reductions`. **docs** [I1]
- `EvalSpec`: `model`, `model_generate_config`, `task_args`, `packages`, `revision` (`type: git`, `origin`, `commit`), `dataset` (`samples`, `sample_ids`), `config.epochs`. **docs** [I2] (summary)
- `EvalSample`: `id`, `epoch`, `input`, `target`, `messages`, `output`, `scores`, `metadata`, `store`, `events`, `model_usage`, `total_time`, `working_time`, `error`, `attachments`, `uuid`, and more. **docs** [I2]
- Event types: `ModelEvent`, `ToolEvent`, `SandboxEvent` (exec, read, write), `StateEvent`, `StoreEvent`, `ScoreEvent`, `ErrorEvent`, `CompactionEvent`, `ApprovalEvent`, `SpanBeginEvent`/`SpanEndEvent`, and more. **docs** [I3] (summary)
- "images and other large blocks of content are de-duplicated and stored as attachments." **docs** [I1]
- Reducers `pass_at`, `pass_k`, `mean_score` and others exist (names from the reference index; signatures not read). **docs** [I2]
- `sandbox_agent_bridge()` runs an agent "written in any language" in the sandbox. The agent points its SDK base URL at a proxy in the container, which relays to the Inspect model provider. A Node agent with an OpenAI-compatible client should work. That is my inference: the docs give no Node example. **docs** [I4]
- 0.3.297 (2026-12-09) redacts credentials in URL query parameters in logs. **docs** [I5]

## 5. Best practices

### 5.1 Outcome first, trajectory second

- "it's often better to grade what the agent produced, not the path it took." After the outcome tests, "it's often useful to also grade the transcript." **docs** [A1]
- "There is a common instinct to check that agents followed very specific steps... We've found this approach too rigid." **docs** [A1]
- "Avoid overly strict verifiers that reject correct responses due to spurious differences like formatting." **docs** [A3]
- All benchmarks in section 4 score the outcome. tau2 uses its reference actions only to build the target state. **docs** [B3][B9][B13]
- Use trajectory evaluators (agentevals `superset`/`unordered`, MLflow `ToolCallEfficiency`) to explain a difference, not as the pass/fail score. This is my conclusion from [A1][L12][M3].

For this project: the outcome check is a script that runs in the sandbox after the trial, as Harbor does with `reward.txt` [B11]. The trajectory metrics (tokens, model calls, tool calls, failure class) are the measurements of the comparison. They are not grades.

### 5.2 Trials, isolation and metrics

- "Each trial should be 'isolated' by starting from a clean environment." Anthropic saw Claude examine "the git history from previous trials". **docs** [A1]
- Run several trials of each task. Report pass@k (at least one success) and pass^k (all succeed). Example: 0.75 for each trial gives (0.75)³ ≈ 42% pass^3. **docs** [A1], formula **paper** [B14]
- Capability evals "should start at a low pass rate". Regression evals "should have a nearly 100% pass rate". **docs** [A1]
- "Test both the cases where a behavior should occur and where it shouldn't." **docs** [A1]
- "20-50 simple tasks drawn from real failures is a great start." A 0% pass rate over many trials "is most often a signal of a broken task". **docs** [A1]
- Track "latency, token usage, cost per task, and error rates". The example config tracks `n_turns`, `n_toolcalls`, `n_total_tokens`. **docs** [A1]
- Collect "the total runtime of individual tool calls and tasks, the total number of tool calls, the total token consumption, and tool errors". **docs** [A3]

### 5.3 Read the transcripts, calibrate the judges

- "You won't know if your graders are working well unless you read the transcripts and grades from many trials." **docs** [A1]
- "Review the raw transcripts (including tool calls and tool responses)". **docs** [A3]
- Choose "deterministic graders where possible". Model graders are "Non-deterministic" and need "calibration with human graders". **docs** [A1]
- LLM judges have "Position bias" and "verbosity bias". "Control for response lengths." **docs** [X3]

### 5.4 What to capture

The union of the fields that the formats in sections 3 and 4 keep:

| Field | Where others keep it |
| --- | --- |
| Full messages, including system prompt and tool definitions | Inspect `messages`, ATIF `steps`, OTel opt-in `gen_ai.input.messages`, `gen_ai.tool.definitions` [I2][B10][O2] |
| Each tool call: name, ID, arguments, result, error, duration | ATIF `tool_calls` and `observation`, OTel `execute_tool` [B10][O2] |
| Token use for each model call (input, output, cached, reasoning) | ATIF step `metrics`, OTel `gen_ai.usage.*` [B10][O3] |
| Cost | ATIF `cost_usd`, OpenInference `llm.cost.*`, SWE-agent `instance_cost`, Langfuse `cost` [B10][N3][B1][L4] |
| Timing: start, end, working time | Inspect `total_time`, `working_time`, ATIF `timestamp` [I2][B10] |
| Model, provider, request parameters | Inspect `model`, `model_generate_config`, ATIF `model_name` [I2][B10] |
| Agent name and version | ATIF `agent.name`, `agent.version` [B10] |
| Code version | Inspect `revision` (git origin, commit), `packages` [I2] |
| Environment version | SWE-bench `environment_setup_commit`, `version` [B4] |
| Task ID and trial number | Inspect sample `id`, `epoch`, `uuid`. Langfuse `datasetItemId`. LangSmith `reference_example_id` [I2][L3][L8] |
| Outcome and scores, with grader name and explanation | Inspect `scores`, OTel `gen_ai.evaluation.result`, Langfuse score [I2][O4][L2] |
| Context compaction | Inspect `CompactionEvent`, ATIF `is_copied_context` [I3][B10] |
| Sandbox actions and end state | Inspect `SandboxEvent`, SWE-bench `patch.diff` [I3][B5] |
| Exit status of the run | SWE-agent `exit_status`, Inspect `status`, `error` [B1][I1] |

### 5.5 Immutable, append-only records

- OpenHands keeps events in an `EventLog`, an "Immutable append-only store". Each event is an immutable model with ID, timestamp and source. **docs** [B7][B8]
- Inspect has `log_updates` in `EvalLog` and a `ScoreEditEvent` type. My inference: a score change is kept as a new record, not as an overwrite. I did not read their definitions. **docs** [I1][I3] (summary)
- This project already uses insert-first records: `tool_call_intents` and `gateway_calls` are written before the side effect. **read source** [R2][R4]

### 5.6 Content, secrets and size

- Content capture is opt-in in OTel, opt-out in the OpenAI Agents SDK, and redaction is a flag set in OpenInference. **docs** [O3][X1][N4]
- Mask at export, in the SDK or in the collector (Langfuse `mask`, OTel redaction processor). **docs** [L5]
- Keep credentials out of logs and references. Inspect 0.3.297 redacts credentials in URL query parameters. OTel says not to put signed URLs in references. **docs** [I5][O2]
- Large content: Inspect stores it once as attachments. OTel moves it to external storage with `_ref` attributes. OpenInference caps base64 images at 32,000 characters. **docs** [I1][O3][N4]
- In this harness the tool gateway already keeps the tokens away from the model and the code runtime (ADR 0003). So a transcript holds no gateway token. A command in the sandbox can still print a secret that the model put there. **read source** [R5]

### 5.7 Link runs to dataset items

- Every platform links an experiment run to one dataset item and one trace: Langfuse `DatasetRunItem.traceId`, LangSmith `reference_example_id`, Inspect sample `id` plus `epoch`. **docs** [L3][L8][I2]
- OpenAI: "Log everything: Log as you develop so you can mine your logs for good eval cases." **docs** [X3]
- Langfuse dataset items keep `sourceTraceId`, so a failed run can become a regression item. **docs** [L3]

### 5.8 Replay and determinism

- Model output is not deterministic, so replay means **re-score a stored transcript**. It does not mean run the agent again. Anthropic and OpenAI both call model graders non-deterministic. **docs** [A1][X3]
- Keep the stored transcript complete enough to re-run each grader offline. This is why a lossy trace is not enough (section 6.2).
- Do not re-run tool calls from a transcript. They have side effects. ADR 0004 already forbids a second execution. A replay for debugging must feed the stored tool results to the model, with no sandbox. **read source** [R4]
- ATIF can store token IDs and logprobs for exact replay. **docs** [B10]

### 5.9 Storage

- File logs: Inspect (`.eval`), Harbor (job and trial folders), SWE-bench (`logs/evaluation/<run_id>`). **docs** [I1][B11][B5]
- A database: Vivaria used Postgres. Langfuse uses Postgres, ClickHouse and S3. **docs** [B17][L6]
- An OTLP backend is an option, but the trace pipeline drops data under load and cuts long values (section 6.2).

## 6. This project now

### 6.1 What the telemetry has

From `src/telemetry.ts` and the tables (**read source**) [R1][R2][R4][R6]:

- One trace for each run. The run span is `invoke_agent` (INTERNAL) with `gen_ai.conversation.id` = thread ID and `minimal_harness.run.outcome` (`completed`, `failed`, `stopped_at_limit`).
- A resumed run links to the run span of the interrupted run. The `run_spans` table keeps the last run span of each thread.
- Model calls: `chat {model}` spans (CLIENT) with `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.response.finish_reasons`, input, output, cache-read and cache-write tokens.
- Tool calls: `execute_tool execute` and `execute_tool eval` (INTERNAL) with `gen_ai.tool.call.id`, plus `minimal_harness.execute.exit_code` and `minimal_harness.execute.background`.
- Gateway calls: `execute_tool {tool}` (CLIENT), child of its `eval` span, with `gen_ai.tool.type = extension`, `mcp.method.name = tools/call`, the server name, and the call record ID and state from `gateway_calls`.
- Content: only with `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY`. `EVENT_ONLY` is refused.
- Metrics: token histograms and durations for model calls, tools and runs.
- Postgres: `tool_call_intents` (thread, tool call ID, tool, time), `gateway_calls` (no arguments, no results), `thread_sandboxes`, `run_spans`, and the LangGraph checkpoints.

### 6.2 Why the trace is not the eval source of truth

- `BatchSpanProcessor` exports every 500 ms. The CLI waits at most 3 s at exit, and a `kill -9` loses the last half second. **read source** [R1]
- Each attribute is cut at 16,384 characters. A long command output or message list is lost after that. **read source** [R1]
- `gen_ai.input.messages` repeats the full history on each `chat` span. Trace size grows with the square of the number of model calls. **read source** [R1]
- Jaeger 2.17.0 runs with no storage settings in `compose.yaml`. **read source** [R7]. Jaeger memory storage "is not intended for production workloads... data will be lost once the process exits". **docs** [J1]. That the all-in-one default is memory storage: not verified.
- The LangGraph checkpoints hold the full message list with `usage_metadata`. But the Deep Agents summarization middleware can replace old messages in the state, so the last checkpoint can lose the early transcript. Whether old checkpoints of the thread stay in Postgres: not verified for this setup.

### 6.3 Fields that the eval system needs and the telemetry does not have

| Missing | Why | Proposed name |
| --- | --- | --- |
| Agent variant (minimal or classic) | The main split of every comparison | `gen_ai.agent.name` on the run span (Conditionally Required in v0.1.0) [O2] |
| Task ID, trial ID, trial number, experiment ID | Link to the dataset item; pass@k and pass^k | `minimal_harness.eval.task_id`, `.trial_id`, `.epoch`, `.experiment_id`. Do not use `gen_ai.data_source.id`: it is for data sources, not datasets. |
| Root marker and run totals | Run-level tokens without a sum in the backend | `gen_ai.agent.invocation.root=true`, `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` on the run span [O2] |
| Cost of each model call | Cost comparison | OpenRouter returns `usage.cost` "in credits" in every response, and `GET /api/v1/generation?id=` gives it later [K1]. No OTel name exists [O3]. Use `minimal_harness.usage.cost`, or `llm.cost.total` [N3]. Whether `@langchain/openrouter` passes `cost` into `response_metadata`: not verified. |
| Response ID | Join scores (`gen_ai.evaluation.result` uses it) and the OpenRouter cost lookup | `gen_ai.response.id` [O4][K1] |
| Reasoning tokens | Output token split | `gen_ai.usage.reasoning.output_tokens` [O3] |
| Tool definitions, or at least their count and size | The classic agent pays for many definitions on each call. This is a main question of the project. | `gen_ai.tool.definitions` (opt-in) [O2], plus a count and a character size |
| Request parameters (temperature, max tokens, seed) | Reproduce the config | `gen_ai.request.*`. I did not re-check these names in v0.1.0. |
| Code version and config | Compare runs over time | Resource attributes: `service.version` = git commit, a hash of `harness.config.ts`, a hash of the system prompt, `deepagents` version. Inspect keeps the same in `revision` and `packages` [I2]. |
| Sandbox image digest | Environment version | `minimal_harness.sandbox.image_digest`. SWE-bench pins `environment_setup_commit` [B4]. |
| Compaction events | Context use is a main metric. A summary changes it. | An event on the run span. Inspect has `CompactionEvent` [I3]. |
| Model call retries | Failure modes and cost | A span or an event for each attempt |
| Sandbox end state | Outcome grading, diagnosis | Not a span attribute. Store a workspace diff or a file list with hashes in the trial record, as SWE-bench stores `patch.diff` [B5]. |
| Scores | Offline and online grades in the same place as the trace | `gen_ai.evaluation.result` events, parented to the run span [O4] |
| Failure class | "Where does each one fail?" | `error.type` exists. Add a grader-made label in the trial record. |

## 7. Options for this project

### Option 1: own append-only trial record, ATIF export (recommended)

What:

- New tables in Postgres, insert only:
  - `eval_trials`: `trial_id`, `experiment_id`, `task_id`, `epoch`, `agent_variant`, `thread_id`, the trace IDs of its runs, model ID, config hash, git commit, package versions, sandbox image digest, start and end time, run outcome.
  - `trajectory_events`: `trial_id`, `seq`, `ts`, `kind` (`model_call`, `tool_call`, `tool_result`, `gateway_call`, `compaction`, `retry`, `error`), `tool_call_id`, `response_id`, JSON payload with full content, tokens, cost, duration.
  - `trial_scores`: `trial_id`, `grader`, `grader_version`, `value`, `label`, `explanation`, `created_at`. A new grade is a new row.
- A second LangChain callback handler writes `trajectory_events`. It gets the same callbacks as `GenAiCallbackHandler`, so the cost is small. It writes full content, with no length cut. The outcome check output and the workspace diff go to `trajectory_events` or to blob files.
- At the end of a trial, export one ATIF v1.8 JSON file. Gateway calls go into the step `extra`. A resumed run uses `continued_trajectory_ref`.
- Keep OTel unchanged for live debugging. Add the attributes from section 6.3 to it, so a trace and a trial row join by trace ID.

For:

- No data loss. Insert-only rows match the intent records and call records of ADR 0004.
- It works the same for the minimal agent and the classic agent.
- No new service. SQL is enough for completion rate, tokens, model calls, cost and latency for each variant.
- ATIF is an open format that Harbor, the Phoenix Harbor plugin and Opik read [B9][P4]. So a backend can come later.

Against:

- We own the schema, and we must write the graders, the pass^k reports and the viewer.
- Full content in Postgres can be large. Move large tool results to files when the size becomes a problem.

### Option 2: also send OTLP to a self-hosted Langfuse

What: point `OTEL_EXPORTER_OTLP_ENDPOINT` at an OTel Collector, and send from it to Jaeger and to Langfuse. Push dataset items and scores from the trial record to Langfuse.

For: MIT, self-hosted, HTTP OTLP, `gen_ai.*` mapping, scores, datasets, annotation queues and LLM-as-judge in a UI [L1–L6]. The `@langfuse/langchain` callback is also available [L7].

Against: four more services (Postgres, ClickHouse, Redis, S3). One dataset item can appear only once in an experiment, so trials need a workaround [L3]. It depends on the lossy trace path unless the trial record is the source.

Alternative: Phoenix. "Every feature is free to self-host", but its licence is Elastic 2.0 and it reads OpenInference first. Native `gen_ai.*` support is not verified [P1][P2].

### Option 3: Inspect AI as the eval runner

What: each task is an Inspect sample. The harness runs in the sandbox through `sandbox_agent_bridge()`. Inspect writes `.eval` logs with epochs, scores and `pass_k` reducers [I1][I2][I4].

For: the most complete eval log, a viewer, and Inspect Scout to scan transcripts [I6]. METR moved to Inspect [B16].

Against: the harness has its own sandbox (OpenSandbox), its own Postgres state and OpenRouter. The bridge routes model calls through Inspect, so the harness would run inside an Inspect sandbox. Inspect sees only model calls, not the inner `execute`, `eval` and gateway spans, unless we write them as Inspect events. It is Python. A Node agent through the bridge is not shown in the docs.

### Not recommended

- LangSmith: self-hosting is Enterprise only [L11]. ADR 0001 says we do not use it.
- Braintrust, W&B Weave: hosted first. No self-hosted path found [S1][S3].
- OTel and Jaeger alone: lossy and not durable (section 6.2).

## 8. Not verified

- The year of the GitHub release dates for Langfuse, Phoenix and MLflow.
- The full `client-invoke-agent.md` (remote `invoke_agent` span) and the command execution refinement of `execute_tool`.
- The full attribute list of `gen_ai.client.inference.operation.details`.
- The names of `gen_ai.request.temperature`, `gen_ai.request.max_tokens` and `gen_ai.request.seed` in v0.1.0.
- Phoenix licence (seen only in a summary) and native `gen_ai.*` ingest in Phoenix.
- The `agentevals` npm version. The `openevals` README contents.
- Braintrust self-hosting and licence of the platform.
- OpenHands event files on disk and the replay procedure.
- tau-bench and AgentBench result file fields. Terminal-Bench 2.0 scoring details.
- The content of OpenAI "A practical guide to building agents" (the PDF did not give text).
- Whether `@langchain/openrouter` puts the OpenRouter `cost` into `response_metadata`.
- Whether the Jaeger all-in-one default storage is memory, and whether old LangGraph checkpoints stay after summarization in this setup.

## Sources

This repository (**read source**):

- [R1] `src/telemetry.ts`
- [R2] `src/call-records.ts`
- [R3] `docs/research/platform-facts.md`, section 7
- [R4] `src/interruption-guard.ts`, `docs/adr/0004-no-second-execution-of-interrupted-tool-calls.md`
- [R5] `docs/adr/0003-eval-in-code-runtime-with-tool-gateway.md`
- [R6] `src/threads.ts`
- [R7] `compose.yaml`

OpenTelemetry and OpenInference:

- [O1] https://github.com/open-telemetry/semantic-conventions-genai and https://github.com/open-telemetry/semantic-conventions-genai/releases
- [O2] https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-agent-spans.md and `execute-tool.md` in the same folder
- [O3] https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-spans.md
- [O4] https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/gen-ai-events.md
- [O5] https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/client-inference.md
- [N1] https://github.com/Arize-ai/openinference/tree/main/spec
- [N2] https://github.com/Arize-ai/openinference/blob/main/spec/general/span-kinds.md
- [N3] https://github.com/Arize-ai/openinference/blob/main/spec/attributes/semantic-conventions.md
- [N4] https://github.com/Arize-ai/openinference/blob/main/spec/configuration/data-masking.md and `trace-config.md`
- [N5] https://github.com/Arize-ai/openinference/blob/main/spec/configuration/genai-semconv.md
- [J1] https://www.jaegertracing.io/docs/2.23/storage/memory/ and https://www.jaegertracing.io/docs/latest/

Langfuse and LangChain:

- [L1] https://langfuse.com/docs/observability/data-model
- [L2] https://langfuse.com/docs/evaluation/scores
- [L3] https://langfuse.com/docs/evaluation/dataset-runs/data-model
- [L4] https://langfuse.com/docs/opentelemetry/get-started
- [L5] https://langfuse.com/docs/observability/features/masking
- [L6] https://langfuse.com/self-hosting, https://github.com/langfuse/langfuse/blob/main/LICENSE, https://github.com/langfuse/langfuse/releases
- [L7] https://langfuse.com/integrations/frameworks/langchain
- [L8] https://docs.langchain.com/langsmith/run-data-format
- [L9] https://docs.langchain.com/langsmith/evaluation-concepts
- [L10] https://docs.langchain.com/langsmith/trace-with-opentelemetry
- [L11] https://docs.langchain.com/langsmith/self-hosted
- [L12] https://github.com/langchain-ai/agentevals

Other platforms:

- [P1] https://arize.com/docs/phoenix and https://arize.com/docs/phoenix/tracing/llm-traces
- [P2] https://github.com/Arize-ai/phoenix and https://github.com/Arize-ai/phoenix/releases
- [P3] https://arize.com/docs/phoenix/datasets-and-experiments/overview-datasets
- [P4] https://arize.com/docs/phoenix/integrations/evaluation-integrations/harbor.md
- [S1] https://docs.braintrust.dev/ , https://docs.braintrust.dev/llms.txt , https://docs.braintrust.dev/integrations/sdk-integrations/opentelemetry/send-traces-and-logs.md , https://docs.braintrust.dev/integrations/sdk-integrations/opentelemetry/attributes.md
- [S2] https://github.com/braintrustdata/autoevals
- [S3] https://docs.coreweave.com/weave/ , https://docs.coreweave.com/products/wandb/weave/guides/tracking/trace-agents-otel.md , https://github.com/wandb/weave
- [S4] https://docs.braintrust.dev/kb/run-multi-turn-agent-evaluations.md
- [M1] https://mlflow.org/docs/latest/genai/concepts/trace/ and https://mlflow.org/docs/latest/genai/tracing/
- [M2] https://mlflow.org/docs/latest/genai/assessments/feedback/
- [M3] https://mlflow.org/docs/latest/genai/eval-monitor/running-evaluation/agents/ and https://mlflow.org/docs/latest/genai/eval-monitor/scorers/
- [M4] https://mlflow.org/docs/latest/genai/tracing/opentelemetry/ , https://github.com/mlflow/mlflow , https://github.com/mlflow/mlflow/releases
- [X1] https://openai.github.io/openai-agents-python/tracing/ and https://openai.github.io/openai-agents-js/guides/tracing/
- [X2] https://developers.openai.com/api/docs/guides/trace-grading and https://developers.openai.com/api/docs/guides/agent-evals
- [X3] https://developers.openai.com/api/docs/guides/evaluation-best-practices
- [K1] https://openrouter.ai/docs/use-cases/usage-accounting and https://openrouter.ai/docs/api-reference/overview

Inspect AI:

- [I1] https://inspect.aisi.org.uk/eval-logs.html
- [I2] https://inspect.aisi.org.uk/reference/inspect_ai.log.html
- [I3] https://inspect.aisi.org.uk/reference/inspect_ai.event.html
- [I4] https://inspect.aisi.org.uk/agent-bridge.html and https://inspect.aisi.org.uk/sandboxing.html
- [I5] https://inspect.aisi.org.uk/CHANGELOG.html and https://github.com/UKGovernmentBEIS/inspect_ai/blob/main/LICENSE
- [I6] https://meridianlabs-ai.github.io/inspect_scout/transcripts.html

Benchmarks:

- [B1] https://swe-agent.com/latest/usage/trajectories/
- [B2] https://mini-swe-agent.com/latest/usage/output_files/
- [B3] https://arxiv.org/html/2310.06770 (SWE-bench paper, section 2.2 and appendix A.4) (**paper**)
- [B4] https://huggingface.co/datasets/SWE-bench/SWE-bench
- [B5] https://github.com/SWE-bench/SWE-bench/blob/main/docs/guides/evaluation.md
- [B6] https://arxiv.org/html/2407.16741v3 (OpenHands paper, section 2.1) (**paper**)
- [B7] https://docs.openhands.dev/sdk/arch/events
- [B8] https://docs.openhands.dev/sdk/arch/conversation
- [B9] https://docs.harborframework.com/agents/atif
- [B10] https://github.com/harbor-framework/harbor/blob/main/rfcs/0001-trajectory-format.md
- [B11] https://docs.harborframework.com/tasks/overview.md and https://docs.harborframework.com/jobs/run-a-job.md
- [B12] https://github.com/sierra-research/tau-bench
- [B13] https://github.com/sierra-research/tau2-bench and https://github.com/sierra-research/tau2-bench/blob/main/docs/evaluation.md
- [B14] https://arxiv.org/html/2406.12045 (tau-bench paper, section 3) (**paper**)
- [B15] https://github.com/THUDM/AgentBench and https://arxiv.org/abs/2308.03688
- [B16] https://github.com/METR/task-standard
- [B17] https://github.com/METR/vivaria

Guidance:

- [A1] https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents (2026-01-09)
- [A2] https://www.anthropic.com/engineering/building-effective-agents (2024-12-19). "We recommend extensive testing in sandboxed environments, along with the appropriate guardrails."
- [A3] https://www.anthropic.com/engineering/writing-tools-for-agents (2025-09-11)
- [A4] https://www.anthropic.com/engineering/code-execution-with-mcp (2025-11-04). Its worked example cuts token use "from 150,000 tokens to 2,000 tokens". This is one example, not a benchmark. It is the claim that this project tests.
