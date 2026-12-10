# Contribute

This project is built in public. Issues, questions and pull requests are welcome.

## Before you start

- For a change that is more than a small fix, open an issue first, so that we agree on the design before you write code.
- Read [GLOSSARY.md](GLOSSARY.md) and use its terms in code, documents and issues.
- Read the [decision records](docs/adr/). A change that goes against a decision needs a new decision record.
- Report a vulnerability in private. See [SECURITY.md](SECURITY.md).

## Set up for development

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

## Rules for a change

- Make each change on a branch and open a pull request. Do not commit to `main`.
- Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/), for example `feat(sandbox): renew the lifetime at the start of a run`.
- Do not commit secrets. Put local values in `.env`, which git ignores. Add each new variable to `.env.example` with an empty value. Generate a secret in `scripts/setup.sh`.
- Issues in this repository are the issue tracker. An issue with the `ready-for-agent` label is fully specified.
- The documents use short, direct sentences in the style of ASD-STE100 Simplified Technical English. Keep one meaning for each word.
- A change to behaviour needs a test that starts the CLI, and a change to the documents that describe the behaviour.
