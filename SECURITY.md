# Security

Minimal Harness runs commands and code that a language model wrote. Read this page before you run it on a machine that holds data you care about.

## Report a vulnerability

Do not open a public issue for a vulnerability. Use [private vulnerability reporting](https://github.com/stavelmashally/minimal-harness/security/advisories/new) on GitHub. Give the steps to reproduce the problem and the commit that you used. This is a personal project, so there is no guaranteed response time.

Only the `main` branch gets fixes. There is no release.

## What the harness protects

- **Credentials of tool servers.** The tool gateway holds them. The model, the eval code and the sandbox do not see them.
- **The harness host from eval code.** Eval code runs in an isolated QuickJS runtime with no network, no host files and no environment variables.
- **The harness process from the sandbox.** The harness reads a bounded quantity of data from each call to the sandbox, and each call ends at a time limit. So a command in the sandbox cannot use up the memory of the harness process or make it wait without end. These limits are in the harness. They do not limit the CPU, memory or network of the sandbox container. One known exception is [issue 27](https://github.com/stavelmashally/minimal-harness/issues/27).

## What the harness does not protect

- **The sandbox is not a strong boundary.** A sandbox is a Docker container, and a command in it runs as root in that container. Do not give the agent a task that you would not run in a Docker container on your machine.
- **The network.** In version 1 a sandbox has open outbound network access.
- **The local network of the services.** On Docker Desktop a sandbox can connect to the OpenSandbox control API, to Postgres and to Jaeger. See [issue 34](https://github.com/stavelmashally/minimal-harness/issues/34).
- **More than one user.** The harness is single-tenant. All threads share one trust level.

## Notes for an operator

- The OpenSandbox server controls the Docker daemon of the host. Treat access to its API as root access to the host.
- In version 1 a sandbox has open outbound network access.
- The secrets are random values that `scripts/setup.sh` generates on each machine. No secret is in the repository. Compose does not start without them.
- The tool gateway cuts each token out of the text that eval code gets, also as base64, hex and URL-encoded text and inside a JSON string. It cannot find a token that a tool server splits into parts or encodes in another way, so a hostile tool server can still leak its own token to eval code. Give each tool server a token that grants only what that server needs.
- The tool gateway answers no request of a tool server (`ping`, `roots/list`, `sampling/createMessage` and others) and opens no stream outside a call, so no message of a tool server can hold the harness thread.
- The services publish their host ports on `127.0.0.1` only. The sandbox ports (10000 to 24999) use `127.0.0.1` on Docker Desktop. On Linux they use the Docker bridge gateway (`SANDBOX_PUBLISH_HOST`, set by the script). Do not expose these ports to a network.
- The sandboxes and the OpenSandbox server share the Compose network `sandboxes`, so that the server can call execd. The server listens on the default network only (`opensandbox-api`), so a sandbox cannot connect to the server API on `sandboxes`. Measured from inside a sandbox: on Linux it cannot reach the API at any address, as before. On Docker Desktop it can reach the API through `host.docker.internal:28090` and through the IP address of the server on the default network, as before. It can also reach the ports of Postgres and Jaeger there. Without the API key, `/health`, `/version`, `/docs` and `/openapi.json` answer, and the proxy route of the server (`/sandboxes/<id>/proxy/<port>`) answers for a sandbox ID that exists. Postgres, Jaeger and the harness are not on `sandboxes`. A sandbox can reach the execd of the other sandboxes, as before. Issue #34 tracks these.
