# Spec: Minimal Harness, version 1

Published as https://github.com/stavelmashally/minimal-harness/issues/1, which also has the tickets.
Vocabulary: see `GLOSSARY.md`. Decisions: see `docs/adr/`.

## Problem Statement

An operator wants an agent that does real work on a computer: it runs shell commands, edits files, and calls external services such as Slack or a calendar. Today the operator has no harness for this that they can host themselves and trust.

- If the harness process stops during a run, the work is lost, or a command with side effects runs a second time.
- A long command blocks the agent, or the agent loses the command.
- External tool definitions fill the model context, and credentials for those tools are near code that the model wrote.
- The operator cannot see what the agent did, how long it took, or what it cost, without a vendor product.

## Solution

A single-tenant, self-hosted command-line harness in TypeScript.

- The operator starts a run on a thread, and the thread survives a crash of the harness process. The operator resumes the thread and the agent continues.
- The model sees two tools only. **execute** runs a shell command in the sandbox of the thread. **eval** runs JavaScript that the model wrote in the code runtime, where it can call gateway tools and read and write workspace files.
- A fast command returns its result. A slow command becomes a background command, and the agent follows it later.
- The harness never runs an interrupted command or interrupted eval code a second time. It tells the model what is known, and the model decides.
- All model calls, tool calls and gateway tool calls appear as OpenTelemetry traces and metrics that follow the `gen_ai` semantic conventions.

## User Stories

### Threads and runs

1. As an operator, I want to start a run with a prompt from the command line, so that the agent starts work without a server to deploy.
2. As an operator, I want the harness to print the thread ID when a run starts, so that I can refer to the thread later.
3. As an operator, I want to start a new run on an existing thread, so that the agent continues with the full history of the conversation.
4. As an operator, I want to see the agent's text, its commands and their output as they occur, so that I can follow the run.
5. As an operator, I want a clear final state for each run (completed, failed, or stopped at a limit), so that I know if I must act.
6. As an operator, I want to end a thread, so that its sandbox is destroyed and stops using resources.
7. As an operator, I want a clear error when I give a thread ID that does not exist, so that I do not start work on the wrong thread.

### Durability

8. As an operator, I want to resume a thread after the harness process stopped, so that I do not lose the work of the run.
9. As an operator, I want a resumed run to continue from the last completed step, so that completed model calls and commands are not paid for or done again.
10. As an operator, I want a run that stopped during a model call to make that model call again on resume, so that the run continues without my help.
11. As an operator, I want the harness to refuse to run an interrupted command again, so that a command such as `git push` or `rm` does not run two times.
12. As an operator, I want the model to get an "interrupted, result unknown" error for an interrupted command, so that the agent examines the sandbox and decides what to do.
13. As an operator, I want the harness to refuse to run interrupted eval code again, so that a message is not sent to Slack two times.
14. As an operator, I want the model to get the list of gateway tool calls that completed in interrupted eval code, so that the agent knows which side effects occurred.
15. As an operator, I want a background command to continue when the harness process stops, so that a long build is not lost.
16. As an operator, I want a clear message when I resume a thread that has no interrupted run, so that I know there is nothing to resume.

### Sandbox

17. As an operator, I want each thread to own one sandbox, so that the files of one thread do not mix with those of a different thread.
18. As an operator, I want the sandbox to stay between runs of the same thread, so that the agent finds its earlier files.
19. As an operator, I want the sandbox lifetime renewed at the start and the end of each run, so that the sandbox is there when I return in less than 24 hours.
20. As an operator, I want the harness to create a new sandbox when the old one is gone, so that the thread stays usable.
21. As an operator, I want the model to be told that the workspace is reset when a new sandbox replaces the old one, so that the agent does not assume that its earlier files exist.
22. As an operator, I want to select the sandbox image in configuration, so that the agent has the programs that my work needs.
23. As an operator, I want the sandbox to have outbound network access, so that the agent can install packages.
24. As an operator, I want no harness secrets in the sandbox, so that code that the agent runs cannot read my credentials.

### execute and commands

25. As an agent, I want to run a shell command in the sandbox and get its output and exit code, so that I can work on the computer.
26. As an agent, I want all commands to start in the workspace, so that paths are stable between commands.
27. As an agent, I want a command that ends in the yield window to return its full result, so that fast commands need one tool call.
28. As an agent, I want a command that is longer than the yield window to return a command ID, the output so far and a log path, so that I am not blocked.
29. As an agent, I want to wait for a background command through execute, so that I can continue when it ends.
30. As an agent, I want to read the output of a background command through execute, so that I can examine its progress.
31. As an agent, I want to stop a background command through execute, so that I can end work that I no longer need.
32. As an agent, I want the wait on a background command to obey the yield window, so that a wait cannot block me without limit.
33. As an agent, I want very large command output saved to a file with a notice, so that my context is not filled.
34. As an operator, I want the output of each command kept in a log file in the sandbox, so that the record survives a harness crash.

### eval, the code runtime and the tool gateway

35. As an agent, I want to run JavaScript that I wrote, so that I can do loops, branches and data transforms without a model call for each step.
36. As an agent, I want to call gateway tools from eval code, so that I can use external services.
37. As an agent, I want a short list of the available tool servers in my instructions, so that I know what exists without a large context cost.
38. As an agent, I want to get the typed signature of a gateway tool on demand from eval code, so that I can call it correctly.
39. As an agent, I want to read and write workspace files from eval code, so that large results go to a file and not through my context.
40. As an agent, I want only the value that my eval code returns to come back to me, so that intermediate results do not fill my context.
41. As an agent, I want a clear error when a gateway tool call has incorrect arguments, so that I can correct the code.
42. As an operator, I want eval code to reach the outside world only through the tool gateway, so that all external calls go through one trusted place.
43. As an operator, I want eval code limited to the workspace when it reads and writes sandbox files, so that eval code alone cannot read other parts of the sandbox. A command in the same sandbox can already reach every file, so it gains nothing if it defeats this limit.
44. As an operator, I want to list the permitted tool servers and tools in configuration, so that the agent can call only what I permit.
45. As an operator, I want the tool gateway to keep the credentials, so that neither the model, the eval code nor the sandbox can see them.
46. As an operator, I want eval code stopped after 60 seconds, so that an endless loop does not hold the run.
47. As an operator, I want a tool server that is not available to cause a clear error in eval code and not a failed run, so that the agent can continue with other work.

### Reliability

48. As an operator, I want a failed model call tried again up to 3 times with backoff, so that a short provider fault does not fail the run.
49. As an operator, I want no automatic second attempt for execute or eval, so that side effects do not occur two times.
50. As an operator, I want a run stopped at 200 model calls, so that an agent that makes no progress does not spend without limit.
51. As an operator, I want a tool error returned to the model as a tool result, so that the agent can recover and the run does not fail.
52. As an operator, I want long conversations summarized automatically, so that a thread does not fail when the context is full.

### Observability

53. As an operator, I want one trace for each run, so that I can see all its steps in order.
54. As an operator, I want a span for each model call with the model name and the token counts, so that I can find cost and latency.
55. As an operator, I want a span for each execute and eval call with its duration and result state, so that I can find slow or failed tool calls.
56. As an operator, I want a span for each gateway tool call, so that I have an audit record of all external actions.
57. As an operator, I want the thread ID on all spans, so that I can find all runs of one thread.
58. As an operator, I want metrics for token usage and operation duration, so that I can make dashboards and alerts.
59. As an operator, I want prompts, commands and output kept out of spans unless I set a flag, so that secrets do not go to my telemetry backend by default.
60. As an operator, I want telemetry sent through OTLP to an endpoint that I configure, so that I can use any backend.
61. As an operator, I want a resumed run linked to the trace of the interrupted run, so that I can see the crash and the recovery together.
62. As an operator, I want the harness to operate when no telemetry endpoint is available, so that a telemetry fault does not stop the agent.

### Setup

63. As an operator, I want one configuration file for the model, the sandbox image and the tool servers, so that I change behaviour in one place.
64. As an operator, I want one command that starts Postgres, OpenSandbox and a local trace viewer, so that I can use the harness on one machine.
65. As an operator, I want to set up and run the harness with Docker only, so that I do not install Node.js or other tools on my machine.
66. As an operator, I want the setup to be: copy one example environment file, set the model key, start the services, so that I can do the first run in a few minutes.
67. As an operator, I want the harness CLI to run as a container from the same Docker Compose file, so that one file describes the full system.
68. As an operator, I want a clear error at start when Postgres, OpenSandbox or the model key is missing, so that I do not find the fault in the middle of a run.

### Repository

69. As a contributor, I want a README that says what the harness is, its status and where the glossary, the decisions and the spec are, so that I can orient myself in a few minutes.
70. As a contributor, I want generated files, dependencies and local environment files ignored by git, so that they are never committed by accident.
71. As an operator, I want secrets kept out of the repository, so that a key cannot leak through git history.
72. As a contributor, I want the same line endings, indentation and final newline on each machine, so that diffs show only real changes.
73. As a contributor, I want one commit message convention and one branch flow, so that the history is easy to read.
74. As a contributor, I want each pull request checked automatically, so that `main` always passes the type check, the lint, the format check and the tests.

## Implementation Decisions

### Foundation

- TypeScript 7 on Node.js 26 LTS, with `pnpm`, `oxlint` for lint and `oxfmt` for format.
- The agent is built with LangChain Deep Agents (`createDeepAgent`) on LangGraph. See ADR 0001.
- One Anthropic model, `claude-sonnet-5-5`. A fallback model is out of scope.
- The LangGraph Postgres checkpointer is the only state store of the harness. There is no LangGraph Agent Server and no LangSmith.
- The CLI process is the agent process. There is no daemon. The commands are `run "<prompt>" [--thread <id>]`, `resume <thread>` and `end <thread>`.

### Repository

- The repository is the private GitHub repository `stavelmashally/minimal-harness`. Its issues are the issue tracker. The default branch is `main`.
- The first commit contains the glossary, the ADRs, the spec, the README and the repository files below.
- Git ignores dependencies, build output, test output, local environment files, editor files and operating system files.
- Secrets are never committed. Only an example environment file with empty values is in the repository.
- A git attributes file sets text files to LF line endings and marks the lock file as generated.
- An editor configuration file sets the indentation, the charset and the final newline.
- Commit messages follow Conventional Commits. Work goes through a branch and a pull request, with no direct commits to `main` after the first commit.
- The README contains: what the harness is, its status, the links to the glossary, the ADRs and the spec, and the commit and branch rules. The walking skeleton adds the setup and the first run.
- A GitHub Actions workflow runs the type check, the lint, the format check and the tests on each pull request and on `main`. It comes with the toolchain in the walking skeleton.
- A licence is not selected. The repository is private, and the owner decides the licence before it becomes public.

### Setup and run with Docker

- Docker is the only requirement on the machine of the operator. Node.js on the host is necessary only for development of the harness.
- One Docker Compose file describes the full system: Postgres, OpenSandbox, Jaeger and the harness.
- The harness has a container image that the Compose file builds. The operator runs the CLI as a one-off container, for example `docker compose run --rm harness run "<prompt>"`.
- The setup is three steps: copy the example environment file, set the model key, start the services.
- The services have health checks, and the harness container waits for them.
- Postgres data is in a named volume, so threads survive a restart of the services.
- The README gives the setup and the first run.

### Modules

- **CLI**: parses the commands, prints the event feed of a run, and sets the exit code from the final state of the run.
- **Thread runner**: starts and resumes runs on a thread, applies the run limits, and owns the mapping from thread to sandbox.
- **Sandbox backend**: a Deep Agents sandbox backend for OpenSandbox, written on `BaseSandbox`. It implements command execution and file upload and download. It hides the OpenSandbox SDK from the other modules.
- **Process manager**: implements the yield window and background commands. All command state (ID, status, exit code, log) lives in the sandbox or the OpenSandbox server. No command state lives in harness memory.
- **Command helper**: a small program that the harness installs in each sandbox. The model calls it through execute to wait for, read the output of, or stop a background command. It is a thin client of the command service that OpenSandbox runs in the sandbox, which holds the command state.
- **Interruption guard**: writes an intent record before each execute or eval call, in its own Postgres table beside the checkpointer tables. The tool result that the checkpoint saves when the call returns is the result record. On resume, an intent without a saved result produces an "interrupted, result unknown" tool error and not a second execution.
- **Code runtime**: an `eval` tool that we write on the QuickJS session of the `@langchain/quickjs` package. It gives eval code two bindings, `tools` and `sandbox`. The Deep Agents interpreter middleware is not used, because it has no custom bindings and puts all tool signatures in the system prompt.
- **Tool gateway**: a module in the harness process behind a narrow interface, so that it can become a separate service later. It owns the MCP clients, the allowlist, the argument validation and the credentials, and it records each call.
- **Telemetry**: a LangChain callback handler that we write, plus spans from the tool gateway and the process manager.
- **Configuration**: one typed configuration file for the model, the sandbox image, the tool servers and the limits. Secrets come from environment variables only.

### Tool surface

- The model sees exactly two tools, with the built-in names `execute` and `eval`.
- All other Deep Agents default tools (file tools, todo list) are hidden from the model with a harness profile. The subagent tool is hidden in the same way, because Deep Agents does not permit the removal of its middleware. The harness profile is a global registry with the provider and the model as its key.
- The Deep Agents filesystem middleware stays in place, because Deep Agents does not permit its removal. Its offload of large tool output is not used, because it writes outside the workspace and its notice names a hidden tool. The process manager cuts large output itself and points the model to the log file of the command.
- Gateway tools are never registered as agent tools.

### execute and background commands

- The yield window is 30 seconds. It is a configuration value, not a model argument.
- The process manager starts each command as an OpenSandbox background command and polls its status for the yield window.
- If the command ends in the yield window, execute returns the output and the exit code.
- If not, execute returns the command ID, the output so far and the log path. The command continues as a background command.
- All output of each command goes to a log file in the sandbox.
- Wait, output and stop for a background command go through execute and the command helper. A wait obeys the yield window.
- There is no automatic wake-up of a run when a background command ends. The model polls.
- All commands start in `/workspace`.

### eval, bindings and the tool gateway

- Eval code runs in QuickJS in the harness process, with a limit of 60 seconds of wall-clock time. The limit includes the time that the code waits for a gateway tool.
- The code runtime is a worker thread of the harness process. The harness ends the thread at the limit, so code that hangs or crashes the VM cannot stop the harness. The thread has no environment variables. If the thread stops for any reason, the eval call gets a tool error that says the variables are lost, and the next call starts a new thread. Eval calls of one run go one at a time.
- Eval output is cut at 20,000 characters, with a notice. A thrown value of any type, a BigInt, a function or a cyclic object becomes text or a tool error, never a harness error.
- Variables in the code runtime last for one run only. Durable data belongs in the workspace.
- The `tools` binding exposes the permitted gateway tools as async functions grouped by server, plus a `describe` function that returns typed signatures on demand.
- The `sandbox` binding refuses a path outside `/workspace` for eval code alone. A command that the model runs in the same sandbox at the same time can defeat the check, and gains nothing by it, because a command can already reach every file of the sandbox. The host is protected in all cases. The binding does not run commands.
- The system prompt lists the tool server names with one line each. It does not contain tool signatures.
- The tool gateway validates arguments against the tool schema before each call.
- The allowlist of servers and tools comes from the configuration file.
- Credentials are static tokens from environment variables. They stay in the tool gateway.
- On resume after a crash during eval, the model gets the list of gateway tool calls that completed, from the records of the tool gateway.

### Sandbox lifetime

- One thread owns one sandbox. The harness creates it on the first use.
- The harness sets the sandbox lifetime to 24 hours at the start and at the end of each run.
- If the sandbox of a thread is gone, the harness creates a new one, installs the command helper, and adds a notice for the model that the workspace is reset.
- `end <thread>` destroys the sandbox.
- The sandbox has open outbound network access and no harness secrets.
- Pause and snapshot of a sandbox are not used.

### Limits and errors

- Model calls: up to 3 attempts with backoff.
- execute and eval: no automatic second attempt.
- A run stops at 200 model calls.
- Tool errors go back to the model as tool results.
- Deep Agents context summarization stays on.

### Observability

- Spans follow the OpenTelemetry `gen_ai` semantic conventions: `invoke_agent` for a run, `chat` for a model call, `execute_tool` for execute, eval and each gateway tool call.
- The conventions are pinned at `semantic-conventions-genai` v0.1.0. Names that the npm conventions package does not have are string constants in the telemetry module.
- Metrics: the input-token and output-token histograms for model calls, and the duration histograms for model calls, tools and the run, with the names of that version.
- The thread ID is the conversation ID attribute on all spans.
- Content capture (prompts, command text, output, tool arguments) is off by default and on with the environment variable `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`, as the conventions require.
- Export is OTLP to a configured endpoint. Export faults do not stop a run.
- A resumed run has a span link to the trace of the interrupted run.
- Docker Compose supplies Jaeger, and the harness container sends its telemetry there by default.

### Verified platform facts

Ticket 2 verified the facts that the design depends on. The answers, the package versions and the working Docker Compose settings are in `docs/research/platform-facts.md`. The decisions above already include the changes that the answers caused.

- `run --thread` on a thread that has an interrupted run fails with a clear error that points the operator to `resume`. New input on such a thread would lose results that completed.
- The harness container reaches the sandboxes through the Docker host, so the Compose file gives it the host gateway name. The OpenSandbox server needs an API key from the environment.
- The first sandbox creation is slow when the sandbox images are not on the machine, so the setup pulls them before the first run.
- Node.js 26 does not include corepack. The harness image installs pnpm with npm.

## Testing Decisions

### What makes a good test here

A good test drives the harness the way an operator does and checks what an operator or an external system can see: the CLI output and exit code, the files in the sandbox, the calls that reached a tool server, and the telemetry that reached an OTLP endpoint. It does not check internal state, checkpoint contents or which internal function ran.

### The seam

There is one test seam: the **CLI**. Tests start the CLI as a child process against a real Postgres and a real OpenSandbox.

Two external boundaries are replaced, each through configuration and not through internal mocks:

- **The model**: a scripted model that returns a fixed sequence of tool calls and text. This makes each run deterministic.
- **The tool servers**: a local test MCP server that records the calls it gets.

Telemetry is checked with a local OTLP receiver that collects the spans and metrics.

### What is tested

- **Kill tests** (the acceptance test for durability). The test stops the CLI process with `kill -9`, then runs `resume`, in four cases:
  1. During a model call: the run completes, and the model call is made again.
  2. During a command: the command did not run two times (a counter file in the workspace has the value 1), and the model got the interrupted error.
  3. During a background command: the command ran to its end, and the agent can read its result after the resume.
  4. During eval: the test MCP server got each call one time, and the model got the list of completed calls.
- **Yield window**: a fast command returns a result; a slow command returns a command ID; wait, output and stop operate through execute.
- **Sandbox lifetime**: a second run on a thread finds the files of the first; a thread whose sandbox was destroyed gets a new sandbox and the reset notice; `end` destroys the sandbox.
- **Tool gateway**: a permitted tool is called; a tool that is not on the allowlist is refused; incorrect arguments give an error to the eval code; no credential appears in the eval result, the sandbox or the telemetry.
- **Workspace boundary**: eval code alone cannot read or write outside `/workspace`; a command in the sandbox cannot make a binding call hold more host memory or make the call wait longer than its limit. The cleanup after a call takes at most 10 seconds.
- **Limits**: the run stops at the model-call limit; eval code stops at its time limit; a failed model call is tried again.
- **Telemetry**: one trace for each run with the expected span names and the thread ID; token metrics exist; content is absent by default and present with the flag.

### Prior art

None. The repository has no code and no tests. These tests set the pattern.

## Out of Scope

- Multiple tenants, user accounts, quotas and authentication.
- An HTTP API, a daemon, a run queue and a web interface.
- Human approval of commands or of gateway tool calls.
- OAuth flows for tool servers.
- A fallback model and multiple model providers.
- Subagents, a todo tool and model-visible file tools.
- Automatic wake-up of a run when a background command ends.
- Pause, snapshot and restore of a sandbox.
- Durable state for the code runtime.
- Network limits for the sandbox.
- LangSmith, Langfuse and other vendor tracing products.
- A tool gateway as a separate service.

## Further Notes

- Four ADRs in `docs/adr/` record the decisions that are hard to reverse: 0001 (Deep Agents on LangGraph), 0002 (two-tool surface), 0003 (eval in a code runtime with a tool gateway), 0004 (no second execution of an interrupted tool call).
- Deep Agents is in Beta. Pin its version.
