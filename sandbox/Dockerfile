# The image of the agent sandbox. The `sandbox-image` service in compose.yaml builds it, and
# `sandbox.image` in harness.config.ts selects it. It is the AIO Sandbox image with the settings
# that the harness needs. AIO has a desktop, a browser, bash, GNU coreutils, curl, git and
# Python 3, so the sandbox binding and the `desktop` program need nothing more. To add a
# program, install it here. This is the way that the AIO FAQ gives for an extra package.
#
# The tag is a pinned 1.x version. Never use `latest`. The newer AIO daemon images are for
# amd64 only and come from a registry in Beijing, so they do not run on a Mac with
# Apple silicon. Docs: docs/adr/0006-aio-sandbox-image-with-default-seccomp.md.
FROM ghcr.io/agent-infra/sandbox:1.11.0

# The screen is 1280x800. Claude computer-use guidance says that a screen of this size or
# smaller needs no scaling, so a coordinate on a screenshot is a coordinate of the screen.
ENV DISPLAY_WIDTH=1280 \
    DISPLAY_HEIGHT=800 \
    WORKSPACE=/workspace

# AIO asks for seccomp "unconfined" and a shared memory of 2 GB. We keep the default seccomp
# profile of Docker, and OpenSandbox gives the sandbox 64 MB of /dev/shm. Chromium needs two
# flags then: --no-sandbox, because the user namespaces of its own sandbox are not allowed,
# and --disable-dev-shm-usage, because the shared memory is small.
# The harness uses the desktop API only. JupyterLab and code-server are other ways to run code,
# so they stay off. The harness sets SANDBOX_API_KEY for each sandbox, and AIO then refuses a
# call to its port 8080 with no key. Its other ports, which are CDP, VNC and the internal
# servers, listen on 127.0.0.1 only. The AIO proxy on port 8080 carries CDP and VNC to the
# outside, and it needs the key too.
ENV DISABLE_JUPYTER=true \
    DISABLE_CODE_SERVER=true

ENV BROWSER_EXTRA_ARGS="--no-sandbox --disable-dev-shm-usage"
