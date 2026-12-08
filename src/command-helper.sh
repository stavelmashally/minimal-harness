#!/usr/bin/env bash
# Command helper. A thin client of execd, the command service of OpenSandbox in this sandbox.
# It keeps no state. execd holds the status of each command and its log file.
set -u

WAIT_SECONDS=__WAIT_SECONDS__
MAX_OUTPUT_BYTES=24000
HEAD_BYTES=8000
TAIL_BYTES=16000
LOG_DIR=/tmp/opensandbox-execd

usage() {
  echo "Usage: bgcmd wait|output|kill <command-id>" >&2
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
  grep -o "\"$1\":[^,}]*" <<<"$2" | head -n 1 | cut -d: -f2
}

# Print the state of the command: "running", or "exited <code>". Return 1 when execd has no such command.
state() {
  local body
  body=$(execd GET "/command/status/$1") || return 1
  if [ "$(field running "$body")" = true ]; then
    echo running
  else
    echo "exited $(field exit_code "$body")"
  fi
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
  local id=$1 i
  for ((i = 0; i < WAIT_SECONDS * 4; i++)); do
    [ "$(state "$id")" != running ] && break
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
