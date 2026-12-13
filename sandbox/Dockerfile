# The image of the agent sandbox. The `sandbox-image` service in compose.yaml builds it, and
# `sandbox.image` in harness.config.ts selects it. The sandbox binding needs bash and GNU
# coreutils, which ubuntu has.
FROM ubuntu:24.04

# python-is-python3 makes `python` run python3. ca-certificates lets curl and git use HTTPS.
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    python3-pip \
    python3-venv \
    python-is-python3 \
  && rm -rf /var/lib/apt/lists/*
