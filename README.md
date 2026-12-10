# Minimal Harness

[![CI](https://github.com/stavelmashally/minimal-harness/actions/workflows/ci.yaml/badge.svg)](https://github.com/stavelmashally/minimal-harness/actions/workflows/ci.yaml)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

Minimal Harness is a small, self-hosted agent harness for one user. It gives a language model a computer, not a toolbox: the model sees two tools only, `execute` for shell commands in a sandbox and `eval` for code that calls external tools. A thread survives a crash of the harness process, and all activity is visible as OpenTelemetry traces.

This project is built in public. The [spec](docs/specs/minimal-harness-v1.md), the [decision records](docs/adr/), the [research](docs/research/) and the issues show how each part was designed, and what is not solved yet.

## Why

Most agent frameworks give the model a long list of tools. Each tool definition uses context, each new integration is new harness code, and the model can only do what the list permits. Three ideas make this harness different:

- **A computer, not a toolbox.** With a shell and a code runtime, the model composes its own operations. It installs a program, writes a script, or joins the results of three tool calls in one piece of code. The tool list stays at two, no matter how many external services you connect. See [ADR 0002](docs/adr/0002-two-tool-surface.md).
- **Credentials of external tools stay out of reach of the model.** Code that the model wrote is not trusted. It runs in an isolated runtime and reaches external services only through a tool gateway. The gateway holds the credentials, the allowlist and a record of each call. This protects the credentials, not the sandbox: see the limits in [Status](#status). See [ADR 0003](docs/adr/0003-eval-in-code-runtime-with-tool-gateway.md).
- **A crash must not do work twice.** A command such as `git push` has effects that cannot be undone. After a crash, the harness continues the thread, but it never runs an interrupted command or interrupted code again. It tells the model what is not known, and the model examines the sandbox and decides. See [ADR 0004](docs/adr/0004-no-second-execution-of-interrupted-tool-calls.md).

The harness is minimal on purpose. It is a CLI for one user, with one process, one database and no web service. The source is approximately 5,000 lines of TypeScript.

It is for you if you want to run an agent on your own machine or server, read all of the code that runs it, and study how durability and credential isolation work in an agent. It is not a product, a hosted service or a framework for many users. The [research document](docs/research/deep-agents-vs-pi-durable.md) compares the two bases that were candidates for the agent loop.

## How it works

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

| Part | What it does | Built on |
|---|---|---|
| Agent loop | Calls the model and runs its tool calls. It saves a checkpoint after each step. | [Deep Agents](https://github.com/langchain-ai/deepagentsjs) on LangGraph |
| Sandbox | One Docker container for each thread. `execute` runs shell commands in it. A long command continues in the background. | [OpenSandbox](https://github.com/opensandbox-group/OpenSandbox) |
| Code runtime | Runs the JavaScript of `eval` in an isolated QuickJS runtime, in a worker thread. | QuickJS |
| Tool gateway | Calls MCP tool servers for eval code. It holds the tokens, checks the arguments and records each call. | Model Context Protocol |
| Postgres | Holds the checkpoints, the intent records and the call records. It is the only database of the harness. Files and background commands live in the sandbox. | LangGraph Postgres checkpointer |
| Telemetry | One trace for each run, with the `gen_ai` conventions. No vendor product is involved. | OpenTelemetry |

## Status

Version 1 is implemented: all tickets of the [spec](https://github.com/stavelmashally/minimal-harness/issues/1) are merged, and the test suite runs the CLI against the real services, with tests that kill the process during a run. The project is experimental: there is no release, and the interfaces can change.

Know these limits before you use it:

- The only model provider is Anthropic (Claude), so a real run needs a paid `ANTHROPIC_API_KEY`. To try the harness without a key, see [Run without a model key](#run-without-a-model-key).
- All tests use a scripted model. The path to the Anthropic API is implemented, but no automatic test makes a real model call.
- A sandbox is a Docker container with open outbound network access. On Docker Desktop it can also connect to the control API of the sandbox service ([issue 34](https://github.com/stavelmashally/minimal-harness/issues/34)). Read [SECURITY.md](SECURITY.md) before you give the agent a task.
- The [open issues](https://github.com/stavelmashally/minimal-harness/issues) list the known problems.

## Quick start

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

### Run without a model key

A scripted model can replace the real model. The script in `examples/hello.script.json` makes one file and ends. Set `HARNESS_CONFIG=examples/scripted.config.ts` in `.env`, or on the command line:

```sh
HARNESS_CONFIG=examples/scripted.config.ts docker compose run --rm harness run "make a file"
```

The image holds a copy of `examples/`. After you change a script or add one, build the image again: `docker compose build harness`. A script is a JSON list of steps. Each step is one reply of the model: its `text` and its `toolCalls`. `src/scripted-model.ts` has the full schema.

## Next steps

The [user guide](docs/guide.md) gives the full behaviour:

- [Continue a thread](docs/guide.md#continue-a-thread) and [end a thread](docs/guide.md#end-a-thread)
- [After a crash](docs/guide.md#after-a-crash): `resume`, the run states, and what the model gets for an interrupted call
- [The eval tool](docs/guide.md#the-eval-tool), [tool servers](docs/guide.md#tool-servers) and [the sandbox binding](docs/guide.md#the-sandbox-binding)
- [Long commands](docs/guide.md#long-commands) and background commands
- [Telemetry](docs/guide.md#telemetry) and [configuration](docs/guide.md#configuration)
- [Stop the services](docs/guide.md#stop-the-services)

## Documents

| Document | Contents |
|---|---|
| [docs/guide.md](docs/guide.md) | The user guide: all commands, states, limits and settings. |
| [GLOSSARY.md](GLOSSARY.md) | The terms of the project. Use these terms in code, documents and issues. |
| [docs/adr/](docs/adr/) | The decisions that are hard to reverse, with their reasons. |
| [docs/specs/minimal-harness-v1.md](docs/specs/minimal-harness-v1.md) | The spec for version 1. Issue 1 is the published copy. |
| [docs/research/](docs/research/) | The research before the design, and the verified platform facts with the package versions. |
| [SECURITY.md](SECURITY.md) | What the harness protects, what it does not, and how to report a vulnerability. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to set up for development and how to make a change. |

## Contribute

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE)
