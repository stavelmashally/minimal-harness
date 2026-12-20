#!/bin/sh
# Run the CLI on the host, against the services of compose.yaml. It needs Node.js and
# `pnpm install`. It sets what the Compose harness service sets, with the addresses that the host
# sees: Postgres on 25432, OpenSandbox on 28090 and Arize Phoenix on 26006. A value in .env or in
# the environment takes precedence.
# Usage: scripts/harness.sh run "<prompt>" (the same commands as `docker compose run --rm harness`)
set -eu

cd "$(dirname "$0")/.."
[ -f .env ] || {
  echo "Run scripts/setup.sh to create .env." >&2
  exit 1
}
# A variable that the environment already sets takes precedence over .env, as in Compose.
while IFS= read -r line || [ -n "$line" ]; do
  case $line in '' | '#'*) continue ;; esac
  name=${line%%=*}
  eval "current=\${$name:-}"
  [ -n "$current" ] || export "$line"
done <.env
# set -a exports each variable that this script sets.
set -a
: "${DATABASE_URL:=postgres://harness:${POSTGRES_PASSWORD}@localhost:25432/harness}"
: "${OPENSANDBOX_DOMAIN:=localhost:28090}"
# With no endpoint, the traces go to the bundled Phoenix with content, as in Compose.
if [ -z "${OTEL_EXPORTER_OTLP_ENDPOINT:-}${OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:-}" ]; then
  OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:26006
  [ -n "${OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT:-}" ] || OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=SPAN_ONLY
fi
# Phoenix takes traces only.
[ -n "${OTEL_METRICS_EXPORTER:-}" ] || OTEL_METRICS_EXPORTER=none
set +a

exec node src/cli.ts "$@"
