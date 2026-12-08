# Minimal Harness

Minimal Harness is a single-tenant, self-hosted agent harness. The agent works through a computer, not a toolbox: the model sees two tools only, `execute` for shell commands in a sandbox and `eval` for code that calls external tools. A thread survives a crash of the harness process, and all activity is visible as OpenTelemetry traces.

## Status

The design is complete. The implementation is in progress, and there is no release. The [spec](https://github.com/stavelmashally/minimal-harness/issues/1) lists the tickets and their state.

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
- Do not commit secrets. Put local values in `.env`, which git ignores. Add each new variable to `.env.example` with an empty value.
- Issues in this repository are the issue tracker. An issue with the `ready-for-agent` label is fully specified.

## Licence

A licence is not selected. The repository is private.
