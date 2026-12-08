# Deep Agents and Pi Durable as the base for an agent harness

Date of research: 2026-12-08. Method: I read the official documentation, the READMEs and the source code of each project. I did not run code. Each claim has a source number in brackets. The sources list is at the end.

## 1. Short answer

**What "Pi durable" is.** It is a first-party package of the Pi project: `@earendil-works/pi-durable`. The source is in `packages/durable` of the repository `earendil-works/pi` [P1]. This repository is the former `badlogic/pi-mono`; GitHub redirects the old name to the new one [P2]. Earendil released the package with Pi 1.0 on 2026-10-01 [P3][P4]. Confidence: high. It is not a third-party layer and it is not a feature of `pi-coding-agent`. The announcement says: "It does not replace the Pi coding agent" [P3].

A second interpretation is possible but weak: Pi packages on an external workflow engine. One example is `vercel-labs/durable-harness` [P9]. This document does not use that interpretation. See section 2.3.

**OpenSandbox.** Your assumption is correct. It is the project that Alibaba started. The repository is now `opensandbox-group/OpenSandbox` (the name `alibaba/OpenSandbox` redirects there). It is an Agentic AI Foundation project. The licence is Apache-2.0. The latest release is 1.3.0 (2026-11-30) [O1][O2].

**Recommendation.** Use Deep Agents on LangGraph with a Postgres checkpointer, unless you must stay on TypeScript with one process and one SQLite file. Then use Pi Durable and accept the API risk.

The facts that decide this:

1. **API stability.** The Pi Durable README starts with: "Experimental. The API changes without notice between releases" [P1]. Release 1.8.0 (2026-12-03) added a required method to the `FileSystem` interface, which breaks each custom environment [P4]. A custom OpenSandbox environment is exactly such code. Deep Agents is Beta (0.7.x) but the sandbox interface is small and stable in shape [D1][D3].
2. **OpenSandbox integration.** For Deep Agents (Python) a community backend exists: `langchain-sandbox-opensandbox`. The OpenSandbox documentation and the LangChain integrations page both refer to it [O5][D9]. For Pi Durable no OpenSandbox environment exists. The two npm packages with "pi" and "opensandbox" in the name are for `pi-coding-agent`, not for Pi Durable [X2].
3. **Size of the custom work.** A Deep Agents sandbox backend implements 4 members: `execute`, `id`, `upload_files`, `download_files` [D3]. A Pi Durable `ExecutionEnv` implements approximately 25 file methods plus `exec` [P5]. A smaller Pi path exists: write only a custom `bash` tool. See section 4.
4. **Crash behaviour of a bash call.** This fact favours Pi Durable. Pi Durable commits the intent of a tool call before it runs the tool. After a crash, it does not run the built-in `bash` again. The model gets an `interrupted` error result [P1][P6]. LangGraph runs the full node again after a crash, so the command can run two times (at-least-once) [L2]. With Deep Agents you must make the `execute` path idempotent yourself.
5. **Reliability and observability that are ready to use.** Deep Agents has retry, model fallback, call limit and tool error middleware, and LangSmith, OpenTelemetry and Langfuse tracing [D5][L5][L6][X1]. Pi Durable has durable retries, a restart limit and typed telemetry spans, but it ships no exporter [P1][P7].

If fact 4 is more important to you than facts 1 to 3, select Pi Durable.

## 2. Identity of the options

### 2.1 Deep Agents

- Python package `deepagents`, version 0.7.46 (2026-12-07), MIT, "Development Status :: 4 - Beta", Python 3.11 or later [D1][D2].
- TypeScript package `deepagents` in `langchain-ai/deepagentsjs`, version 1.17.1, MIT [D4].
- It depends on `langchain`, `langgraph` and `langsmith` [D1].

### 2.2 Pi Durable (the interpretation that this document uses)

- npm package `@earendil-works/pi-durable`, version 1.8.0 (2026-12-03), MIT, Node.js 22.19 or later [P1][P8].
- It uses `@earendil-works/pi-ai` for model access and `@earendil-works/chord` for document state [P1].
- It is a separate harness. It is not `pi-agent-core` plus a wrapper [P3].

### 2.3 Second interpretation (brief)

`vercel-labs/durable-harness` runs coding-agent harnesses (Claude Code, Codex, OpenCode, Pi) on a Workflow SDK World. Its npm package is at version 0.0.2 [P9]. I did not examine it in detail. The name "Pi Durable" is the exact product name of the Earendil package, and more than 20 public repositories use that name for it [P10]. Thus the first interpretation is almost certainly the correct one.

## 3. Comparison table

| Topic | Deep Agents (LangGraph) | Pi Durable |
|---|---|---|
| Language | Python and TypeScript [D1][D4] | TypeScript only [P8] |
| Licence | MIT [D1] | MIT [P8] |
| Maturity | Beta, 0.7.x; first-party docs for production [D1][D6] | "Experimental"; first release 2026-10-01 [P1][P4] |
| Release rate | 5 releases of `deepagents` from 2026-11-26 to 2026-12-07 [D2] | 8 releases from 2026-10-21 to 2026-12-03 [P2] |
| State store | Checkpointer: Postgres, SQLite, others [L1] | Storage: SQLite, JSONL, Durable Object, IndexedDB, memory [P1] |
| Unit of persistence | Super-step, plus writes of each completed node [L1] | Each task phase; each tool call is a task [P1] |
| Crash during model call | Node runs again from its start [L2] | Counts as a failed attempt; retry with backoff [P1] |
| Crash during tool call | Node runs again; tool runs again [L2] | Tool runs again only if `replay: "safe"`; if not, `interrupted` error result [P1] |
| Idempotent input | You record admission yourself [L1] | `requestId` on `submit()` [P1] |
| Human approval | `interrupt_on`, `interrupt()` [D7][L3] | `beforeTool` hook that sleeps on a signal [P1] |
| Writers for one store | Many workers on Postgres (Agent Server) [D6][L4] | One process for each storage; no cross-process lock [P1] |
| Sandbox extension point | `SandboxBackendProtocol` / `BaseSandbox` [D3] | `ExecutionEnv` or a custom tool [P1][P5] |
| OpenSandbox integration | Community Python package; none found for TypeScript [O5][X2] | None for Pi Durable [X2] |
| Retries | `ModelRetryMiddleware`, `ToolRetryMiddleware` [D5] | `settings.retry`, `settings.restartLimit` [P1] |
| Model fallback | `ModelFallbackMiddleware` [D5] | Not found (not verified) |
| Context compaction | Built-in offload and summarization [D8] | Built-in compaction, automatic and manual [P1] |
| Subagents | Built-in `task` tool, async subagents [D8][D10] | Pattern with task-owned conversations; you write the tool [P1] |
| Tracing | LangSmith, OpenTelemetry, Langfuse callback [L5][L6][X1] | Typed spans and metrics through an adapter; no exporter included [P1][P7] |
| Tokens and cost | LangSmith records them [L7] | `pi.usage` document for each conversation [P1] |
| Lock-in | LangChain message and graph model; LangSmith is optional | Pi storage format and Chord; small ecosystem |

## 4. Topic 1: durability model

### Deep Agents

- Deep Agents runs on LangGraph. The persistence layer saves a checkpoint at each step. A run that stops because of a failure continues from the last recorded state [D6].
- LangGraph writes checkpoints at super-step boundaries, not in the middle of a function. It also stores the writes of each node that completed in a super-step ("pending writes"), so it does not run those nodes again [L1].
- There are three durability modes. With `"async"` there is a small risk that a checkpoint is not written if the process crashes. With `"sync"` LangGraph writes each checkpoint before the next step starts [L1].
- To continue after an error, call `graph.invoke(None, config)` with the same `thread_id` [L1].
- A crash before the first checkpoint leaves no record. The documentation tells you to record admission outside the checkpointer [L1].
- Retry and resume give at-least-once semantics: "A retry re-runs the entire node function from the start." The same model applies after an interrupt or a crash resume. "Application code must make those effects idempotent" [L2].
- Result for the harness: if the process dies while the `execute` tool runs, the tool node runs again on resume and sends the command again. The LangGraph documentation recommends an idempotency key that comes from state that is already durable [L2]. The tool call ID is such a value (this is my conclusion, not a statement in the documentation).
- `PatchToolCallsMiddleware` repairs tool calls without a result in the message history when a run resumes after an interruption [D11][D12].
- Human-in-the-loop: `interrupt_on` pauses before named tools. A checkpointer is mandatory. Decisions are approve, edit, reject and respond [D7]. An interrupt can wait for an unlimited time [L3]. On resume, the node starts again from its start [L3].

### Pi Durable

- "Conversations, model turns, tool calls, and your own state are committed to storage before anything is shown" [P1].
- A task is a durable state machine that saves a checkpoint at each step. A generation task calls the model and owns one tool task for each tool call [P1].
- Resume: open the same storage and call `harness.resume()` [P1].
- Crash during a model request: it counts as a failed attempt under `settings.retry`. The harness keeps the partial answer as an aborted entry. With no retry left, the run ends with reason `interrupted` [P1].
- Crash during a tool call: "Its intent is committed before `execute()` runs. If the process dies mid-call, the tool reruns on reopen only when it is declared `replay: "safe"`; otherwise the model gets an `interrupted` error result with the output committed so far" [P1].
- The built-in `bash` tool does not declare `replay: "safe"` [P6]. Thus Pi Durable does not run a shell command two times after a crash.
- Crash loops: after `settings.restartLimit` cut-offs (default 5) the task ends with a `restart_limit` error [P1].
- Idempotent input: a `submit()` with the same `requestId` returns the first submission [P1].
- Idempotent tools: `api.memo()` stores a value before an external call, so a replay finds the same key [P1].
- Tools can "park": the call returns a sleep on a signal or a deadline and holds no process. A restart while the call is parked runs no tool code [P1].
- Human-in-the-loop: a `beforeTool` hook returns `{ sleep: { signals, until } }`. The host delivers the decision with `harness.signal()` [P1].
- Progress loss: the harness stores partial output at the latest after 1,000 ms by default. A crash loses at most approximately that window [P1].
- Limit: "One process writes a storage at a time; there is no cross-process locking" [P1]. The announcement says the same [P3]. Durable means that the work continues after a crash. It does not mean distributed execution.

## 5. Topic 2: sandbox and bash tool integration

### OpenSandbox SDK facts

- SDK languages: Python, JavaScript/TypeScript, Kotlin (Java), C#, Go [O1][O3].
- TypeScript package: `@alibaba-group/opensandbox` 1.3.0, Apache-2.0 [O4]. Python package: `opensandbox` 1.3.0 [O6].
- Commands: `sandbox.commands.run(command, opts, handlers, signal)` returns an execution with `exitCode`. `runStream()` gives the server-sent events [O7].
- Streaming: handlers `onStdout`, `onStderr`, `onExecutionComplete` [O3].
- Options: `workingDirectory`, `background` (detached mode), `timeoutSeconds`. With no timeout or zero, the server sets no time limit [O8].
- Background commands: `getCommandStatus(commandId)` and `getBackgroundCommandLogs(commandId, cursor)` [O7].
- Bash sessions: `createSession()`, `runInSession()`, `deleteSession()`. Session state stays between runs [O7].
- A foreground stream that ends before the terminal event raises `COMMAND_STREAM_INCOMPLETE`. It does not return a partial result [O7].
- Files: `sandbox.files.writeFiles`, `readFile`, `search`, `createDirectories`, `deleteDirectories` [O3].
- Lifetime: the default `timeoutSeconds` is 10 minutes. `renew()` moves the expiry. `timeoutSeconds: null` makes a sandbox that does not expire [O3].
- Connect again: `Sandbox.connect(opts)` and `Sandbox.resume(opts)` are static methods [O9].
- Pause and resume: `sandbox.pause()` and `sandbox.resume()` [O3]. On Kubernetes, pause saves the root filesystem as an OCI image and releases the cluster resources [O10]. Automatic pause when idle and wake on access work only on the fast-sandbox backend [O3][O11].
- Snapshots: mode `full` also captures memory and process state. Mode `rootfsOnly` keeps only the filesystem and needs the fast-sandbox backend [O3].
- Pause on the Docker runtime: not verified.

### Deep Agents

- Extension point: `SandboxBackendProtocol` adds `execute(command, *, timeout)` and `id` to the file backend protocol [D3].
- `BaseSandbox` supplies all file operations through `execute()`. A provider implements `execute`, `id`, `upload_files` and `download_files` [D3][D13].
- The `execute` tool is available only when the backend implements the sandbox protocol [D13].
- The model can set a timeout for each command. The middleware has a maximum of 3600 seconds by default [D14].
- First-party partner packages in the repository: Daytona, Modal, Runloop, Vercel, QuickJS. OpenSandbox is not there [D15].
- OpenSandbox backend: `langchain-sandbox-opensandbox` 0.1.2 (2026-08-17), Apache-2.0, by a community author. It needs `deepagents>=0.7.0,<0.8.0` and `opensandbox>=0.1.15` [X3]. The OpenSandbox documentation uses it in the official Deep Agents example and says that it passes the `SandboxIntegrationTests` conformance suite (86 of 86) [O5]. The LangChain integrations page lists it as `OpenSandboxBackend` [D9].
- Other community packages exist: `opensandbox-deepagents` 0.1.0 (2026-11-19), `langchain-opensandbox` 0.1.0, `deepagents-opensandbox` 1.0.2 [X4].
- TypeScript: `BaseSandbox` in `deepagentsjs` has the abstract members `id`, `execute`, `uploadFiles`, `downloadFiles` [D16]. I found no OpenSandbox backend for `deepagentsjs` [X2].
- Custom work if you write it yourself: small. Map `execute` to `commands.run` and the two file methods to the `files` API.

### Pi Durable

- Extension point 1: `HarnessOptions.env`. This function builds the execution environment for each tool call. It receives the conversation ID and the `cwd` [P1].
- The interface is `ExecutionEnv extends FileSystem, Shell`. `Shell` has `exec()` and `cleanup()`. `FileSystem` has approximately 25 members, which include `watch`, `flushFile`, `flushDir`, line readers and directory readers [P5].
- `Shell.exec()` takes a string or an argv array, a timeout, an `onOutput` callback for each stream, and an output window. An abort or a timeout must kill only the processes of that command [P5].
- A conformance suite exists: `registerEnvConformance()` [P1].
- First-party remote environment: `@earendil-works/pi-env`. It runs a Rust daemon on the remote machine, usually through SSH, or through a custom byte transport [P11]. It could run in an OpenSandbox container, but I did not test this (not verified).
- A vendor example of the same pattern: `@flydotio/pi-durable-sprites` gives one `ExecutionEnv` for each Fly.io Sprite [X5].
- Extension point 2: a custom tool. `defineTool()` with the name `bash` replaces the built-in tool, because a later tool with the same name wins [P1]. The tool can call the OpenSandbox SDK directly, stream with `api.output()`, and store the command ID with `api.memo()`.
- OpenSandbox integration: none for Pi Durable. `@ai.hermes/pi-opensandbox` and `@liuxing2026/pi-extension-opensandbox` have `@earendil-works/pi-coding-agent` as their peer dependency [X2]. `@elflodge/pi-durable-extension-adapter` says it runs coding-agent extensions on Pi Durable [X6]; I did not test this combination (not verified).
- Custom work: medium for a full `ExecutionEnv` (and each breaking interface change costs more work). Small for a custom `bash` tool only, but then the built-in `read`, `write` and `edit` tools do not operate in the sandbox.

## 6. Topic 3: sandbox lifetime against agent durability

The agent state and the sandbox are two different systems. Neither framework makes the sandbox durable.

| Event | Deep Agents | Pi Durable |
|---|---|---|
| Agent resumes, sandbox is alive | A graph factory finds the sandbox again by thread ID [D6]. For OpenSandbox you must store the sandbox ID and call `Sandbox.connect` (my conclusion). | The `env` function gets the conversation ID for each call [P1]. You store the sandbox ID in a document and connect again (my conclusion). |
| Agent resumes, sandbox expired | The documentation tells you to set a TTL and to look up or create the sandbox [D6]. A new sandbox has no files from before. The error that the model sees: not verified. | A throw from `env` becomes the error result of the call [P1]. The model sees the error. A new sandbox has no files from before. |
| Long command in flight at the crash | The tool node runs again. The command starts again from zero [L2]. The first process can still run in the sandbox (my conclusion). | The model gets `interrupted` with the stored output [P1]. The command can still run in the sandbox, because the dead process cannot kill it (my conclusion). |

Recommendations that apply to the two options:

- Set the OpenSandbox lifetime longer than the longest pause of the agent. Use `renew()` on each tool call, or `timeoutSeconds: null` with your own cleanup [O3].
- For long commands, use `background: true`. Store the command ID before you wait. After a crash, poll `getCommandStatus` and read `getBackgroundCommandLogs` [O7][O8]. In Pi Durable this fits a parked tool with `replay: "safe"` and `api.memo()` [P1]. In LangGraph, derive the key from the tool call ID or store it in a separate step with `"sync"` durability [L2].
- An established stream is never replayed by the OpenSandbox SDK [O3]. Thus the background pattern is the only safe one for long commands.
- Kubernetes pause keeps the filesystem only [O10]. Processes that run do not continue after resume on that backend (my reading of [O10]; not verified by test).

## 7. Topic 4: reliability features

### Deep Agents

- Retries: `ModelRetryMiddleware` and `ToolRetryMiddleware` with exponential backoff [D5]. LangGraph also has a retry policy for each node [L2].
- Model fallback: `ModelFallbackMiddleware` [D5].
- Tool errors as messages to the model: `ToolErrorMiddleware` [D5].
- Limits: `ModelCallLimitMiddleware`, `ToolCallLimitMiddleware`, for each run or each thread [D5].
- Rate limit: `InMemoryRateLimiter` on the model [D5].
- Timeouts: timeout for each `execute` call, maximum 3600 seconds by default [D14].
- Context: results larger than 20,000 tokens go to the backend as files; summarization is built in [D8].
- Subagents: built-in `task` tool; async subagents run on separate server threads [D8][D10].

### Pi Durable

- Retries: `settings.retry` (`maxRetries`, `baseDelayMs`) for generation attempts; `stream.maxRetries` for provider retries in one attempt. Backoff waits are durable sleeps [P1][P12].
- Timeouts: `settings.stream.timeoutMs` for the model stream. The `bash` tool has an optional timeout and no default timeout [P1][P6].
- Crash loop guard: `settings.restartLimit` [P1].
- Turn limit: `maxTurns` for each conversation [P1].
- Error rules: a storage error ends the harness; a tool that throws gives an error result; a hook that throws is reported and skipped [P1].
- Context: automatic and manual compaction with thresholds for each model [P1].
- Subagents: a documented pattern with task-owned conversations and `SubmissionSettled` signals. The package has no ready subagent tool [P1].
- Hooks: `beforeRequest`, `afterResponse`, `beforeTool`, `afterTool`, `afterRun` and others [P1].
- Model fallback: I found no fallback setting in `packages/durable` (not verified as absent).

## 8. Topic 5: observability

### Deep Agents

- LangSmith tracing with `LANGSMITH_TRACING=true` [L5].
- OpenTelemetry: `LANGSMITH_OTEL_ENABLED=true` sends spans; a collector can fan out to other backends [L6].
- Langfuse: a `CallbackHandler` from `langfuse.langchain` traces LangChain and LangGraph runs [X1].
- Token and cost: LangSmith records token use and cost for major providers [L7].
- Event streams: `stream.messages`, `stream.values`, tool calls, and `stream.subagents` [D17].

### Pi Durable

- `HarnessOptions.telemetry` accepts a `TelemetryContext` from `@earendil-works/pi-telemetry`. Without it, telemetry is a no-op [P1].
- Spans and events: `pi.durable.submit`, `pi.durable.phase` (with tool name and call for tool phases), `pi.durable.entry`, `pi.durable.checkpoint`, `pi.durable.replay`, `pi.durable.report`. Metrics: `pi.durable.phase.duration`, `pi.durable.tasks.active` [P1].
- Attributes hold IDs and control data, "never messages, arguments, or results" [P1]. You read the content from the transcript.
- `pi-telemetry` has "no exporter". The application supplies an adapter for OpenTelemetry or another backend [P7]. A community adapter exists: `@brainrot.xyz/pi-telemetry-opentelemetry` 0.2.1 (not verified) [X7].
- Tokens and cost: the `pi.usage` document for each conversation, and `harness.usage()` for the session [P1].
- Tool-call log: the transcript entries (`pi.tool-result`) and the task graph are committed state. `watch()` streams each commit [P1].
- Errors: `onReport(report)` with kinds such as `task_faulted`, `task_interrupted`, `storage_failed` [P1].
- Langfuse: `@narumitw/pi-langfuse` is an extension for the Pi coding agent [X8]. Support for Pi Durable: not verified.

## 9. Topic 6: runtime, licence, maturity, deployment

### Deep Agents

- Self-hosted library path: your process plus a checkpointer. `PostgresSaver` is the Postgres checkpointer; `SqliteSaver` is for local development [L1]. You write the worker loop and the resume call.
- Agent Server path: it sets up a persistent checkpointer automatically. Another worker continues a run after a worker crash [D6]. A standalone server needs Postgres, Redis, a LangSmith API key and a licence key (`LANGGRAPH_CLOUD_LICENSE_KEY`) [L4].
- Lock-in: the LangChain message and middleware model, and the checkpoint format. LangSmith is optional because OpenTelemetry and Langfuse work.

### Pi Durable

- Deployment: one Node.js, Bun or Cloudflare Durable Object process that opens one storage [P1][P3].
- Storage: SQLite in WAL mode with `synchronous = NORMAL`. "Commits survive process crashes; the newest may be lost on power or host failure" [P1].
- Postgres: only community backends, for example `@gscode1/pi-durable-postgres` 0.4.0 [X9] (not verified).
- No server product and no licence key.
- Lock-in: the Pi storage schema, Chord documents, and the Pi model layer. The API is experimental.
- Adoption signal: 126,000 GitHub stars for the Pi repository; approximately 2.06 million npm downloads of `pi-durable` in the week 2026-12-01 to 2026-12-07 [P2][X10]. Adoption is not a stability guarantee.

## 10. Open questions

1. Which language must the harness use? If TypeScript only, the Deep Agents path needs a custom OpenSandbox backend for `deepagentsjs`.
2. How many worker processes must share one store? Pi Durable permits one writer for each storage.
3. Which OpenSandbox runtime will you use (Docker, Kubernetes, fast-sandbox)? Pause, wake and snapshot features depend on it.
4. How long can one command run? This decides if you need the background-command pattern on day one.
5. Is the community package `langchain-sandbox-opensandbox` acceptable as a dependency? Its last release is from 2026-08-17 and it has one maintainer. The alternative is to copy the approach into your own backend.
6. Is a LangSmith licence acceptable, or must all parts be self-hosted open source? This decides between Agent Server and the library path.
7. Does the built-in `read`/`write`/`edit` tool set have to operate in the sandbox? If yes, Pi Durable needs a full `ExecutionEnv`.

## 11. Claims that I could not verify

- Pause support on the OpenSandbox Docker runtime.
- That Pi Durable has no model fallback (I searched the source of `packages/durable` only).
- The behaviour and quality of all community packages: `langchain-sandbox-opensandbox`, `opensandbox-deepagents`, `@brainrot.xyz/pi-telemetry-opentelemetry`, `@gscode1/pi-durable-postgres`, `@elflodge/pi-durable-extension-adapter`. I read their metadata, not their code.
- That `langchain-sandbox-opensandbox` 0.1.2 operates correctly with the OpenSandbox 1.3.0 SDK. The conformance claim is from the OpenSandbox documentation, and the version that they tested is not given.
- The exact error that a Deep Agents run shows when the sandbox is gone.
- That a command continues to run in the sandbox after the agent process dies. This is a conclusion from the architecture.
- That processes do not continue after a Kubernetes pause and resume.
- That `pi-env` can run in an OpenSandbox container.
- Langfuse support for Pi Durable.
- The default timeout value of the Deep Agents `execute` tool when the model gives none.

## 12. Sources

Pi:

- [P1] Pi Durable README: https://github.com/earendil-works/pi/blob/main/packages/durable/README.md
- [P2] Pi repository and releases: https://github.com/earendil-works/pi and https://github.com/earendil-works/pi/releases (the name `badlogic/pi-mono` redirects here)
- [P3] Announcement "Pi Durable", Earendil Engineering, 2026-10-01: https://earendil.com/posts/pi-durable/
- [P4] Pi Durable changelog: https://github.com/earendil-works/pi/blob/main/packages/durable/CHANGELOG.md
- [P5] `ExecutionEnv`, `FileSystem`, `Shell`: https://github.com/earendil-works/pi/blob/main/packages/durable/src/env/index.ts
- [P6] Built-in bash tool: https://github.com/earendil-works/pi/blob/main/packages/durable/src/tools/bash.ts
- [P7] pi-telemetry README: https://github.com/earendil-works/pi/blob/main/packages/telemetry/README.md
- [P8] Package manifest: https://github.com/earendil-works/pi/blob/main/packages/durable/package.json and https://www.npmjs.com/package/@earendil-works/pi-durable
- [P9] https://github.com/vercel-labs/durable-harness
- [P10] Example of first-party use of the name: https://github.com/earendil-works/pi-durable-cloudflare
- [P11] pi-env README: https://github.com/earendil-works/pi/blob/main/packages/env/README.md
- [P12] Harness settings types: https://github.com/earendil-works/pi/blob/main/packages/durable/src/harness/types.ts

OpenSandbox:

- [O1] Repository and README: https://github.com/opensandbox-group/OpenSandbox
- [O2] Release 1.3.0: https://github.com/opensandbox-group/OpenSandbox/releases/tag/release-1.3.0
- [O3] JavaScript SDK README: https://github.com/opensandbox-group/OpenSandbox/blob/main/sdks/sandbox/javascript/README.md
- [O4] https://www.npmjs.com/package/@alibaba-group/opensandbox
- [O5] Deep Agents example: https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/examples/deep-agents.md and https://github.com/opensandbox-group/OpenSandbox/tree/main/examples/deep-agents
- [O6] https://pypi.org/project/opensandbox/
- [O7] Command service interface: https://github.com/opensandbox-group/OpenSandbox/blob/main/sdks/sandbox/javascript/src/services/execdCommands.ts
- [O8] `RunCommandOpts`: https://github.com/opensandbox-group/OpenSandbox/blob/main/sdks/sandbox/javascript/src/models/execd.ts
- [O9] `Sandbox.connect`, `Sandbox.resume`: https://github.com/opensandbox-group/OpenSandbox/blob/main/sdks/sandbox/javascript/src/sandbox.ts
- [O10] Pause and resume guide: https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/pause-resume.md
- [O11] Auto-pause guide: https://github.com/opensandbox-group/OpenSandbox/blob/main/docs/guides/auto-pause-wake.md

Deep Agents:

- [D1] Package manifest: https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/pyproject.toml
- [D2] Releases: https://github.com/langchain-ai/deepagents/releases
- [D3] Backend protocol and `BaseSandbox`: https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/backends/protocol.py and https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/backends/sandbox.py
- [D4] https://github.com/langchain-ai/deepagentsjs
- [D5] Fault tolerance: https://docs.langchain.com/oss/python/deepagents/fault-tolerance
- [D6] Going to production (durability, sandbox lifecycle): https://docs.langchain.com/oss/python/deepagents/going-to-production
- [D7] Human-in-the-loop: https://docs.langchain.com/oss/python/deepagents/human-in-the-loop
- [D8] Context engineering: https://docs.langchain.com/oss/python/deepagents/context-engineering
- [D9] Sandbox integrations list: https://docs.langchain.com/oss/python/integrations/sandboxes
- [D10] Async subagents: https://docs.langchain.com/oss/python/deepagents/async-subagents
- [D11] Customization (middleware stack): https://docs.langchain.com/oss/python/deepagents/customization
- [D12] `PatchToolCallsMiddleware` source: https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/middleware/patch_tool_calls.py
- [D13] Sandboxes: https://docs.langchain.com/oss/python/deepagents/sandboxes
- [D14] Filesystem middleware (`max_execute_timeout`): https://github.com/langchain-ai/deepagents/blob/main/libs/deepagents/deepagents/middleware/filesystem.py
- [D15] Partner packages: https://github.com/langchain-ai/deepagents/tree/main/libs/partners
- [D16] JS `BaseSandbox`: https://github.com/langchain-ai/deepagentsjs/blob/main/libs/deepagents/src/backends/sandbox.ts
- [D17] Event streaming: https://docs.langchain.com/oss/python/deepagents/event-streaming

LangGraph and LangSmith:

- [L1] Checkpointers and persistence: https://docs.langchain.com/oss/python/langgraph/checkpointers and https://docs.langchain.com/oss/python/langgraph/persistence
- [L2] Fault tolerance: https://docs.langchain.com/oss/python/langgraph/fault-tolerance
- [L3] Interrupts: https://docs.langchain.com/oss/python/langgraph/interrupts
- [L4] Standalone Agent Server: https://docs.langchain.com/langsmith/deploy-standalone-server
- [L5] Observability: https://docs.langchain.com/oss/python/langgraph/observability
- [L6] Trace with OpenTelemetry: https://docs.langchain.com/langsmith/trace-with-opentelemetry
- [L7] Cost tracking: https://docs.langchain.com/langsmith/cost-tracking

Other:

- [X1] Langfuse LangChain and LangGraph integration: https://langfuse.com/integrations/frameworks/langchain and https://langfuse.com/integrations/frameworks/langgraph
- [X2] npm registry search for "opensandbox" (2026-12-08): https://www.npmjs.com/search?q=opensandbox ; https://www.npmjs.com/package/@ai.hermes/pi-opensandbox ; https://www.npmjs.com/package/@liuxing2026/pi-extension-opensandbox
- [X3] https://pypi.org/project/langchain-sandbox-opensandbox/ and https://github.com/AyushSonuu/langchain-sandbox-opensandbox
- [X4] https://pypi.org/project/opensandbox-deepagents/ ; https://pypi.org/project/langchain-opensandbox/ ; https://pypi.org/project/deepagents-opensandbox/
- [X5] https://www.npmjs.com/package/@flydotio/pi-durable-sprites
- [X6] https://www.npmjs.com/package/@elflodge/pi-durable-extension-adapter
- [X7] https://www.npmjs.com/package/@brainrot.xyz/pi-telemetry-opentelemetry
- [X8] https://www.npmjs.com/package/@narumitw/pi-langfuse
- [X9] https://www.npmjs.com/package/@gscode1/pi-durable-postgres
- [X10] npm download counts: https://api.npmjs.org/downloads/point/last-week/@earendil-works/pi-durable
