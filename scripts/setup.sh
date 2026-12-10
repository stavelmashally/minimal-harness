#!/bin/sh
# Create .env from .env.example and fill the generated secrets with random values.
# It never replaces a value that is already set, so you can run it again.
set -eu

cd "$(dirname "$0")/.."

SECRETS="POSTGRES_PASSWORD OPENSANDBOX_API_KEY"

random_secret() {
  od -An -tx1 -N24 /dev/urandom | tr -d ' \n'
}

value_of() {
  sed -n "s/^$1=//p" .env | head -n 1
}

# Set NAME to VALUE in .env. NAME must be a line in .env.
set_value() {
  tmp=$(mktemp ./.env.XXXXXX)
  sed "s|^$1=.*|$1=$2|" .env > "$tmp"
  cat "$tmp" > .env
  rm -f "$tmp"
}

created=no
if [ ! -f .env ]; then
  cp .env.example .env
  created=yes
fi
chmod 600 .env

for name in $SECRETS; do
  if ! grep -q "^$name=" .env; then
    printf '%s=\n' "$name" >> .env
  fi
  if [ -z "$(value_of "$name")" ]; then
    secret=$(random_secret)
    set_value "$name" "$secret"
    echo "Generated $name."
  fi
done

# Docker Desktop publishes ports through the host, so the default 127.0.0.1 works.
# On Linux the OpenSandbox container reaches the ports through the bridge gateway.
if [ -z "$(value_of SANDBOX_PUBLISH_HOST)" ]; then
  if ! grep -q '^SANDBOX_PUBLISH_HOST=' .env; then
    printf 'SANDBOX_PUBLISH_HOST=\n' >> .env
  fi
  if ! docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -q 'Docker Desktop'; then
    gateway=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
    if [ -n "$gateway" ]; then
      set_value SANDBOX_PUBLISH_HOST "$gateway"
      echo "Set SANDBOX_PUBLISH_HOST to the bridge gateway $gateway."
    fi
  fi
fi

if [ "$created" = yes ]; then
  echo "Created .env. Set OPENROUTER_API_KEY in it, or set HARNESS_CONFIG=examples/scripted.config.ts."
else
  echo ".env is ready. Existing values are kept."
fi
