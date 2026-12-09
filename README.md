# Minimal Harness

Minimal Harness is a single-tenant, self-hosted agent harness. The agent works through a computer, not a toolbox: the model sees two tools only, `execute` for shell commands in a sandbox and `eval` for code that calls external tools. A thread survives a crash of the harness process, and all activity is visible as OpenTelemetry traces.

## Status

Version 1 is implemented: all tickets of the [spec](https://github.com/stavelmashally/minimal-harness/issues/1) are merged. There is no release. The open issues list the known problems.

## Set up and first run

You need only Docker with Compose. You do not need Node.js.

1. Create `.env` with generated secrets: `./scripts/setup.sh`
2. Open `.env` and set `ANTHROPIC_API_KEY`.
3. Start the services: `docker compose up -d --wait`

The script keeps the values that `.env` already has, so you can run it again. If the Postgres volume exists from an earlier start, it keeps its old password. For a clean start, run `./scripts/setup.sh` first, then `docker compose down --volumes`, then step 3. Compose needs `.env`, so `down` fails before step 1 when `.env` does not exist.

The first start pulls the images. It takes a few minutes. The services are Postgres, OpenSandbox, Jaeger and a step that pulls the sandbox images. That step pulls only an image that is missing, so a registry fault does not stop a run when the images are on the machine.

Start a run:

```sh
docker compose run --rm harness run "Write hello to hello.txt and show the file"
```

The CLI prints the agent text, each command and its output as they occur. At the start and at the end it prints the thread ID. At the end it prints the state of the run:

```text
thread: 2e77078e-d386-4cca-beba-57f1eea23720
I will make a file in the workspace.
$ pwd && echo hello > hello.txt && cat hello.txt
/workspace
hello

[Command succeeded with exit code 0]
The file hello.txt is in the workspace.
thread: 2e77078e-d386-4cca-beba-57f1eea23720
state: completed
```

### Continue a thread

Give the thread ID to `--thread` to start a new run on the same thread:

```sh
docker compose run --rm harness run "Show the file again" --thread 2e77078e-d386-4cca-beba-57f1eea23720
```

The agent has the full history of the thread. It works in the same sandbox, so it finds the files of the earlier runs. The harness sets the sandbox to expire 24 hours after the start of each run, and again after its end. This holds also when the run fails.

If the sandbox is gone, for example after it expired, the harness creates a new sandbox. The model gets a notice that the workspace is reset. The files of the old sandbox do not return.

A thread ID that does not exist, or that has ended, is a usage error with exit code 2. No sandbox is created.

### After a crash

If the harness process stops during a run, for example after `kill -9` or a power loss, the thread keeps its state in Postgres. Continue the run with `resume`:

```sh
docker compose run --rm harness resume 2e77078e-d386-4cca-beba-57f1eea23720
```

The run continues from the last completed step. A model call that did not finish is made again. A model call or a command that finished is not done again. The CLI prints only what happens after the resume.

A resumed run is a run like any other. It checks the services, it renews the sandbox, it sends its own trace with the same thread ID, and the limit of model calls counts the interrupted run and its continuation together. A background command continues in the sandbox while the harness is down, and the model follows it after the resume. The sandbox expires one lifetime (`sandbox.lifetimeSeconds`) after its last renewal, at the start or the end of a run. A crash skips the renewal at the end, so resume within one lifetime of the start of the stopped run to keep the sandbox. If the sandbox was lost while the harness was down, the harness creates a new one and tells the model that the workspace is reset and that the background commands of the lost sandbox are gone.

A thread is in one of three run states:

| Run state | Meaning | What you can do |
|---|---|---|
| `running` | A process that runs `run`, `resume` or `end` holds the thread now. | Wait. A second `run`, `resume` or `end` on the thread is a usage error (exit code 2). |
| `interrupted` | A process stopped during a run, and nothing holds the thread. | `resume` it, or `end` it to give up the run. `run --thread` is a usage error and points to `resume`. |
| `idle` | The last run ended. | `run --thread` starts a new run. `resume` prints "Nothing to resume" and exits with 0. |

A run that ended with `failed` or `stopped_at_limit` is `idle`, not `interrupted`. Start a new run on the thread.

The harness does not store the run state. A harness process that works on a thread holds a lock in Postgres, and Postgres drops the lock when the process dies. A thread with no lock holder and with work left in its checkpoint is `interrupted`.

The harness saves the checkpoint of each step before the next step starts. If the process stops before the first checkpoint of a new thread, the harness did not save the prompt, and there is nothing to resume. `resume` and `run --thread` can report that the thread does not exist. Start a new run with no `--thread`. The sandbox that the stopped run created is not destroyed. It expires when its lifetime (`sandbox.lifetimeSeconds`) ends. If `resume` replaces a lost sandbox and the process stops before it binds the new sandbox to the thread, the next `resume` creates a different sandbox. The first new sandbox has no thread, and it also expires when its lifetime ends.

#### A command that was running at the crash

The harness never runs a command a second time. Before each `execute` call starts its command, the harness writes an intent record to Postgres (table `tool_call_intents`). The tool result that the checkpoint saves when the call returns is the result record. On `resume`, LangGraph runs again each call that has no saved result. If that call has an intent record, the harness does not run the command. The model gets a tool error for the call. The error says that the harness stopped while the command ran, that the command did not run again, and that its result is not known: the command possibly did not start, completed partly or fully, or still runs in the sandbox. It tells the model to examine the sandbox before it decides what to do. The `resume` command prints the error.

The model, not the harness, decides if it is safe to run the command again. Some cases give the error although the command did not run, or although it completed:

- The process stopped after it wrote the intent record and before the command started. The command did not run.
- The process stopped after the command ended and before the checkpoint saved its result. The command completed, but its output is lost.

A call that returned before the crash keeps its saved result, also when it ran in parallel with an interrupted call. A command that went to the background before the crash has a result (its command ID), so it is not interrupted. If the sandbox was also lost, the model gets the interrupted error and then the notice that the workspace is reset. The error tells the model to find a command that may have started with `bgcmd list`.

The harness does not try a failed `execute` call again. Only model calls are tried again. If OpenSandbox does not return the command ID when a command starts, the state of the command is not known. The model gets a tool error that says that the command possibly started, and that it must look for the command in the sandbox before it starts it again.

#### Eval code that was running at the crash

The harness never runs eval code a second time. An `eval` call gets an intent record before its code starts, in the same way as an `execute` call. On `resume`, an `eval` call that has an intent record and no saved result does not run. The model gets a tool error for the call. The error says that:

- The harness stopped while the call ran or waited to run, and it did not run the code again.
- The return value of the code is lost. The variables of the code runtime are lost, because the resumed run has a new code runtime.
- Files that the code wrote with `sandbox.writeFile` can be in the workspace. The harness has no record of them.
- The code made these gateway tool calls. The list comes from the call records (`gateway_calls`) of that `eval` call, in start order. Each line has the tool server, the tool, the state and the times. `succeeded` shows as "completed", `failed` as "the tool server returned an error", and `started` or `unknown` as "result unknown: the call possibly reached the tool server". A call with no call record did not go out. With no call record at all, the error says "No gateway tool call was started."

An example, for eval code that called three tools and was stopped in the third call:

```text
The tool gateway recorded 3 gateway tool calls of this code (1 completed, 1 returned an error, 1 result unknown), in start order:
1. docs.echo: completed. Started 2026-12-09T05:29:59.013Z, ended 2026-12-09T05:29:59.022Z.
2. docs.fail: the tool server returned an error. Started 2026-12-09T05:29:59.025Z, ended 2026-12-09T05:29:59.031Z.
3. docs.slow: result unknown: the call possibly reached the tool server. Started 2026-12-09T05:29:59.033Z, no end recorded.
```

The model does not get:

- The results of the gateway tool calls. The harness does not store them, and the error says that they are lost.
- The arguments of the calls. The call records hold no arguments, because arguments can hold user data. Calls that ran at the same time can start in a different order than in the code, so for parallel calls to one tool the model cannot tell which arguments went out. The error tells the model to examine the external system before it calls a tool again.

A list of more than 40 calls shows the first 20 and the last 20 calls and the number of hidden calls. The first line gives the number of calls in each state for all calls. So the error stays short also for 1,000 calls.

Some cases give the error although the code did not run, or although it completed:

- The process stopped after the intent record was written and before the code started, for example while the call waited for an earlier `eval` call. No gateway tool call was started.
- The process stopped after the code ended and before the checkpoint saved its result. All calls show their end, but the return value is lost.

### End a thread

```sh
docker compose run --rm harness end 2e77078e-d386-4cca-beba-57f1eea23720
```

`end` destroys the sandbox of the thread and deletes its intent records and call records. You cannot start a run on an ended thread. A second `end` on the same thread succeeds and does nothing. `end` on an `interrupted` thread gives up its run. `end` on a `running` thread is a usage error.

The exit code of the CLI shows the state:

| State | Exit code |
|---|---|
| `completed` | 0 |
| `failed` | 1 |
| Bad arguments, bad configuration, or a service that is not reachable | 2 |
| `stopped_at_limit` | 3 |

`resume` on a thread with no interrupted run is not a failed run. It prints `state: idle` and exits with 0, so you can run it again without harm.

Before a run starts, the CLI checks Postgres, OpenSandbox (with `OPENSANDBOX_API_KEY`) and the model key. `end` checks Postgres and OpenSandbox only, because it never calls the model. The CLI prints one error for each problem, with the name of the service and what to do, and it exits with 2. Nothing starts.

### Limits and errors

- A model call that fails is tried again, with backoff, up to 3 attempts. A fault that is not transient, such as a wrong API key, is not tried again. If all attempts fail, the run has the state `failed`.
- A run stops at 200 model calls with the state `stopped_at_limit`. One model call counts once, also when it starts several tools. The limit holds for one run: a later run on the same thread starts again at zero, also after a run that stopped at the limit or failed. A resume continues the run that stopped, so it does not start again at zero.
- A tool error goes back to the model as a tool result, and the run continues. A command is never run a second time.
- Deep Agents summarizes the conversation when it nears the context window of the model.
- `limits.maxModelCalls`, `limits.modelAttempts` and `limits.retryBackoffMs` in `harness.config.ts` set these values. The backoff doubles on each attempt. A key in the config file that is not a setting, for example `limits.maxModelCall`, is a configuration error.

### The eval tool

`eval` runs JavaScript that the model wrote in an isolated QuickJS runtime. The runtime lives in a worker thread of the harness process, so code that hangs or crashes cannot stop the harness. The CLI prints the code after `js>` and the result on the next lines. Only the value that the code returns goes back to the model, cut at 20,000 characters. A thrown value goes back as a tool error, and the run continues. `console` methods do nothing.

Variables last for one run. After a crash, the resumed run has a new code runtime with no variables. The code has no network, no host files, no host process and no environment variables. It reaches external services only through `tools`, see below. A call that runs longer than `limits.evalTimeoutSeconds` (default 60, at most 86400, wall-clock time) is stopped with a tool error. If the code runtime stops for another reason (for example out of memory), the call also gets a tool error. In both cases the variables of the run are lost, and the next `eval` call starts a new code runtime. Calls run one at a time.

### Tool servers

Eval code reaches external services through the tool gateway. The gateway is part of the harness process. It holds the credentials, so neither the model, nor the eval code, nor the sandbox sees them. The model sees no tool definitions. It sees a list of the tool server names, with one line each, in its instructions. In eval code it calls `tools.<server>.<tool>(args)`, and `tools.describe("<server>")` or `tools.describe("<server>", "<tool>")` returns the typed signatures.

List the tool servers in `harness.config.ts`:

```ts
toolServers: [
  {
    name: "slack", // a valid identifier, the name in `tools.slack`
    description: "Read and post Slack messages.", // one line, goes in the instructions
    url: "http://host.docker.internal:8080/mcp", // a streamable-HTTP MCP server
    tokenEnv: "SLACK_MCP_TOKEN", // the NAME of the variable that holds the bearer token
    tools: ["list_channels", "post_message"], // the allowlist
    timeoutSeconds: 30, // optional, the limit for one call
  },
],
```

- Version 1 supports the streamable-HTTP transport and a static bearer token only. There is no stdio transport and no OAuth.
- The token comes from the environment variable that `tokenEnv` names. The config file never holds the token, and a `token` key is a configuration error. A `url` with a user name or password is also a configuration error. A token must have at least 16 characters. Set the variable in `.env`. The Compose harness service reads `.env`.
- A server with an empty or missing `tools` list exposes nothing. A tool that is not on the list is not in `tools`, and the gateway refuses a call to it again on each call. Argument checks work the same way: the gateway validates the arguments against the input schema of the tool before the call, and a bad call gives an error in the eval code and sends nothing to the tool server. The check runs in a worker thread. A check that runs longer than 2 seconds (for example a schema `pattern` that backtracks) stops, and the call fails without a request. The time that a check waits behind other checks does not count, so the checks after a slow one still pass.
- The gateway connects to a tool server on its first use. A tool server that is down, too slow (`timeoutSeconds`) or without a token gives an error in the eval code, and the run continues. The eval time limit stops a call that is still pending.
- A tool returns its structured result (`structuredContent`) when the server sends one, and its text otherwise. The gateway does not check a result against the output schema of the tool: the result goes to eval code as data, and eval code trusts it no more than the tool server. So no schema of a tool server runs on the harness thread. A tool error is an error in the eval code. A response larger than 4 MiB is an error, and the gateway closes the connection. A result nested deeper than 512 levels is a tool error. A token in an error or a result is cut to `[redacted]`, also as base64, hex or URL-encoded text. The query string of a server `url` is cut the same way.
- `tools.describe` shows a schema that is too large (more than 10,000 schema nodes after `$ref` expansion, or a type longer than 20,000 characters) as `unknown`. The gateway still checks the arguments against the full schema.
- At most 16 gateway calls run at once. The others wait, and the eval time limit also stops a call that waits. A result costs the harness several MB of memory while the gateway reads it, so the bound keeps the memory of many parallel calls flat.
- One eval call can make 1000 calls in total, over `tools` and the `sandbox` binding. The next call fails with an error. The limit is `MAX_HOST_CALLS_PER_EVAL` in `src/code-runtime-protocol.ts`.
- Each call that may reach the tool server has one row in the Postgres table `gateway_calls`: `call_id`, `thread_id`, `tool_call_id` (the `eval` call that made it), `server`, `tool`, `started_at`, `ended_at` and `state`. The row is written as `started` before the request goes out. Then the state becomes `succeeded` (the tool server answered with a result), `failed` (the tool server answered with an error: a JSON-RPC error or a result with `isError: true`), or `unknown` (any other end after the request went out: the eval time limit, `timeoutSeconds`, a lost connection, a malformed result or a response over 4 MiB). An HTTP error status (for example 500) also gives `unknown`, even when its body holds a JSON-RPC error. A row that is `started` or `unknown` is a call that may have reached the tool server and had an effect. No row means that the call did not go out (not permitted, bad arguments, server down). The opposite is not always true: a call that the eval time limit stops just before the send can have an `unknown` row and no request. The row holds no argument, result or credential. After a crash, the interrupted error of the `eval` call lists these rows (see "Eval code that was running at the crash"). `end` deletes the rows of the thread.

The harness container reaches a tool server on the host at `host.docker.internal`, which the Compose file gives it. A tool server in a Docker network needs the harness service on the same network.

#### The sandbox binding

Eval code has one way to reach files: the `sandbox` global. `await sandbox.readFile({ path })` returns the text of a file, and `await sandbox.writeFile({ path, content })` writes a file, makes its missing parent folders, and returns `{ path, bytes }`. A relative path starts in `/workspace`. A file that eval code writes is there for the next `execute` command, and the other way round. Use it to move a large result to a file and keep it out of the model context. The binding has no function that lists, deletes or runs anything.

Only `/workspace` is reachable. The sandbox decides this on the real path of the file, so `..`, an absolute path, and a symbolic link in any part of the path all count. A path that leads outside, or a write to `/workspace` itself, gives an error and does nothing. A path with a control character (such as a newline) is refused. One file has at most 4 MiB (4,194,304 bytes of UTF-8). A larger write or read gives an error and moves nothing. A file that is not valid UTF-8, a directory, and a missing file give their own errors. Many large calls at the same time can make the code runtime stop for lack of memory, and then the eval call gets a tool error.

What the binding guarantees depends on who attacks it:

- **Eval code alone** cannot make a call reach outside `/workspace`. This holds for any path, link, or `..`.
- **A command in the sandbox** runs as root, so it can defeat the check in the sandbox while a call runs, for example with a link that it swaps in, another real directory that it renames to `/workspace`, a program that it replaces, or content that it puts in the place of the call's output. It then gets nothing new: a command can already read and write every file of the sandbox. A hard link inside `/workspace` to a file outside is a file of the workspace.
- **The harness** is protected from both. It reads at most the limit and a short answer from each call, and at most 8 calls of a run move data at the same time; the others wait. A call ends at the eval time limit or after 60 seconds, and then every request of the call to the sandbox ends too. After that, the harness tells execd to stop the command and deletes the files of the call, for at most 10 seconds, and the caller does not wait for this. Nothing that a command does in the sandbox can make a call hold more memory in the harness or wait longer than its limit. At the end of a run, the CLI waits for this cleanup, so a command in the sandbox can keep the CLI running for at most 10 seconds after the run. The one exception is in the sandbox: if execd does not stop the command, the command runs until its own timeout of 75 seconds.

The binding needs `bash` and GNU coreutils in the sandbox image. Without them, a call gives an error that says so.

### Run without a model key

A scripted model can replace the real model. The script in `examples/hello.script.json` makes one file and ends. Set `HARNESS_CONFIG=examples/scripted.config.ts` in `.env`, or on the command line:

```sh
HARNESS_CONFIG=examples/scripted.config.ts docker compose run --rm harness run "make a file"
```

The image holds a copy of `examples/`. After you change a script or add one, build the image again: `docker compose build harness`. A script is a JSON list of steps. Each step is one reply of the model: its `text` and its `toolCalls`. `src/scripted-model.ts` has the full schema.

### Long commands

A command that ends within the yield window returns its output and exit code. The yield window is `sandbox.yieldSeconds` in `harness.config.ts`. It is 30 seconds by default, and the model cannot change it.

A command that is still running at the end of the window continues in the background. `execute` returns its command ID, the output so far and a log file in the sandbox. The log file holds all output of the command. It stays in the sandbox if the harness stops.

The model follows a background command through `execute`, with `bgcmd` in the sandbox: `bgcmd wait <id>`, `bgcmd output <id>` and `bgcmd kill <id>`. A wait ends within the yield window. Output over 24,000 characters is cut in the middle, and the log file has all of it.

A background command does not need the harness process. If the harness stops, the command continues and writes to its log file. After `resume`, the model follows the command with `bgcmd` and gets all of its output and its exit code, also when the command ended while the harness was down. `bgcmd list` shows the ID, the start time and the state of each command in the sandbox. execd, the command service in the sandbox, keeps the state and the log of a command for 24 hours after the command ends.

### Telemetry

The harness sends one OpenTelemetry trace for each run. The trace has a span for the run (`invoke_agent`), a span for each model call (`chat`) and a span for each tool call (`execute_tool`). Each span has the thread ID as `gen_ai.conversation.id`. A model call span has the model and the token counts. The harness also sends metrics for input tokens, output tokens and duration. The names follow the OpenTelemetry `gen_ai` conventions, version 0.1.0 of `semantic-conventions-genai`. No vendor product is involved.

Each gateway tool call has its own `execute_tool <tool>` span, as a child of the span of the `eval` call that made it. This gives an audit record of all external actions in the trace of the run. A gateway span is of kind `CLIENT`, and it has `gen_ai.tool.type` `extension`, `mcp.method.name` `tools/call`, the tool server name as `minimal_harness.tool_server.name`, and, for a call that has a call record, `minimal_harness.gateway.call_id` and `minimal_harness.gateway.call_state` (`succeeded`, `failed` or `unknown`). Use the call ID to find the row in `gateway_calls`. A call that the gateway refused (not permitted, bad arguments, server down) has a span with `error.type` set to the kind of the error (for example `not_permitted` or `tool_error`) and no call ID. A gateway span ends when the call ends, also when the eval time limit stopped the call after the `eval` span ended. Calls of the `sandbox` binding get no span: they do not leave the sandbox of the thread, and up to 1,000 of them in one eval call would hide the external actions.

A resumed run has its own trace. Its `invoke_agent` span has a span link to the `invoke_agent` span of the run that it continues. Each run writes the IDs of its run span to the Postgres table `run_spans` when it starts, so a resume after several crashes links to the run just before it. The spans of a run go out every half second. After `kill -9`, the backend has the spans that ended before the last half second of the killed run. The `invoke_agent` span of the killed run, and the spans that were open at the kill, are lost, so Jaeger shows the trace of the killed run with a missing parent span. The trace of the resumed run shows the link, and an `execute` or `eval` call that was running at the crash is an `execute_tool` span with the status "error" and `error.type` `ToolCallInterrupted`.

In Docker Compose the harness sends traces to Jaeger. Open it at <http://localhost:26686> and choose the service `minimal-harness`. Jaeger takes traces only, so metrics are off by default.

To use another backend, set these variables in `.env`:

- `OTEL_EXPORTER_OTLP_ENDPOINT` is the OTLP/HTTP address of the backend, for example `http://collector:4318`. The standard per-signal variables (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`) work too. The protocol is `http/protobuf`, or `http/json` with `OTEL_EXPORTER_OTLP_PROTOCOL`.
- `OTEL_METRICS_EXPORTER=otlp` turns metrics on in Compose.

With no endpoint set, the harness sends nothing. If the endpoint is not reachable, the run is not affected. The CLI waits at most 3 seconds at the end to send the last data, and prints one warning line. Ctrl-C or `SIGTERM` closes the open spans as errors (`error.type` is `RunInterrupted`), sends them within the same 3 seconds, and then ends the process by the signal.

By default a span holds only names, IDs, numbers and states: the operation, the provider, the request and response model, the tool name, the tool type and the tool call ID, the thread ID, the finish reasons, the token counts (including the cache token counts, when the provider reports them), the run state (`minimal_harness.run.outcome`) and `error.type`. A span of `execute` also has `minimal_harness.execute.exit_code` and `minimal_harness.execute.background`, which say how the command ended and whether it went to the background. A failed span has the status "error" with no message, because the text of an error can hold command output, prompt text and addresses. The resource has `service.name` only. The spans have no events. A gateway span has no tool server URL, because a URL can hold a secret path.

Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY` to add the content: the prompts and system instructions, the replies of the model, the arguments and the result of each tool call (the command and its output for `execute`, the code for `eval`), and the text of errors as the status message. For a gateway tool call, the arguments, the result and the error text first go through the scrubber of the gateway, so no credential is in a span. A string attribute is cut at 16,384 characters (`OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT` or `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` change this), so a long value is not valid JSON. The harness does not send content as events, so `EVENT_ONLY` and `SPAN_AND_EVENT` are a configuration error.

### Configuration

`harness.config.ts` sets the model, the sandbox image, the yield window, the limits (`maxModelCalls` and `evalTimeoutSeconds`) and the tool servers. If you change `sandbox.image`, also change the image that the `sandbox-images` service pulls in `compose.yaml`. Secrets and addresses come from environment variables. `.env.example` lists them.

## Security notes

- The OpenSandbox server controls the Docker daemon of the host. Treat access to its API as root access to the host.
- In version 1 a sandbox has open outbound network access.
- The secrets are random values that `scripts/setup.sh` generates on each machine. No secret is in the repository. Compose does not start without them.
- The tool gateway cuts each token out of the text that eval code gets, also as base64, hex and URL-encoded text and inside a JSON string. It cannot find a token that a tool server splits into parts or encodes in another way, so a hostile tool server can still leak its own token to eval code. Give each tool server a token that grants only what that server needs.
- The tool gateway answers no request of a tool server (`ping`, `roots/list`, `sampling/createMessage` and others) and opens no stream outside a call, so no message of a tool server can hold the harness thread.
- The services publish their host ports on `127.0.0.1` only. The sandbox ports (10000 to 24999) use `127.0.0.1` on Docker Desktop. On Linux they use the Docker bridge gateway (`SANDBOX_PUBLISH_HOST`, set by the script). Do not expose these ports to a network.
- The sandboxes and the OpenSandbox server share the Compose network `sandboxes`, so that the server can call execd. The server listens on the default network only (`opensandbox-api`), so a sandbox cannot connect to the server API on `sandboxes`. Measured from inside a sandbox: on Linux it cannot reach the API at any address, as before. On Docker Desktop it can reach the API through `host.docker.internal:28090` and through the IP address of the server on the default network, as before. It can also reach the ports of Postgres and Jaeger there. Without the API key, `/health`, `/version`, `/docs` and `/openapi.json` answer, and the proxy route of the server (`/sandboxes/<id>/proxy/<port>`) answers for a sandbox ID that exists. Postgres, Jaeger and the harness are not on `sandboxes`. A sandbox can reach the execd of the other sandboxes, as before. Issue #34 tracks these.

### Stop

- Ctrl-C in the terminal stops a run, and so does `docker stop <container>`. A `SIGTERM` or `SIGINT` that another process sends to `docker compose run` stops only the Compose client: the run continues in its container. Find the container with `docker ps` and stop it with `docker stop`.
- `docker compose down` stops the services. The Postgres data stays in a named volume.
- `docker compose down --volumes` also deletes the data.
- Each thread owns one sandbox. Stopping the services does not destroy the sandboxes. To destroy the sandbox of one thread, run `end` on the thread before you stop the services. To remove all sandboxes on the machine, run `docker ps -aq --filter label=opensandbox.io/id | xargs docker rm -f`. This command also removes the sandboxes of another OpenSandbox server on the machine. With no sandbox, it prints an error from `docker rm` and removes nothing. While a sandbox exists, `docker compose down` keeps the network `sandboxes` and says "Resource is still in use".
- Sandboxes that a `compose.yaml` older than issue #23 created are on the default bridge network. On Linux, Docker blocks traffic between two bridge networks, so the server cannot reach these sandboxes. Remove them with the command above. The next run of each thread then gets a new sandbox.

## Develop

You need Node.js 26 and pnpm. The versions are pinned in `.nvmrc` and in `packageManager` in `package.json`.

```sh
pnpm install
./scripts/setup.sh
docker compose up -d --wait
pnpm test
```

| Command | What it does |
|---|---|
| `pnpm typecheck` | Checks the types with `tsc`. |
| `pnpm lint` | Runs `oxlint`. |
| `pnpm format` | Formats the code with `oxfmt`. |
| `pnpm format:check` | Checks the format. |
| `pnpm test` | Starts the CLI as a child process against the services of the Compose file, with a scripted model. |

The tests need the Compose services and the secrets in `.env`. They connect to the fixed host ports of the Compose file (Postgres on 25432, OpenSandbox on 28090), so only one copy of the repository can run its services on a machine at a time. The test helper in `test/helpers/cli.ts` starts the CLI and collects its output. Use it for each new test. A kill test uses `test/helpers/kill.ts` too. It holds a model call open, stops the CLI with `SIGKILL`, and counts model calls and the side effects of commands.

## Documents

| Document | Contents |
|---|---|
| [GLOSSARY.md](GLOSSARY.md) | The terms of the project. Use these terms in code, documents and issues. |
| [docs/adr/](docs/adr/) | The decisions that are hard to reverse, with their reasons. |
| [docs/specs/minimal-harness-v1.md](docs/specs/minimal-harness-v1.md) | The spec for version 1. Issue 1 is the published copy. |
| [docs/research/](docs/research/) | The research before the design, and the verified platform facts with the package versions. |

## Contribute

- Make each change on a branch and open a pull request. Do not commit to `main`.
- Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/), for example `feat(sandbox): renew the lifetime at the start of a run`.
- Do not commit secrets. Put local values in `.env`, which git ignores. Add each new variable to `.env.example` with an empty value. Generate a secret in `scripts/setup.sh`.
- Issues in this repository are the issue tracker. An issue with the `ready-for-agent` label is fully specified.

## Licence

A licence is not selected. The repository is private.
