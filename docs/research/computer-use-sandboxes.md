# Computer-use sandboxes that run under Docker Compose

Date: 2026-12-20. Method: I read the source, the examples and the README of each candidate on GitHub, the OpenAPI file of AIO Sandbox, the `@e2b/desktop` SDK source, the npm registry and the image manifests (`docker manifest inspect`). I read the sandbox code and the ADRs of this repository. I did not run a desktop sandbox. I did not change code.

Each fact has a label and a source number in brackets. The sources list is at the end.

- **read source**: I read the source code or the files of the repository.
- **docs**: I read the official docs or a README only.
- **inferred**: I reasoned from facts that I read. I did not measure it.
- **UNVERIFIED**: I could not find a primary source, or I did not read it.

A fact about this repository has the form `src/file.ts:line`. `docs/research/opensandbox-to-e2b.md` already covers E2B, E2B Embed and edvabe as a general sandbox. This document does not repeat it.

"Computer use" in this document means: a Linux desktop (X server and window manager), a screenshot, mouse and keyboard input, a VNC or noVNC stream for a human, and ideally a browser.

## 1. Summary

1. **E2B Desktop has no special server API.** The `@e2b/desktop` SDK is a subclass of the E2B `Sandbox`. Each action is a shell command that runs through `commands.run`: `scrot` for a screenshot, `xdotool` for the mouse and the keyboard, `Xvfb` and `startxfce4` for the desktop, `x11vnc` and `websockify` for the stream [ED2]. So any sandbox that runs commands and reads files can give the same feature, if its image has these programs.
2. **OpenSandbox already has a desktop example** (`examples/desktop`: Xvfb, XFCE, x11vnc, noVNC) and a Chrome example (VNC and DevTools) [O2][O3]. Its Docker runtime puts execd into every image through a bootstrap entrypoint, then runs the user command [O5]. So a desktop image keeps all the features that the harness uses now: lifecycle, `renew` with no total cap, execd background commands for 24 hours, files.
3. **OpenSandbox also has an example that runs the AIO Sandbox image** (`ghcr.io/agent-infra/sandbox`) as an OpenSandbox sandbox [O4]. The AIO image gives an HTTP API on port 8080 for screenshot, mouse and keyboard actions, a browser with CDP, and noVNC [A2][A3].
4. **None of the other candidates is better for this repository.** Daytona is archived; its development is private since June 2026 [Y1]. Cua is a host-side CLI and native SDK, not a Compose service, and its in-sandbox daemon is source-available (FSL-1.1-MIT), not open source [C1][C3]. Steel and the Anthropic reference container are not multi-sandbox services (section 3.6).

**Ranked recommendation:**

1. **Keep OpenSandbox. Add a desktop layer to `sandbox/Dockerfile` and a `desktop` program in the sandbox.** Install Xvfb, a small window manager, `xdotool`, `scrot`, `x11vnc`, noVNC and Chromium. Write `desktop` like `bgcmd`: it wraps `xdotool` and `scrot`, as `@e2b/desktop` does [ED2]. The model calls it through `execute` (ADR 0002). This meets all 5 hard requirements with no change of provider. The work is one image layer, one shell program and one harness change to send screenshots to the model (section 4).
2. **Keep OpenSandbox. Use the AIO Sandbox image as the sandbox image.** Pick this if you want a ready browser API (CDP, page actions, tabs, cookies) and you accept a 3.3 GB image whose build source is not public (section 3.2). The `desktop` program then calls `http://127.0.0.1:8080/v1/browser/actions` in the sandbox.
3. **edvabe with the E2B Desktop template and `@e2b/desktop`.** Pick this only if you migrate to E2B for other reasons. It adds the risks of `docs/research/opensandbox-to-e2b.md` section 5, and the template installs Google Chrome only for amd64 [ED1].
4. **Not recommended:** Daytona (archived, AGPL-3.0, 12-service Compose with a privileged runner), Cua (no Compose service, FSL license, native SDK), Steel (browser only), the Anthropic reference container (a demo, not a sandbox service).

## 2. Requirement matrix

R1: the whole stack runs with `docker compose` on macOS (Docker Desktop, no KVM) and on Linux, with no cloud. R2: TypeScript SDK or plain HTTP from Node. R3: create, connect by ID, renew with no total cap, kill. R4: background commands whose status and output stay readable after a disconnect. R5: file read and write.

| Candidate | R1 | R2 | R3 | R4 | R5 | Computer use | License | Maturity |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **1. OpenSandbox + own desktop image** | Yes. Current stack (`compose.yaml:51-85`); only the image changes. | Yes. `@alibaba-group/opensandbox` 1.3.0, already used. | Yes. Current code (`src/sandbox/sandbox.ts:425-460`, `:247-253`). | Yes. execd, 24 h (`src/sandbox/process-manager.ts:12-14`). | Yes. | You build it: `xdotool`, `scrot`, noVNC through `getEndpoint(6080)` [O2][O6]. | Apache-2.0 [O1] | 18,531 stars; release-1.3.1 on 2026-12-14 [O1] |
| **2. OpenSandbox + AIO image** | Yes. Image is amd64 and arm64 [A5]. Needs seccomp `unconfined` for the AIO quick start [A1] (**UNVERIFIED** under OpenSandbox; see 3.2). | Yes. OpenSandbox SDK, plus HTTP or `@agent-infra/sandbox` 1.0.17 for the AIO API [A1][A4]. | Yes, through OpenSandbox [O4]. | Yes, through execd (bootstrap [O5]). | Yes. | Ready: `/v1/browser/screenshot`, `/v1/browser/actions` (click, type, hotkey, scroll, drag), CDP, noVNC at `/vnc/index.html` [A1][A2]. | Repository Apache-2.0; image build source not in the repository [A6] | 6,466 stars; v1.11.0 on 2026-06-23 [A6] |
| **3. edvabe + E2B Desktop template** | Partial. edvabe runs on Docker on macOS and Linux [E1]. The template installs Chrome for amd64 only [ED1] (**UNVERIFIED** on arm64). | Yes. `e2b` and `@e2b/desktop` 2.5.1 [ED3]. | Partial. Create, connect, kill yes. No cap found in edvabe (**inferred** in the E2B research). | No. envd keeps an exit code for 30 s and no output (E2B research, section 3.8). You must keep the state in files. | Yes. | Ready SDK: `screenshot()`, `leftClick(x,y)`, `write()`, `press()`, `stream.start()` [ED2]. Stream URL is `https://` [ED2]; edvabe does not do TLS [E2]. | edvabe MIT; desktop Apache-2.0 [ED4] | edvabe 11 stars; desktop 1,590 stars [ED4] |
| **4. AIO Sandbox alone** | Yes, one container [A1]. | Yes. HTTP and `@agent-infra/sandbox` [A1]. | No. One container per Compose service. No create, renew or kill API (**inferred** from [A1][A2]). | Partial. `/v1/shell/exec` with `async_mode`, `/v1/shell/view`, `/v1/shell/wait` [A2]. Retention **UNVERIFIED**. | Yes [A2]. | As row 2. | As row 2 | As row 2 |
| **5. Daytona (self-host)** | Partial. `docker/docker-compose.yaml` has 12+ services, a `privileged` runner, `*.proxy.localhost` DNS setup, "not safe to use in production" [Y2]. macOS **UNVERIFIED**. | Yes (docs) [Y1]. | **UNVERIFIED**. | **UNVERIFIED** (session commands, docs only). | Yes (docs) [Y1]. | Computer-use plugin in the daemon [Y3]; VNC access (docs) [Y1]. | AGPL-3.0 at v0.190.0 [Y4] | Archived. Last release v0.190.0 on 2026-06-23 [Y1] |
| **6. Cua** | No. The `cua` CLI or daemon starts the sandboxes on the host (Lume on macOS, Docker, QEMU, gVisor) [C2]. Not a Compose service. | Partial. `@trycua/cua` is a native binding (UniFFI) with per-platform packages [C4]. | **UNVERIFIED**. `info()` has `expiresAtUnix` [C4]. | **UNVERIFIED**. | Yes (`ProcessService`, `FilesystemService`) [C3]. | `ComputerService`, streaming, viewer at `/viewer` in `ghcr.io/trycua/linux:24.04` [C3][C5]. | Repository MIT; cua-spacesd FSL-1.1-MIT [C3] | 36,469 stars; very active (releases on 2026-12-20) [C1] |

## 3. Candidates

### 3.1 OpenSandbox with a desktop image (recommended)

Facts:

- `examples/desktop` builds an image from `ubuntu:22.04` with `xvfb`, `x11vnc`, `xfce4`, `novnc` and `python3-websockify` (**read source**, [O2] Dockerfile lines 15-45). It has no `xdotool`, no `scrot` and no browser.
- `examples/desktop/main.py` starts the desktop with four background commands: `Xvfb :0`, `startxfce4`, `x11vnc ... -rfbport 5900`, `websockify --web=/usr/share/novnc 6080 localhost:5900`. Then it calls `get_endpoint(6080)` for the noVNC URL (**read source**, [O2] lines 91-121).
- `examples/chrome` runs Chromium with a VNC display (`Xtigervnc :1`, port 5901) and DevTools on 9222 (**docs**, [O3]).
- The published images `opensandbox/desktop:latest` and `opensandbox/chrome:latest` are amd64 and arm64 (**read source**, manifest [O7]). `opensandbox/desktop` is about 204 MB compressed (arm64).
- The Docker runtime sets the container entrypoint to the bootstrap script when it injects execd (**read source**, [O5] `container_ops.py:602`). The script starts execd and then runs the user command (`bootstrap.sh:950`, `:974-976`, `:1094`). So every image, with any entrypoint, gets execd.
- The TS SDK takes `entrypoint` on create and has `getEndpoint(port)` and `getEndpointUrl(port)` (**read source**, `node_modules/@alibaba-group/opensandbox/dist/poolTypes-BuNrdD6d.d.ts:30`, `:328`, `:336`).
- `getEndpoint` resolves HTTP, SSE and WebSocket routing for any port in the sandbox (**docs**, [O6]).
- The noVNC example warns: a browser cannot send `OPEN-SANDBOX-API-KEY` on the noVNC HTTP and WebSocket requests through the server proxy (**read source**, [O2] `novnc_url.py:73-86`).
- The server config has `seccomp_profile`, `apparmor_profile`, `no_new_privileges` and `drop_capabilities` for all sandboxes (**read source**, [O8] `config.py:1652-1681`; `container_ops.py:494-522`). I found no `shm_size` option (**inferred**: Docker default `/dev/shm` of 64 MB; run Chromium with `--disable-dev-shm-usage`).

What computer use looks like: a `desktop` program in the sandbox (section 4) that runs `scrot` and `xdotool`, the same commands as `@e2b/desktop` [ED2]. Stream: noVNC on port 6080 through `getEndpoint(6080)`.

Risks:

- Chromium in a container with the default seccomp profile and as root usually needs `--no-sandbox` (**UNVERIFIED** for this stack). Test it.
- The desktop and the browser add memory per sandbox. The test suite creates many sandboxes (`scripts/sandbox-stress.ts`). Start the desktop only on demand (`desktop start`), not in every sandbox.
- The human stream through the server proxy needs the API key, which a browser cannot send [O2]. For local use, a direct host-port endpoint or a small reverse proxy is necessary (**inferred**).

### 3.2 OpenSandbox with the AIO Sandbox image

Facts:

- OpenSandbox `examples/aio-sandbox` creates a sandbox from `ghcr.io/agent-infra/sandbox:latest` with `entrypoint=["/opt/gem/run.sh"]`, waits for port 8080, and then uses the AIO client for shell, file and `browser.screenshot()` (**read source**, [O4] `main.py:64-95`).
- The AIO HTTP API (OpenAPI version 1.9.4 in the repository) has: `/v1/browser/screenshot` ("a screenshot of the current display", PNG or JPEG, with screen-size headers), `/v1/browser/actions` with `MOVE_TO`, `CLICK` (x, y, button, clicks), `DOUBLE_CLICK`, `RIGHT_CLICK`, `DRAG_TO`, `SCROLL` (dx, dy), `TYPING`, `PRESS`, `HOTKEY`, `WAIT`, plus page-level browser calls (navigate, click, fill, tabs, cookies, HAR), shell sessions, files, Jupyter and Node.js (**read source**, [A2]).
- `/v1/shell/exec` has `async_mode`, `hard_timeout` and session IDs; `/v1/shell/view` and `/v1/shell/wait` read a running command (**read source**, [A2]). How long the AIO server keeps this state is **UNVERIFIED**. Under OpenSandbox the harness does not need it, because execd stays.
- The AIO quick start uses `--security-opt seccomp=unconfined`, `shm_size: 2gb` and an optional `SANDBOX_API_KEY` (**docs**, [A1] lines 35-40, `docker-compose.yaml`).
- The image is amd64 and arm64, about 3.3 GB compressed (arm64, v1.11.0) (**read source**, manifest [A5]).
- The `docker/` directory of the repository holds only `.gitkeep`. The repository has the SDKs, docs and examples, not the image build (**read source**, [A6]). The license of the image contents is **UNVERIFIED**.
- The TS SDK `@agent-infra/sandbox` is version 1.0.17, ISC license, last published 2026-05-28 (**read source**, npm [A4]). The last GitHub release is v1.11.0 (2026-06-23); the last push is 2026-12-15 [A6].

Risks:

- OpenSandbox applies one seccomp profile to all sandboxes [O8]. If AIO needs `unconfined`, all sandboxes get it (**inferred**). Test whether AIO starts with the default profile.
- No `shm_size` option in OpenSandbox (3.1). AIO asks for 2 GB [A1].
- The image is large and its build is closed. A security fix depends on the publisher.
- The default AIO user is `gem` with home `/home/gem` [A1]. The harness writes to `/workspace` and installs helpers in `/usr/local/bin` (`src/sandbox/command-helper.ts:19`). execd runs as which user in this image is **UNVERIFIED**.

### 3.3 edvabe with the E2B Desktop template

Facts:

- The SDK sources of `@e2b/desktop` moved to the E2B monorepo, `packages/desktop-js`; `e2b-dev/desktop` keeps the template and examples (**read source**, [ED4] README).
- `Sandbox.create()` uses the template `desktop` by default and starts Xvfb and XFCE with `commands.run` (**read source**, [ED2] `sandbox.ts:145`, `:577-620`).
- `screenshot()` runs `scrot --pointer <tmp>` and reads the file. `leftClick`, `rightClick`, `doubleClick`, `scroll`, `moveMouse`, `write`, `press`, `drag` run `xdotool` (**read source**, [ED2] `sandbox.ts:293-514`).
- `stream.start()` runs `x11vnc` and noVNC as a background command and builds the URL `https://${getHost(6080)}/vnc.html` (**read source**, [ED2] `sandbox.ts:733-750`).
- The template starts `from_image("ubuntu:22.04")` and installs XFCE, `xdotool`, `scrot`, `x11vnc`, LibreOffice, Firefox ESR, Google Chrome and VS Code. The Chrome and VS Code repositories are set to `[arch=amd64]` (**read source**, [ED1] `template.py:5-78`). `build_docker.py` prints the template as a Dockerfile (`Template.to_dockerfile`) [ED1].
- edvabe translates template steps (COPY, RUN, WORKDIR, USER, ENV) to a Dockerfile and adds envd with `COPY --from` (**read source**, [E3] `translate.go:7`, `:239-240`). It routes a `<port>-<id>.<domain>` Host to the user port (**docs**, [E2] lines 25-45). It does not terminate TLS [E2].

Risks:

- All the migration risks of `docs/research/opensandbox-to-e2b.md` (small project, no background-command state, deprecated SDK URL options).
- On Apple silicon, `google-chrome-stable` has no arm64 package, so the template build fails unless you remove Chrome or build for amd64 (**inferred** from [ED1]; **UNVERIFIED**).
- The stream URL is `https://`; edvabe serves plain HTTP [E2]. You must rewrite the URL (**inferred**).

Note: `Template.to_dockerfile` also gives a plain Dockerfile. You can build that image and run it on OpenSandbox. This is a source of a tested package list for option 1 (**inferred**).

### 3.4 Daytona

Facts:

- The repository `daytonaio/daytona` is archived. Its README says: "As of June 2026, Daytona's core development has moved to a private codebase. This repository will receive no further updates, fixes, or releases." (**read source**, [Y1]).
- At v0.190.0, `docker/docker-compose.yaml` has the API, proxy, runner (`privileged: true`), SSH gateway, Dex, Postgres, Redis, a registry, MinIO, MailDev, Jaeger and an OTel collector. The README says it is "not safe to use in production" and that you must make `*.proxy.localhost` resolve to `127.0.0.1` with dnsmasq (**read source**, [Y2]).
- The daemon has a computer-use plugin (HashiCorp `go-plugin`) with recording and accessibility (**read source**, [Y3]). The docs list "Computer use" and "VNC access" [Y1].
- License at v0.190.0: AGPL-3.0 [Y4].

Verdict: not recommended. It has no future public fixes, it is a heavy stack, and the privileged runner on Docker Desktop for Mac is **UNVERIFIED**.

### 3.5 Cua

Facts:

- The product focus is Cua Driver (GUI automation on your own computer), Cua Cloud (macOS) and Cua Spaces (desktop app, maintenance mode) (**docs**, [C1]).
- The `cua` CLI and SDK create local sandboxes with `cua-vmm`: Lume on macOS, QEMU, and OCI containers with Docker or Podman and gVisor when available (**docs**, [C2] line 32-34).
- `@trycua/cua` is a generated binding over a Rust crate, with native per-platform npm packages (**docs**, [C4]).
- `ghcr.io/trycua/linux:24.04` is Ubuntu 24.04, XFCE on Xvfb, Firefox and `cua-spacesd` on port 3211, amd64 and arm64 (**docs**, [C5]); about 1.3 GB compressed (arm64) [C6].
- `cua-spacesd` serves gRPC and gRPC-Web: `Process`, `Filesystem`, `Computer`, `Windows`, `Accessibility`, `Stream` and more. It needs a bearer token for a non-loopback bind. License: FSL-1.1-MIT (source-available) (**docs**, [C3]).
- The older `trycua/cua-xfce` image is deprecated [C7].

Verdict: not recommended as the sandbox provider. The lifecycle lives in a host CLI, not in a Compose service, and the Node SDK is a native module. The Linux image could run on OpenSandbox as a desktop image, but its API is gRPC with a token and its daemon has a non-open-source license (**inferred**).

### 3.6 Other projects

| Project | What it is | Why not |
| --- | --- | --- |
| Anthropic `computer-use-demo` (anthropics/anthropic-quickstarts, MIT, 22,780 stars) | One container: Ubuntu 22.04, `xdotool`, `x11vnc`, noVNC, Firefox ESR, and the agent loop in the same container (**read source**, [N1] Dockerfile, README). | A demo, not a sandbox service: no lifecycle API. Useful as a reference for the tool actions and for image pruning [N1] README line 26. |
| Steel Browser (steel-dev/steel-browser, Apache-2.0, 8,128 stars, v0.5.7-beta on 2026-12-04) | A browser API with sessions, screenshots and CDP; `docker compose up`; arm64 with `DOCKER_DEFAULT_PLATFORM` (**docs**, [N2]). | Browser only, no desktop. A second service next to the sandbox, so the browser and the workspace do not share a filesystem (**inferred**). |
| Kasm Workspaces images | Desktop images with KasmVNC. | I did not read a primary source (**UNVERIFIED**). They are images, not a lifecycle service, so they would also run as an OpenSandbox image (**inferred**). |

## 4. How computer use plugs into the harness

### 4.1 Constraints from the ADRs

- ADR 0002: the model sees two tools only, `execute` and `eval`. "A new ability for the agent is a program in the sandbox or a gateway tool. It is not a third agent tool." (`docs/adr/0002-two-tool-surface.md`).
- ADR 0003: eval code runs in the harness, not in the sandbox; data moves between them as workspace files (`docs/adr/0003-eval-in-code-runtime-with-tool-gateway.md`).
- ADR 0004: an interrupted `execute` call is never run again; the model gets "interrupted, result unknown".
- The `execute` result is text: `render()` returns a Deep Agents `ExecuteResponse` (`src/sandbox/process-manager.ts:81`).

### 4.2 Proposed shape (option 1)

1. **Image.** Add to `sandbox/Dockerfile`: `xvfb`, a light window manager, `xdotool`, `scrot` (or `import`), `x11vnc`, `novnc`, `websockify`, `chromium` (or Firefox ESR, which has arm64 packages). Start nothing in the entrypoint.
2. **Sandbox program `desktop`.** Install it at create, as the harness installs `bgcmd` (`src/sandbox/command-helper.ts:19`). Subcommands, with the same meaning as `@e2b/desktop` [ED2]:
   - `desktop start [WxH]`: start Xvfb, the window manager, x11vnc and websockify as background processes. Idempotent: do nothing if `DISPLAY` already answers.
   - `desktop screenshot`: `scrot` to `/workspace/.desktop/shot-<n>.png`; print the path, the screen size and a marker line (see 4.3).
   - `desktop click X Y [left|right|middle|double]`, `move X Y`, `drag X1 Y1 X2 Y2`, `scroll up|down N`, `type TEXT`, `key COMBO`, `cursor`, `size`, `open URL|FILE`, `windows`.
   - Optional: `desktop act` that takes a JSON list of actions and returns one screenshot at the end, to save model turns.
3. **Model use.** The model runs `desktop click 640 400 && desktop screenshot` through `execute`. This is one command, so ADR 0004 applies as now: an interrupted click gives "result unknown", and the model takes a new screenshot to see the state.
4. **Human stream (optional).** `getEndpoint(6080)` gives the noVNC address. Because a browser cannot send the API key through the server proxy [O2], print a direct host-port URL for local use, or put a small authenticated proxy in Compose (**inferred**).

With option 2 (AIO image), only the body of `desktop` changes: it calls `curl -s http://127.0.0.1:8080/v1/browser/actions` and `/v1/browser/screenshot` in the sandbox [A2].

### 4.3 Getting screenshots back to the model

The `execute` result is text only (`src/sandbox/process-manager.ts:81`). A PNG path in text does not let the model see the screen. Options:

| Option | How | Fit with the ADRs |
| --- | --- | --- |
| A. Harness attaches images to the `execute` result | `desktop screenshot` prints a marker, for example `[[image:/workspace/.desktop/shot-12.png]]`. A harness middleware on the `execute` tool reads the file with the sandbox file API (the path that `src/sandbox/sandbox.ts:388-406` uses) and adds an image content block to the tool message. | Keeps two tools (ADR 0002). Needs a model with vision and a provider that accepts images in a tool result through OpenRouter (**UNVERIFIED**). |
| B. `eval` returns an image | Eval code reads the PNG through the `sandbox` binding and returns it. | The eval result is also text today (**inferred**). Same harness change as A, in a second place. |
| C. Gateway tool `view_image` | A tool-gateway tool that reads a workspace file. | ADR 0003 makes the gateway the path to external tool servers with credentials. A local image reader does not fit this role (**inferred**). |

Recommendation: option A. Also:

- **Context size.** Each screenshot costs many tokens. Keep only the last N images in the model context and replace older ones with their path. Anthropic names image sizing and pruning as a practice for computer use [N1] README line 26. Scale the screenshot down before you send it, and make `desktop click` scale the coordinates back.
- **Checkpoints and trajectory.** Store the image path (and a hash) in the checkpoint and in the trajectory log (ADR 0005), not the bytes. The workspace file stays the source (**inferred**).
- **Native computer tool.** Claude models have a native computer-use tool type. Using it means a third agent tool and a change to ADR 0002. A `desktop` program through `execute` follows ADR 0002, but the model was trained on the native schema, so accuracy can be lower (**UNVERIFIED**; measure it).

## 5. Open questions

Answered by the implementation (2026-12-20, `docs/adr/0006-aio-sandbox-image-with-default-seccomp.md`):

1. **Answered.** Chromium starts in an OpenSandbox container with the default seccomp profile and a 64 MB `/dev/shm` when it gets `--no-sandbox --disable-dev-shm-usage`. Without them it does not start (**measured**).
2. **Answered.** AIO 1.11.0 starts under OpenSandbox with the default seccomp profile (entrypoint `/opt/gem/run.sh`). execd runs as root (HOME=/root). The AIO user is `gem`. `/workspace` does not exist by default, and the harness makes it (**measured**).
3. **Answered.** The harness sends the screenshot as a human message with an image block, not in a tool result. With the configured model (`anthropic/claude-sonnet-5.5` through OpenRouter) the model described the screen correctly in one real run (**measured**, one run). The checkpoint holds only the marker text.

Still open:

4. How much memory does one desktop sandbox use? How many fit on a developer Mac? (The AIO image starts Chromium, VNC, Jupyter and code-server by default. The Dockerfile turns off two of them.)
5. Does the OpenSandbox server proxy carry the noVNC WebSocket with `resolve_internal = true`?
6. Do we amend ADR 0002 to allow the native computer-use tool type, or do we keep the `execute`-based program? Decide after a small eval of both.
7. Does the E2B Desktop template build on Apple silicon with Chrome and VS Code removed? (Not needed while AIO is the choice.)
8. execd (port 44772) of every sandbox is open to the other sandboxes on the shared network (issue #34).

## Sources

This repository (**read source**):

- `compose.yaml`, `sandbox/Dockerfile`, `src/sandbox/*.ts`, `docs/adr/0002`, `0003`, `0004`, `0005`, `docs/research/opensandbox-to-e2b.md`.
- `node_modules/@alibaba-group/opensandbox/dist/poolTypes-BuNrdD6d.d.ts` lines 30, 260-336 (`entrypoint`, `create`, `connect`, `renew`, `getEndpoint`, `getEndpointUrl`), SDK 1.3.0.

OpenSandbox, `github.com/alibaba/OpenSandbox` at `57922f9c384d19cfbc31e6c792c3db050a6309fb`, read 2026-12-20:

- [O1] GitHub API `repos/alibaba/OpenSandbox` (Apache-2.0, 18,531 stars, pushed 2026-12-20) and releases (release-1.3.1 on 2026-12-14, release-1.3.2-rc.1 on 2026-12-20).
- [O2] `examples/desktop/Dockerfile` lines 15-64, `examples/desktop/main.py` lines 81-142, `examples/desktop/novnc_url.py` lines 73-109, `docs/examples/desktop.md`.
- [O3] `docs/examples/chrome.md` (Chromium, `Xtigervnc :1`, VNC 5901, DevTools 9222).
- [O4] `examples/aio-sandbox/main.py` lines 63-97, `docs/examples/aio-sandbox.md`.
- [O5] `server/opensandbox_server/services/docker/container_ops.py` line 602 (entrypoint set to the bootstrap path); `components/execd/bootstrap.sh` lines 879, 950, 974-976, 1094 (start execd, then the user command).
- [O6] `docs/api/implementation-compatibility.md` ("Custom Workload APIs vs. execd": endpoint resolution for HTTP, SSE, WebSocket on any port; create with no `timeout` requests no automatic expiration).
- [O7] `docker manifest inspect opensandbox/desktop:latest` and `opensandbox/chrome:latest` (amd64 and arm64), read 2026-12-20.
- [O8] `server/opensandbox_server/config.py` lines 1652-1681 (`drop_capabilities`, `apparmor_profile`, `seccomp_profile`); `container_ops.py` lines 494-522.

AIO Sandbox, `github.com/agent-infra/sandbox` at `3eccd0a2f370d8b85dfac3aaca4affcdabb80717`:

- [A1] `README.md` lines 34-67 (quick start, seccomp, API key, VNC URL), 280-345 (API table, Compose); `docker-compose.yaml`.
- [A2] `website/docs/public/v1/openapi.json` (version 1.9.4): `/v1/browser/screenshot`, `/v1/browser/actions` and the action schemas, `/v1/shell/*`, `/v1/file/*`.
- [A3] OpenSandbox [O4] (the AIO image under OpenSandbox).
- [A4] npm `@agent-infra/sandbox` 1.0.17, ISC, modified 2026-05-28; `sdk/js/package.json`.
- [A5] `docker manifest inspect -v ghcr.io/agent-infra/sandbox:1.11.0` (amd64 and arm64; arm64 layers about 3,314 MB), read 2026-12-20.
- [A6] GitHub API `repos/agent-infra/sandbox` (Apache-2.0, 6,466 stars, pushed 2026-12-15), releases (v1.11.0 on 2026-06-23), `docker/` contents (`.gitkeep` only).

E2B Desktop:

- [ED1] `github.com/e2b-dev/desktop` at `941ada0e4090d12b088b436c954403087d7e1f86`: `template/template.py` lines 3-127, `template/build_docker.py`, `template/README.md`.
- [ED2] `github.com/e2b-dev/E2B` `packages/desktop-js/src/sandbox.ts` (main branch, read 2026-12-20) lines 145, 180-230, 293-300, 312-514, 577-620, 671, 733-762.
- [ED3] npm `@e2b/desktop` 2.5.1, modified 2026-12-14, depends on `e2b` ^2.68.0.
- [ED4] GitHub API `repos/e2b-dev/desktop` (Apache-2.0, 1,590 stars, pushed 2026-12-18); `README.md` (SDK sources moved to the E2B monorepo).

edvabe, `github.com/contember/edvabe` at `f2bb6033bfeb2c7ed5ac99057294cd10c35c4ddb`:

- [E1] `README.md` lines 1-30 (Linux and macOS, x86_64 and arm64; custom templates).
- [E2] `docs/03-api-surface.md` lines 25-66 (routing by header or `<port>-<id>` Host; no TLS).
- [E3] `internal/template/builder/translate.go` lines 7, 101-240.

Daytona, `github.com/daytonaio/daytona`:

- [Y1] `README.md` on `main` (archive notice, feature table with computer use and VNC); GitHub API (archived; release v0.190.0 on 2026-06-23).
- [Y2] Tag v0.190.0: `docker/README.md`, `docker/docker-compose.yaml` (services, `privileged: true` on `api` and `runner`).
- [Y3] Tag v0.190.0: `apps/daemon/pkg/toolbox/computeruse/manager/manager.go` (plugin through `go-plugin`).
- [Y4] Tag v0.190.0: `LICENSE` (AGPL-3.0).

Cua, `github.com/trycua/cua` at `555661a29bfeb732a967bea2265e2865ce74e9a4`:

- [C1] `README.md` (products, SDK, packages, deprecated packages); GitHub API (MIT, 36,469 stars, releases on 2026-12-20).
- [C2] `libs/cua/README.md` lines 32-34, 86-88 (local runtimes: Lume, QEMU, Docker or Podman, gVisor).
- [C3] `libs/cua-spacesd/README.md` lines 9, 31-60, 249-252; `libs/cua-spacesd/LICENSE` (FSL-1.1-MIT).
- [C4] `libs/cua/typescript/README.md` (native binding, sandbox create options, `info()`).
- [C5] `libs/images/README.md` (`ghcr.io/trycua/linux:24.04` contents and architectures).
- [C6] `docker manifest inspect -v ghcr.io/trycua/linux:24.04` (arm64 layers about 1,325 MB), read 2026-12-20.
- [C7] `libs/xfce/README.md` (deprecated `trycua/cua-xfce`).

Other:

- [N1] `github.com/anthropics/anthropic-quickstarts` `computer-use-demo/README.md` lines 18-40, `computer-use-demo/Dockerfile`; GitHub API (MIT, 22,780 stars, pushed 2026-12-17).
- [N2] `github.com/steel-dev/steel-browser` `README.md` lines 56-126, 256-365; GitHub API (Apache-2.0, 8,128 stars), release v0.5.7-beta on 2026-12-04.
