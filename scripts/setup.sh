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
    tmp=$(mktemp ./.env.XXXXXX)
    sed "s/^$name=.*/$name=$secret/" .env > "$tmp"
    cat "$tmp" > .env
    rm -f "$tmp"
    echo "Generated $name."
  fi
done

if [ "$created" = yes ]; then
  echo "Created .env. Set ANTHROPIC_API_KEY in it, or set HARNESS_CONFIG=examples/scripted.config.ts."
else
  echo ".env is ready. Existing values are kept."
fi
