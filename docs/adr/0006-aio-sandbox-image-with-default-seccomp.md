---
status: accepted
---

# The sandbox image is AIO Sandbox 1.x, and the sandbox keeps the default seccomp profile

The agent needs a computer that it can see and control: a desktop, a browser, screenshots, the mouse and the keyboard. The AIO Sandbox image (`ghcr.io/agent-infra/sandbox`) has all of these and an HTTP API for them. OpenSandbox can run it as a sandbox image. `sandbox/Dockerfile` builds our image `FROM` the AIO image, as the AIO FAQ advises for an extra package. Computer use is the `desktop` program in the sandbox, which calls the AIO API. It is not a third agent tool (ADR 0002).

## Decisions

- **Version.** We pin AIO 1.11.0. We never use `latest`. The newer AIO daemon images (aio-computer 1.0.x) are for amd64 only and come from a registry in Beijing. They do not run on a Mac with Apple silicon, and the stack must run locally with `docker compose` on macOS and Linux.
- **Seccomp.** The AIO quick start sets `seccomp=unconfined` and a shared memory of 2 GB. We do not. The container is the isolation boundary for shell code that the model wrote and that runs as root. The Chromium sandbox inside it adds nothing, but a weaker container would take away protection. OpenSandbox 1.3.0 has one global seccomp profile and no `shm_size` option, so one sandbox cannot be the exception. We keep the Docker default profile and pass `--no-sandbox --disable-dev-shm-usage` to Chromium (`BROWSER_EXTRA_ARGS` in the Dockerfile). Measured: with these flags the AIO API answers about 6 s after the create, and Chromium runs about 18 s after it. Without the flags, Chromium does not start.
- **Screen.** 1280x800 (`DISPLAY_WIDTH`, `DISPLAY_HEIGHT`). This is inside the size that Claude computer-use guidance gives, so the model needs no coordinate scaling. Each action step gives one screenshot.
- **Screenshots in the model request only.** The tool result holds the marker line `[[screenshot <path>]]`. A middleware adds the latest images to the model request. The checkpoint and the trajectory hold text and paths (ADR 0005).

## Consequences

- **The AIO API needs a key.** All sandboxes share one Docker network, and AIO listens on `0.0.0.0:8080`. Without a key, model code in sandbox A could use the shell and the browser of sandbox B. The harness gives each desktop sandbox a random `SANDBOX_API_KEY` at create. It does not store the key. `desktop` reads it from its environment and sends `X-AIO-API-Key`. Measured: a call from another sandbox with no key or a wrong key gets 401. CDP, VNC and the internal servers listen on 127.0.0.1 only, and the AIO proxy on port 8080 carries CDP and VNC to the outside, so they are behind the same key. JupyterLab and code-server are off (`DISABLE_JUPYTER`, `DISABLE_CODE_SERVER`).
- **Open: execd is not protected.** The execd command service of OpenSandbox listens on `0.0.0.0:44772`. Measured: a sandbox can run a command in another sandbox on the same network with a plain HTTP call and no token. This holds for every sandbox image, with or without the desktop. This is the known problem of issue #34, and this change does not fix it. A fix needs a network rule per sandbox or an access token in execd.
- The image is large (about 8 GB on disk). The first `docker compose up` pulls it.
- The build source of the AIO image is not public. A security fix depends on the publisher, so we update the pinned tag on purpose.
- A model that does not accept images cannot use `desktop`. The screenshot is still a file that other programs can read.
