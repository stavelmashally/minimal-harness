# Minimal Harness

How does an agent behave with a minimal toolset?

Minimal Harness is an experiment: an agent with two tools, a computer and code execution, against the classic agent with a long list of tools. It is built in public, so the notes, the decisions and the dead ends are all here.

## The question

The classic way to build an agent is to give the model one tool for each thing it can do: `read_file`, `search`, `create_ticket`, `send_message`, and so on. Each tool definition goes into the context, and the model can do only what the list permits.

The other way is to give the model a computer:

- **`execute`** runs a shell command in a sandbox.
- **`eval`** runs code that the model wrote. From that code the model calls external tools (MCP servers) as functions, a pattern that is often called "code mode".

That is the full tool list. The model sees two tools, no matter how many MCP servers are connected. To do a task it writes a script, installs a program, or joins three tool calls in one piece of code and keeps the large results out of its context.

The open questions:

- Does the agent with two tools complete the same tasks as the agent with many tools?
- How does the context use and the number of model calls compare?
- Where does each one fail? What does the minimal agent do that the classic one cannot, and the other way round?
- What does it take to make "a computer and code" safe enough to run: credentials, crashes, long commands?

## Where it is now

The minimal agent works. This repository is that half of the experiment: a small CLI harness that runs the two-tool agent in a Docker sandbox.

The comparison is not done yet. There is no classic many-tools agent in this repository, no task set and no numbers. That is the next part of the work, and the results will be here.

Expect rough edges. There is no release, things change without notice, and all tests use a scripted model and not a real one.

## How it is built

```mermaid
flowchart LR
    user([You]) -->|"run, resume, end"| cli

    subgraph harness [Harness process]
        cli[CLI] --> agent[Agent loop]
        agent -->|eval| runtime[Code runtime]
        runtime -->|tools| gateway[Tool gateway]
    end

    agent -->|model calls| model[(Model API)]
    agent -->|execute| sandbox[Sandbox]
    runtime -->|sandbox files| sandbox
    gateway -->|MCP with credentials| servers[(Tool servers)]
    agent -->|checkpoints and records| postgres[(Postgres)]
    harness -.->|traces| otel[(OpenTelemetry backend)]
```

- **Agent loop.** [Deep Agents](https://github.com/langchain-ai/deepagentsjs) on LangGraph, with its default tools hidden so that the model sees `execute` and `eval` only.
- **Sandbox.** One Docker container for each thread, through [OpenSandbox](https://github.com/opensandbox-group/OpenSandbox). A long command continues in the background.
- **Code runtime.** `eval` runs JavaScript in an isolated QuickJS runtime, in a worker thread.
- **Tool gateway.** Eval code calls MCP tool servers through it. The gateway holds the tokens, so the model and its code never see them.
- **Postgres.** Checkpoints, so a thread continues after a crash of the process.
- **OpenTelemetry.** One trace for each run, so that each action of the agent can be seen and counted.

Three things turned out to be harder than the agent loop:

- **No second execution after a crash.** A command such as `git push` cannot be undone. After a crash the harness continues the thread but never runs an interrupted command again. It tells the model what is not known, and the model examines the sandbox and decides. ([ADR 0004](docs/adr/0004-no-second-execution-of-interrupted-tool-calls.md))
- **Credentials away from code that the model wrote.** ([ADR 0003](docs/adr/0003-eval-in-code-runtime-with-tool-gateway.md))
- **Hiding tools from a framework that wants to give them.** ([ADR 0002](docs/adr/0002-two-tool-surface.md))

## Try it

You need only Docker with Compose. You do not need Node.js.

1. Create `.env` with generated secrets: `./scripts/setup.sh`
2. Open `.env` and set `OPENROUTER_API_KEY`. The default model is Claude Sonnet 5.5 through [OpenRouter](https://openrouter.ai). To use a different model, change `model.name` in `harness.config.ts` to an OpenRouter model ID.
3. Start the services: `docker compose up -d --wait`

The script keeps the values that `.env` already has, so you can run it again. If the Postgres volume exists from an earlier start, it keeps its old password. For a clean start, run `./scripts/setup.sh` first, then `docker compose down --volumes`, then step 3. Compose needs `.env`, so `down` fails before step 1 when `.env` does not exist.

The first start pulls the images and builds the sandbox image. It takes a few minutes. The services are Postgres, OpenSandbox, Arize Phoenix, a step that pulls the sandbox images and a step that builds the sandbox image from `sandbox/Dockerfile`. That image is the AIO Sandbox image (Ubuntu with a desktop, a browser, Python, git and curl), pinned to 1.11.0. It is large (about 8 GB), so the first start takes longer. The agent controls the desktop with the `desktop` program. See `docs/adr/0006-aio-sandbox-image-with-default-seccomp.md`. The pull step pulls only an image that is missing, so a registry fault does not stop a run when the images are on the machine.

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

### Run without a model key

A scripted model can replace the real model. The script in `examples/hello.script.json` makes one file and ends. Set `HARNESS_CONFIG=examples/scripted.config.ts` in `.env`, or on the command line:

```sh
HARNESS_CONFIG=examples/scripted.config.ts docker compose run --rm harness run "make a file"
```

The image holds a copy of `examples/`. After you change a script or add one, build the image again: `docker compose build harness`. A script is a JSON list of steps. Each step is one reply of the model: its `text` and its `toolCalls`. `src/agent/scripted-model.ts` has the full schema.

Open [Phoenix](http://localhost:26006) and select **default → Sessions**. Each thread has one session. Each run has one trace. Select a run to see its prompt, model calls, tool arguments, results and final answer.

To run the CLI on the host instead of in a container, install Node.js 26 and run `pnpm install`, then use `scripts/harness.sh` (or `pnpm harness`) with the same commands, for example `scripts/harness.sh run "Write hello to hello.txt"`. It connects to the Compose services on their host ports and sends traces to the same Phoenix.

To [change the OTLP/HTTP receiver](docs/guide.md#telemetry), set `OTEL_EXPORTER_OTLP_ENDPOINT` in `.env`. The harness can run without Phoenix. Check the content setting before you change the receiver. An explicit `SPAN_ONLY` applies to every receiver.

**Privacy.** Local Phoenix stores trace content in the `phoenix-data` volume without authentication. The data can include secrets. Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=NO_CONTENT` to exclude content from new traces.

More detail on each command, on crash and resume, on tool servers and on telemetry is in the [guide](docs/guide.md).

### Export a task for a grader

1. Start a new thread. The optional `--task` value identifies the dataset item. You cannot use it with `--thread`.

   ```sh
   docker compose run --rm harness run "Write hello to hello.txt" --task hello
   ```

2. Wait for the run to stop. Copy the thread ID from the CLI output.
3. Before you use `end`, export the thread. Replace `THREAD_ID` with the ID that you copied.

   ```sh
   mkdir -p exports
   docker compose run --rm -v "$PWD/exports:/exports" harness export THREAD_ID --out /exports
   ```

The CLI writes the files to `exports/THREAD_ID/` on the host. The export holds the thread lock. A run, a resume, or another export cannot start on that thread during the copy.

- `events.jsonl` contains the events in order. Each model call includes its input messages and their SHA-256 hashes. An observation includes the full result, even if the model received shorter text.
- `summary.json` gives the task ID, the last outcome, the counts, the token use, the cost in USD, and the times in milliseconds.
- `trajectory.json` contains the whole thread in [ATIF v1.8](https://docs.harborframework.com/agents/atif). For a thread with several runs, `runs/1.json` starts a second view. Each file in this view links to the next run with `continued_trajectory_ref`.
- `final/workspace.tar.gz` contains the files in `/workspace` at export time. Background commands can still change them. `final/files.tsv` lists the relative path, byte count, and SHA-256 hash of each regular file in the archive. The paths use JSON escapes.

If the sandbox is gone, the CLI writes the trajectory files and `final/MISSING`. It exits with code 1. If the folder already contains a workspace archive or a file list, the CLI moves them to a separate folder and prints its path. The `end` command keeps the trajectory in Postgres.

The recorder replaces known credentials of eight or more characters in events and messages. The workspace copy keeps the original bytes. Check the files for sensitive data before you share the export.

The recorder reads the Git commit and the image ID on the host if Git and Docker are available. In a container, you can pass `-e GIT_COMMIT="$(git rev-parse HEAD)"` and `-e SANDBOX_IMAGE_DIGEST="$(docker image inspect --format '{{.Id}}' minimal-harness-sandbox:latest)"` before `harness` in the run command. Use the image from your configuration. Unknown values are `null`.

#### Read the times and cost

Wall time includes the time between runs. Working time excludes these gaps. After a crash, the last saved event gives the last known time of the run. The actual stop time is unknown.

Setup time is part of working time. Gateway time is part of eval time. The calculation counts overlapping intervals once in each category. It subtracts the combined intervals once to get the harness time.

The recorder uses the cost from OpenRouter first. To estimate the cost of successful calls that have no price, add a `priceTable` for the configured model to `harness.config.ts`. Use USD per million tokens. Replace these example rates and the date with the rates and date for your model.

```ts
priceTable: { date: "2026-12-01", input: 2, output: 4, cachedInput: 1, cacheWrite: 3 },
```

The default rate for a cache read or write is the input rate. A failed attempt has a cost only if the provider reports it. If any cost is unknown, `cost_usd.total` is `null`. The summary gives the known amounts by source and the count in `model_calls_without_cost`.

## Be careful

This runs commands and code that a language model wrote. Think before you run it near data that you care about.

- A sandbox is a Docker container. A command in it runs as root in that container and has open outbound network access.
- On Docker Desktop a sandbox can connect to the control API of the sandbox service, to Postgres and to Arize Phoenix ([issue 34](https://github.com/stavelmashally/minimal-harness/issues/34)).
- The OpenSandbox server controls the Docker daemon of the host. Treat access to its API as root access to the host.
- More notes are in the [guide](docs/guide.md#security-notes).

If you find a security problem, open an issue, or use the private report form of GitHub on this repository if you prefer.

## Notes and documents

| Document | Contents |
|---|---|
| [docs/guide.md](docs/guide.md) | How each command behaves, with the limits and settings. |
| [docs/adr/](docs/adr/) | The decisions, each with its reason. |
| [docs/research/](docs/research/) | The reading and the measurements behind the choice of the parts. |
| [docs/specs/minimal-harness-v1.md](docs/specs/minimal-harness-v1.md) | The spec, written before the code. |
| [GLOSSARY.md](GLOSSARY.md) | The words that the code and the documents use. |

## Hack on it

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

Ideas, questions and pull requests are welcome.

## Licence

[MIT](LICENSE)
