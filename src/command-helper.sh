#!/usr/bin/env bash
# Command helper. A thin client of execd, the command service of OpenSandbox in this sandbox.
# It keeps no state. execd holds the status of each command and its log file.
set -u

WAIT_MS=__WAIT_MS__
# The report stays below the cut of execute (24,000 characters), so that the model sees this cut
# notice, which names the log file of the command.
MAX_OUTPUT_BYTES=18000
HEAD_BYTES=6000
TAIL_BYTES=12000
LOG_DIR=/tmp/opensandbox-execd

usage() {
  echo "Usage: bgcmd wait|output|kill <command-id>, or bgcmd list" >&2
  exit 2
}

# execd answers plain HTTP on the loopback address. Print the body, return 1 for a status of 400 or more.
execd() {
  local method=$1 path=$2 reply status
  exec 3<>/dev/tcp/127.0.0.1/44772 || return 1
  printf '%s %s HTTP/1.0\r\nHost: execd\r\n\r\n' "$method" "$path" >&3
  reply=$(cat <&3)
  exec 3<&-
  status=${reply#HTTP/* }
  status=${status%%[!0-9]*}
  printf '%s\n' "${reply#*$'\r\n\r\n'}"
  [ "${status:-500}" -lt 400 ]
}

field() {
  grep -o "\"$1\":[^,}]*" <<<"$2" | head -n 1 | cut -d: -f2-
}

# The state in a status body of execd: "running", or "exited <code>".
state_of() {
  if [ "$(field running "$1")" = true ]; then
    echo running
  else
    echo "exited $(field exit_code "$1")"
  fi
}

# Print the state of the command. Return 1 when execd has no such command.
state() {
  local body
  body=$(execd GET "/command/status/$1") || return 1
  state_of "$body"
}

now_ms() {
  local now=${EPOCHREALTIME/[.,]/}
  echo $((now / 1000))
}

show_output() {
  local log=$1 size
  [ -f "$log" ] || return 0
  size=$(wc -c <"$log")
  if [ "$size" -le "$MAX_OUTPUT_BYTES" ]; then
    cat "$log"
  else
    head -c "$HEAD_BYTES" "$log"
    printf '\n[%s bytes cut from the middle. The whole output is in %s.]\n' \
      "$((size - HEAD_BYTES - TAIL_BYTES))" "$log"
    tail -c "$TAIL_BYTES" "$log"
  fi
}

report() {
  local id=$1 log=$LOG_DIR/$1.output current
  current=$(state "$id") || return 1
  case $current in
    running)
      echo "Command $id is still running."
      echo "Output so far:"
      show_output "$log"
      echo "Log file: $log"
      echo "Run \`bgcmd wait $id\` to wait again, or \`bgcmd kill $id\` to stop it."
      ;;
    *)
      echo "Command $id has ended with exit code ${current#exited }."
      echo "Output:"
      show_output "$log"
      echo "Log file: $log"
      ;;
  esac
}

wait_for() {
  local id=$1 deadline
  deadline=$(($(now_ms) + WAIT_MS))
  while [ "$(state "$id")" = running ] && [ "$(now_ms)" -lt "$deadline" ]; do
    sleep 0.25
  done
  report "$id"
}

kill_command() {
  local id=$1 i
  state "$id" >/dev/null || return 1
  execd DELETE "/command?id=$id" >/dev/null
  for ((i = 0; i < 20; i++)); do
    [ "$(state "$id")" != running ] && break
    sleep 0.25
  done
  report "$id"
}

# One line for each command that execd still has a log file of, oldest first.
list_commands() {
  local log id body command
  echo "STARTED  ID  STATE  COMMAND"
  for log in "$LOG_DIR"/*.output; do
    [ -f "$log" ] || continue
    id=$(basename "$log" .output)
    body=$(execd GET "/command/status/$id") || continue
    command=$(grep -o '"content":"\([^"\\]\|\\.\)*"' <<<"$body" | head -n 1)
    command=${command#\"content\":\"}
    command=${command//\\\"/\"}
    printf '%s  %s  %s  %.80s\n' "$(field started_at "$body" | tr -d '"')" "$id" \
      "$(state_of "$body")" "${command%\"}"
  done | sort
}

[ "${1:-}" = list ] && [ $# -eq 1 ] && {
  list_commands
  exit 0
}
[ $# -eq 2 ] || usage
action=$1
id=$2
case $id in *[!0-9a-fA-F]* | '') usage ;; esac

case $action in
  wait) wait_for "$id" ;;
  output) report "$id" ;;
  kill) kill_command "$id" ;;
  *) usage ;;
esac || {
  echo "No command has the ID $id in this sandbox." >&2
  exit 1
}
