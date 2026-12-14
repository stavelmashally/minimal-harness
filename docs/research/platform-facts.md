# Platform facts verified (ticket #2)

Date: 2026-12-08. Each fact has a label:

- **measured**: I ran an experiment.
- **read source**: I read the package source.
- **docs**: I read the docs only.

All experiments ran in a client container on the Compose network, not on the host. The spike code is in a scratch folder on the operator's machine (`.../scratchpad/spike`). Its README tells how to run each experiment. The next ticket can reuse `compose.yaml`, the sandbox backend, the scripted model and the guard middleware.

## Versions used

| Package or image | Version |
| --- | --- |
| Node.js | 26.9.0 (host), 26.14.0 (`node:26-slim`) |
| pnpm | 10.34.4 |
| TypeScript | 7.0.2. Package `typescript`, CLI `tsc` |
| `deepagents` | 1.17.1 |
| `langchain` / `@langchain/core` | 1.6.10 / 1.5.2 |
| `@langchain/langgraph` | 1.7.7 |
| `@langchain/langgraph-checkpoint-postgres` | 1.2.0 |
| `@langchain/quickjs` | 0.6.7 |
| `@langchain/mcp-adapters` | 2.0.3 (test server: `@modelcontextprotocol/server` 2.4.0) |
| OpenSandbox TS SDK | `@alibaba-group/opensandbox` 1.3.0 |
| OpenSandbox images | `opensandbox/server:release-1.3.0`, `opensandbox/execd:release-1.3.0` (arm64 and amd64) |
| OpenSandbox repository | `opensandbox-group/OpenSandbox` (the old `alibaba/OpenSandbox` redirects here). Latest release 1.3.0. |

Do not use the npm package `opensandbox`. It is a different product (diggerhq, E2B-compatible).

## 1. OpenSandbox: run a command (measured)

```ts
import { ConnectionConfig, Sandbox, SandboxException } from "@alibaba-group/opensandbox";
const config = new ConnectionConfig({ domain: "opensandbox:8090", apiKey });
const sbx = await Sandbox.create({ connectionConfig: config, image: "ubuntu:24.04", timeoutSeconds: 24 * 3600 });
const run = await sbx.commands.run(cmd, { workingDirectory: "/workspace", timeoutSeconds: 30 },
  { onStdout: (m) => ..., onStderr: (m) => ... });
// run.exitCode, run.logs.stdout[] / run.logs.stderr[] ({ text, timestamp }), run.error, run.complete
```

- Streaming: `onStdout` and `onStderr` get chunks while the command runs (SSE). Measured: "out1" at 0.7 s and "out2" at 1.6 s. `commands.runStream()` gives the raw events.
- Exit code: `run.exitCode`. A non-zero exit does not throw. Example for `exit 7`: `exitCode: 7` and `error: { name: "CommandExecError", value: "7" }`.
- Timeout: `timeoutSeconds` is enforced by the server. The process is killed (no process remains). The call returns, it does not throw: `exitCode: -1` and `error.name: "CommandTimeout"`. The output before the kill is kept.
- Working directory: `workingDirectory`. It must exist. If not, `run()` throws `SandboxApiException` ("working directory does not exist"). The harness must create `/workspace` when it creates the sandbox. The default image entrypoint is `tail -f /dev/null`.
- Output size: the SDK and server do not truncate. A 3 MB output came back complete.
- The SDK request timeout is 30 s (`requestTimeoutSeconds`). It covers the wait for response headers, not a stream. The first `Sandbox.create` pulls the sandbox image and the execd image. That took more than 30 s and failed. Pull the images during setup, or set a larger request timeout for `create`.

## 2. OpenSandbox: background commands (measured)

```ts
const bg = await sbx.commands.run(cmd, { background: true, workingDirectory: "/workspace" }); // returns at once; bg.id
await sbx.commands.getCommandStatus(bg.id);           // { id, content, running, exitCode, error, startedAt, finishedAt }
await sbx.commands.getBackgroundCommandLogs(bg.id, cursor); // { content, cursor } — stdout and stderr together; read on from the cursor
await sbx.commands.interrupt(bg.id);                  // stop: running=false, exitCode=-1, error "signal: terminated"
```

- **The state survives a harness crash.** Test: start two background commands, `kill -9` the client process (confirmed dead, ESRCH), start a new process, `Sandbox.connect({ sandboxId })`. The new process read the status while running, read the logs with a cursor, got the final `exitCode: 3`, and stopped the second command.
- The state lives in execd, inside the sandbox. The status is in execd memory. The output is in `/tmp/opensandbox-execd/<id>.output`.
- Limits (read source and measured):
  - execd deletes the record and the log file 24 hours after the command ends.
  - A restart of the sandbox container loses the records and kills the processes. Only the log file stays. Measured with `docker restart`.
  - An unknown ID gives `SandboxApiException` with `code: "INVALID_REQUEST_BODY"` and "command not found: <id>".
- There is no built-in yield window. Build it like this: start every command with `background: true`, poll `getCommandStatus` until it ends or the window ends, then read `getBackgroundCommandLogs`.
- A program inside the sandbox can read the same state. execd answers on `http://127.0.0.1:44772` (`GET /command/status/<id>`, `GET /command/<id>/logs?cursor=N`, `DELETE /command?id=<id>`). This setup needs no token. Measured with bash `/dev/tcp`, because `ubuntu:24.04` has no curl. So the command helper can be a thin client of this API.

## 3. OpenSandbox: lifetime, reconnect, gone, destroy, files (measured)

```ts
await sbx.renew(24 * 3600);                 // expiresAt = now + N. It can also shorten. The create-time cap does not apply.
const again = await Sandbox.connect({ sandboxId, connectionConfig: config });
await sbx.getInfo();                        // { status: { state: "Running", ... }, expiresAt, createdAt, ... }
await sbx.kill();                           // destroy
await sbx.files.writeFiles([{ path, data: string | Uint8Array }]);
await sbx.files.readFile(path); await sbx.files.readBytes(path); await sbx.files.getFileInfo([path]);
```

- `timeoutSeconds: null` on create means no expiry (manual cleanup).
- Gone sandbox (destroyed, expired or unknown ID): `getInfo()` and `Sandbox.connect()` throw `SandboxException` with `error.code === "DOCKER::SANDBOX_NOT_FOUND"`. The prefix is the runtime name, so match the suffix `SANDBOX_NOT_FOUND`.
- After expiry, a command on an old `Sandbox` object fails with `TypeError: fetch failed`, not a typed error. Check with `getInfo()` or `connect()` before you use a sandbox again.
- A missing file gives `code: "FILE_NOT_FOUND"`.

## 4. Deep Agents: tools the model sees, sandbox backend (measured + read source)

Model calls were driven by a scripted chat model. It records the tools bound to each model call.

- Default `createDeepAgent` with a sandbox backend. Bound tools: `ls, read_file, write_file, edit_file, delete, glob, grep, execute, task`. There is no todo tool in 1.17.1.
- With the profile below, the bound tools on every model call were exactly `execute, eval`.
- A call to a hidden tool is refused at the tool boundary: "Error: read_file is not available."

```ts
registerHarnessProfile("anthropic:claude-sonnet-5-5", {   // key = "provider:model" or "provider"
  excludedTools: ["ls", "read_file", "write_file", "edit_file", "delete", "glob", "grep", "task"],
  generalPurposeSubagent: { enabled: false },
});
```

- A profile is not an argument of `createDeepAgent`. It is a global registry keyed by provider and model. Deep Agents finds it from the model instance: `ChatAnthropic` maps to `"anthropic"`, plus `model.modelName`.
- The scripted test model must also have a key. In the spike, it has `modelName = "scripted:v1"`, and the profile is registered under `"scripted"`.
- `FilesystemMiddleware` and `SubAgentMiddleware` cannot be removed (`REQUIRED_MIDDLEWARE_NAMES`). The `task` tool is hidden, not removed.
- Sandbox backend: extend `BaseSandbox` from `deepagents`. Required members:
  - `readonly id: string`
  - `execute(command: string): Promise<ExecuteResponse>`
  - `uploadFiles(files: [path, Uint8Array][]): Promise<{ path, error }[]>`
  - `downloadFiles(paths: string[]): Promise<{ path, content: Uint8Array | null, error }[]>`
  - `error` is `"file_not_found" | "permission_denied" | "is_directory" | "invalid_path" | null`.
  - `BaseSandbox` builds ls, read, grep, glob, write and edit from `execute`.
- `ExecuteResponse = { output: string; exitCode: number | null; truncated: boolean }`.
- The `execute` tool schema is `{ command: string }` only. Deep Agents adds no timeout. It formats the result as `<output>\n[Command failed with exit code N]`.
- Offload: Deep Agents offloads an `execute` result larger than 80,000 characters (20,000 tokens × 4) to `/large_tool_results/<tool_call_id>.txt` with `backend.write`. The model gets a notice with a head and tail preview. Measured with 120,000 characters.
- The offload notice tells the model to use `read_file`, but `read_file` is hidden. The file is also outside `/workspace`. See the conflicts.

## 5. QuickJS (`@langchain/quickjs` 0.6.7) (measured + read source)

The README in the package is out of date (`createQuickJSMiddleware`, `js_eval`). The real API is `createCodeInterpreterMiddleware(options)`:

- Tool name: `eval` by default (`toolName` option). Measured: the model saw `eval`.
- `ptc`: an array of tool names or tool instances. Instances do not have to be agent tools, so the model does not see them. They appear in eval code as flat async functions `tools.<camelCaseName>(input)` that return a string. Measured: two parallel host calls of 300 ms each took 316 ms. A host tool error becomes a rejected promise that the code can catch.
- No other custom globals. There is no `sandbox` object, no nested `tools.<server>.<tool>`, and no prelude option.
- The middleware also adds the TypeScript signatures of all `ptc` functions to the system prompt. It always does this, even with `systemPrompt` set.
- Time limit: `executionTimeoutMs` (default 5000). It counts only time spent running JavaScript. Time spent waiting for host calls is not counted. Measured with a 1 s limit: `while(true){}` was stopped ("InternalError: interrupted"). A 3 s wait on a host call completed (3001 ms).
- Other limits: `memoryLimitBytes` (64 MB), `maxPtcCalls` (256 per eval), `maxResultChars` (4000).
- State: variables last between `eval` calls in the same run. Measured: `kept + 1` gave 43. The middleware deletes the session in `afterAgent`, so state lasts one run. That agrees with the spec.
- Host access: none. Measured: `fetch`, `require`, `process` and `setTimeout` are `undefined`.
- **Alternative, proven:** our own `eval` tool on `ReplSession` from the same package.
  - Flat host functions go in through `new ReplSession(id, { tools })`.
  - A trusted prelude (one `session.eval` at session start) builds frozen `tools.<server>.<tool>(args)`, `tools.describe(server, tool)` and `sandbox.readFile/writeFile` over the flat functions.
  - Measured: calls, describe, read and write, a refused path outside `/workspace`, a tool error caught in eval code, no wrapper for a server that is not on the allowlist, and frozen bindings.
  - Wall-clock limit: race `session.eval()` against a timer, then `ReplSession.deleteSession(id)`. Measured: it stopped at 1.5 s while a host call still waited, and a new session worked after that.
  - Code shape: `src/quickjs-bindings.ts` in the spike.

## 6. LangGraph + Postgres checkpointer after kill -9 (measured)

Setup: `PostgresSaver.fromConnString(url)` with `setup()`. One model turn with two parallel tool calls: `quick_effect` (0.2 s) and `slow_effect` (20 s). Each tool body adds a line to a counter file. The process was killed with SIGKILL while `slow_effect` ran.

- State after the kill: `getState().next = ["tools"]`. One task has a result, saved as a pending write. One has none.
- `agent.invoke(null, { configurable: { thread_id } })` is the supported resume. It does not call the model again. It runs only the tool that did not finish. Result: `quick_effect` ran 1 time, `slow_effect` ran **2 times**. So LangGraph runs an interrupted tool again, as ADR 0004 expects.
- A new user message instead of `null` loses the pending writes. The result of the finished `quick_effect` is lost. The Deep Agents `PatchToolCallsMiddleware` adds "Tool call X did not complete - no result was recorded" for both calls. No tool ran again.
- Interruption guard: a `wrapToolCall` middleware (`createMiddleware` from `langchain`).
  - Before `handler(request)`, it writes an intent row (`thread_id`, `tool_call_id`) to Postgres. After the handler, it writes the result.
  - Thread ID: `request.runtime.configurable.thread_id`. The tool call ID is the same after the resume.
  - Measured with the guard: on resume, the guard found "intent without result" and returned an error `ToolMessage`. `slow_effect` ran **1 time**. The model got "interrupted... result unknown... not run again".
  - If a result row exists, the guard returns the saved result. This covers a crash after the tool ended but before the checkpoint.

## 7. OpenTelemetry `gen_ai` conventions (docs, primary source)

Source: the GenAI conventions moved to a new repository, `open-telemetry/semantic-conventions-genai`, release **v0.1.0** (2026-11-21). Status: **Development**. Nothing is stable. `semantic-conventions` v1.45.0 has only redirects for gen_ai. `OTEL_SEMCONV_STABILITY_OPT_IN` is removed for gen_ai.

| Span | `gen_ai.operation.name` | Span name | Kind |
| --- | --- | --- | --- |
| Run | `invoke_agent` | `invoke_agent {gen_ai.agent.name}` (or `invoke_agent`) | INTERNAL (in-process agent) |
| Model call | `chat` | `chat {gen_ai.request.model}` | CLIENT |
| execute, eval, gateway tool | `execute_tool` | `execute_tool {gen_ai.tool.name}` | INTERNAL |

Attributes:

- Model call:
  - `gen_ai.provider.name` (Required; `anthropic`). `gen_ai.system` is deprecated.
  - `gen_ai.request.model`, `gen_ai.response.model`.
  - `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens`. `cache_creation` is renamed to `cache_write`.
  - `gen_ai.response.finish_reasons`.
- Tool: `gen_ai.tool.name` (Required), `gen_ai.tool.call.id`, `gen_ai.tool.type`.
- All spans:
  - `gen_ai.conversation.id`. Put the thread ID here.
  - `gen_ai.agent.name`, if low cardinality.
  - `error.type` when the operation fails.

Metrics:

- `gen_ai.client.token.usage` and `gen_ai.token.type` are **removed** in v0.1.0.
- Token usage: histograms `gen_ai.client.inference.operation.input_tokens` and `gen_ai.client.inference.operation.output_tokens`, unit `{token}`. There are also counters `gen_ai.client.inference.usage.*`.
- Duration: histograms with unit `s`.
  - `gen_ai.client.inference.duration` for model calls.
  - `gen_ai.execute_tool.duration` for tools.
  - `gen_ai.invoke_agent.duration` for the run.
  - `gen_ai.client.operation.duration` still exists, but SHOULD NOT be used for model calls or tools.

Content capture:

- Opt-in attributes:
  - Model call: `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`.
  - Tool: `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`.
- Alternatively, the event `gen_ai.client.inference.operation.details`.
- The opt-in is normative. If it is an environment variable, its name MUST be `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`. Values: `NO_CONTENT` (default), `SPAN_ONLY`, `EVENT_ONLY`, `SPAN_AND_EVENT`.

The npm package `@opentelemetry/semantic-conventions` 1.45.0 (`/incubating`) still has the old names. For example, it has `METRIC_GEN_AI_CLIENT_TOKEN_USAGE` and the `cache_creation` name, and it does not have the new metrics. Use it only for the names that did not change. Write the rest as string constants.

## 8. Node.js 26 and TypeScript 7 (measured)

- All packages above install with pnpm and run on Node 26 (host 26.9.0 and `node:26-slim` 26.14.0).
- Node 26 runs `.ts` files directly (type stripping). The spike runs that way.
- `tsc` 7.0.2 checks all spike code with zero errors, also with `--skipLibCheck false`. Options: `module`/`moduleResolution: nodenext`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noEmit`.
- One typing problem: `getState()` on a Deep Agent has the type `never`. This also happens with TypeScript 5.9, so it is not caused by TypeScript 7. Use a cast to `StateSnapshot`.
- `@langchain/mcp-adapters` 2.0.3 works on Node 26: it listed and called a tool of a stdio MCP server, and wrong arguments were refused. The new API is `new MCPAdapter({ servers })` with `listTools()`. Tool names get the server prefix (`test_post_message`).
- Node 25 and later do not include corepack. The harness Dockerfile must install pnpm another way, for example `npm i -g pnpm@10.34.4`.

## OpenSandbox in Docker Compose (measured)

A client container on the Compose network created sandboxes and ran commands in them. All experiments above ran that way. The working service definition (full file in the spike, `compose.yaml`):

```yaml
configs:
  opensandbox-config:
    content: |
      [server]
      host = "opensandbox-api"   # an alias on the default network only (issue #23; was 0.0.0.0)
      port = 8090
      api_key = "..."            # or OPENSANDBOX_INSECURE_SERVER=YES; the server needs one of the two
      [proxy]
      resolve_internal = true    # the server calls execd at the sandbox IP (issue #23; was false)
      [runtime]
      type = "docker"
      execd_image = "opensandbox/execd:release-1.3.0"
      [docker]
      network_mode = "${COMPOSE_PROJECT_NAME}_sandboxes"   # shared with the server (issue #23; was "bridge")
      host_ip = "host.docker.internal"   # host part of the endpoint URLs the server returns
      port_range_min = 10000             # issue #23; was 41000 to 41999
      port_range_max = 24999
      [ingress]
      mode = "direct"
services:
  opensandbox:
    image: opensandbox/server:release-1.3.0
    extra_hosts: ["host.docker.internal:host-gateway"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock   # how the server reaches the Docker daemon
      - opensandbox-state:/root/.opensandbox
    configs: [{ source: opensandbox-config, target: /etc/opensandbox/config.toml }]
    environment: { SANDBOX_CONFIG_PATH: /etc/opensandbox/config.toml }
    healthcheck: { test: ["CMD", "python", "-c", "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8090/health')"] }
  harness:
    extra_hosts: ["host.docker.internal:host-gateway"]   # required: the SDK calls the sandbox at host.docker.internal:<port>
    environment: { OPENSANDBOX_DOMAIN: "opensandbox:8090" }
```

How the traffic goes:

- The harness calls the server at `opensandbox:8090` on the Compose network.
- The server creates each sandbox on the Compose network `sandboxes`, which the server also joins. It publishes the execd port of each sandbox on the host too, but the harness does not use that port.
- The harness uses the server proxy (`useServerProxy: true`). The server calls execd at `<sandbox IP>:44772`.
- Before issue #23, the sandboxes were on Docker's default bridge network, and the server called `host.docker.internal:<host port>/proxy/44772`. See the next section for why this changed.
- The upstream example file uses `opensandbox/server:release-1.1.0` and an Aliyun execd image. Use the 1.3.0 Docker Hub images above.

Security note (read source, not tested further):

- By default, the sandbox ports are published on all host interfaces (`publish_host = "0.0.0.0"`).
- In this setup, execd has no access token. Other machines on the operator's network can maybe call execd.
- `[docker].publish_host` limits this. Docker Desktop (measured, server in a container): `127.0.0.1` works, and `docker ps` shows `127.0.0.1:<port>->44772/tcp`. A value of `172.17.0.1` fails there with "can't assign requested address". On Linux (GitHub runner, measured): `127.0.0.1` fails, because the server reaches `host.docker.internal` (the bridge gateway) and the port is not on it. The server image documents the bridge gateway for a server in a container. The setup script picks the value.

## OpenSandbox faults in CI (issue #23, measured)

The CI `test` job failed about one time in three with OpenSandbox errors. There are two causes. `scripts/sandbox-stress.ts` reproduces both without the harness: it creates sandboxes, runs one foreground and one background command in each, and keeps 22 alive.

**1. Host-port conflicts at sandbox creation.**

- The server picks each host port at random in `[docker].port_range_min` to `port_range_max`, then probes it with a socket bind (`port_allocator.py`, read source). The server runs in a container, so the probe runs in the network namespace of the server and sees no host port. Measured: the probe says "free" for both ports of a live sandbox.
- Docker then refuses a port that another sandbox holds (`Bind for 172.17.0.1:41118 failed: port is already allocated`). The server tries 3 times with new ports, then fails the creation with `DOCKER::SANDBOX_START_FAILED` (HTTP 500).
- With 2 ports for each sandbox in a range of 1000 and up to 25 live sandboxes, a model of random picks predicts 43 conflicts in the 16 failed CI runs; the server logs show 56. A churn of 400 creations with 22 live sandboxes gave 34 conflicts, as the model predicts. 3 conflicts in a row failed 3 creations in 5300 churn cycles.
- The ephemeral port range (Linux 32768 to 60999) is not the cause: "port is already allocated" is the error of the Docker port table, not of the kernel.
- Fix: a range of 15,000 ports (10000 to 24999). The chance of a conflict for each attempt falls by 15 times, and of 3 in a row by more than 3000 times.

**2. A command stream that ends with no terminal event.**

- Errors: `Foreground command stream ended without a terminal event` and `OpenSandbox did not return a command ID` (the background form of the same fault).
- The old path to execd had a second hop inside the sandbox: execd serves `/proxy/44772/...` with a Go `httputil.ReverseProxy` to itself (`components/execd/pkg/web/proxy.go`, read source).
- Measured in the execd log of each faulted sandbox: `httputil: ReverseProxy read error during body copy: read tcp 127.0.0.1:...->127.0.0.1:44772: use of closed network connection`, then `[Recovery] panic recovered: net/http: abort Handler`. The gin recovery catches the abort, so the response ends as a normal chunked stream. The client gets 200 with only the `init` and `ping` events, or no event.
- The OpenSandbox server does not cause it. A packet capture shows that the first FIN comes from the sandbox side, after the cut.
- The command runs on: execd runs every command in a context that is not the context of the request (`runtime/ctrl.go`, read source).
- Rate with the old path: 13 faults in 3800 churn cycles (7600 streams). With `resolve_internal = true` the server calls execd directly, with no second hop: 0 faults in 1500 cycles, then 0 in 3000 cycles with the final `compose.yaml`. The final range gave 13 port conflicts in 2400 cycles, all recovered by the server, and no failed creation.
- The sandboxes must not reach the server API on the shared network. The server listens on the alias `opensandbox-api` of the default network only. Measured from inside a sandbox on a GitHub runner, with the old and the new `compose.yaml`: no address of the server answers (refused on `sandboxes`, dropped on the default network, nothing on the bridge gateway). On Docker Desktop, both files let a sandbox reach the API through `host.docker.internal` and through the IP address of the server on the default network. Without the key, `/health`, `/version`, `/docs` and `/openapi.json` answer, and the proxy route (`/sandboxes/<id>/proxy/<port>`) answers for a sandbox ID that exists (issue #34).

## Conflicts with the spec

1. **Code runtime.**
   - Spec: "the Deep Agents QuickJS interpreter. It gives eval code two bindings, `tools` and `sandbox`."
   - Fact: the middleware has no custom bindings and puts all `ptc` signatures in the system prompt. Its time limit does not count waits for host calls.
   - Proposed change: use the fallback in the spec. `eval` is a tool that we write on `ReplSession` from `@langchain/quickjs`. A trusted prelude builds `tools.<server>.<tool>`, `tools.describe` and `sandbox`. A wall-clock deadline of 60 s disposes the session. The tool name stays `eval`. Proven in the spike.
2. **Eval time limit.**
   - Spec: "stopped after 60 seconds".
   - Fact: `executionTimeoutMs` counts only JavaScript execution time.
   - Proposed change: the 60 s is wall-clock time, enforced by our tool (see 1). Also keep `executionTimeoutMs` as a CPU limit.
3. **Command state.**
   - Spec: "If it cannot hold the command state, the command helper holds it in the sandbox."
   - Fact: OpenSandbox execd holds it, and it survives a harness crash. Limits: it is lost on a sandbox container restart, and execd deletes it 24 h after the command ends.
   - Proposed change: the process manager uses the execd background API as the only command state. Every command starts with `background: true`. The yield window is a poll on `getCommandStatus`. The command helper is a thin client of execd on `127.0.0.1:44772` for wait, output and stop. The log path is `/tmp/opensandbox-execd/<id>.output`. A command ID that execd does not know gives a clear "command record lost" message.
4. **Subagent tool.**
   - Spec: "The subagent tool is removed."
   - Fact: `SubAgentMiddleware` is required and cannot be removed.
   - Proposed change: "The `task` tool is hidden with the harness profile, and the general-purpose subagent is disabled." The ADR 0002 text "hidden from the model or removed" is already correct.
5. **Harness profile mechanism.**
   - The spec assumes a profile per agent.
   - Fact: profiles are a global registry keyed by `provider:model`.
   - Proposed change: add to the spec that the harness calls `registerHarnessProfile` for the configured model key. The scripted test model needs its own key.
6. **Large output offload.**
   - Spec: Deep Agents "still does the offload of large command output to a file."
   - Fact: the offload goes to `/large_tool_results/`, outside `/workspace`. Its notice tells the model to use `read_file`, which is hidden. The `sandbox` binding cannot read the file.
   - Proposed change: the process manager limits the `execute` result itself, below 80,000 characters. It adds the head and tail and a notice that names the command log, which the model reads with `execute`. The Deep Agents offload stays only as a fallback.
7. **Resume rule.**
   - Spec: `run "<prompt>" --thread <id>` starts a new run on an existing thread.
   - Fact: on an interrupted thread, new input loses the results of parallel tool calls that finished.
   - Proposed change: if `getState().next` is not empty, `run --thread` stops with an error that tells the operator to use `resume`. (The other option is to resume first, then add the prompt.) `resume` is `invoke(null, { configurable: { thread_id } })`.
8. **State store.**
   - Spec: "The LangGraph Postgres checkpointer is the only state store."
   - Fact: a checkpoint cannot hold an intent record before a tool runs. The guard needs its own table. The gateway call records for eval resume also need a table.
   - Proposed change: "Postgres is the only state store: the checkpointer tables plus a tool-call record table (intent, result, gateway calls)."
9. **Metrics.**
   - Spec: "Metrics: token usage and operation duration, as the conventions specify."
   - Fact: `gen_ai.client.token.usage` is removed.
   - Proposed change: name the metrics in the spec:
     - `gen_ai.client.inference.operation.input_tokens` and `gen_ai.client.inference.operation.output_tokens` (`{token}`).
     - `gen_ai.client.inference.duration`, `gen_ai.execute_tool.duration` and `gen_ai.invoke_agent.duration` (`s`).
     - Pin semconv-genai v0.1.0, because it is in Development.
10. **Content capture flag.**
    - Spec: "on with an environment flag".
    - Proposed change: use the normative name `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`, with `NO_CONTENT` as the default and `SPAN_ONLY` to turn it on.
11. **Setup.** These are not conflicts, but the spec must say them:
    - The setup pulls `opensandbox/execd:release-1.3.0` and the sandbox image before the first run, because the first `Sandbox.create` otherwise exceeds the 30 s SDK timeout.
    - The harness creates `/workspace` when it creates a sandbox.
    - The harness container needs `extra_hosts: host.docker.internal:host-gateway`.
    - The OpenSandbox server needs `api_key` (or `OPENSANDBOX_INSECURE_SERVER=YES`).

## Not verified

- A crash during a model call. I did not run it. From the LangGraph behaviour above, `invoke(null)` runs the unfinished model node again.
- `publish_host` hardening of sandbox ports in the Compose topology.
- A real Anthropic model. There is no key on this machine, so I did not confirm the profile key `anthropic:claude-sonnet-5-5` with `ChatAnthropic`. The lookup code maps `ChatAnthropic` to `"anthropic"` (read source).


## Trajectory callbacks

Tested on 2026-12-14 with Node 26.9.0, deepagents 1.17.1, langchain 1.6.10,
@langchain/core 1.5.2, @langchain/langgraph 1.7.7 and @langchain/openrouter 0.4.26.

- **Measured.** I attached a second callback to the runner and inspected the
  request body at fetch. I used the normal `agent.stream` path with
  `streamMode: "updates"`. I asked `openai/gpt-4.1-nano` to reply with OK.
  The single HTTP request had `stream: false`. The run completed.
- **Measured.** At `handleLLMEnd`, `llmOutput.tokenUsage` had 651 prompt tokens,
  3 completion tokens and `cost: 0.0000663` USD. The raw details included
  cached, cache write and reasoning tokens. All three were zero.
  `generations[0][0].message.id` held the OpenRouter generation ID with the
  prefix `gen-`. The field `response_metadata.id` was absent.
- **Measured.** A scripted step with `failTimes: 1` and two attempts gave
  `handleChatModelStart(A)`, `handleLLMError(A)`, `handleChatModelStart(B)`
  and `handleLLMEnd(B)`. The starts had the same parent run ID and graph
  step 5. Match each end by its own run ID. Increase the attempt number
  only after a failure with the same parent. The compaction test showed
  that a successful summary can share a parent with the next inference.
  The scripted message ID had the prefix `run-`. It is a local ID.
- **Read source.** In `@langchain/openrouter/dist/chat_models/index.js`,
  `_generate` returns the raw usage as `llmOutput.tokenUsage`.
  `_streamResponseChunks` converts the usage to token metadata.
  The runner needs no extra request for cost with these versions.
