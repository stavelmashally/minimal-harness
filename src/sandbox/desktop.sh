#!/usr/bin/env bash
# Desktop program. A thin client of the AIO Sandbox API, which listens on 127.0.0.1:8080 in this
# sandbox. It keeps no state, except the screenshot files in the workspace.
set -u

API=http://127.0.0.1:8080
SHOT_DIR=/workspace/.desktop
# The API and the browser need some seconds after the sandbox starts.
READY_SECONDS=${DESKTOP_READY_SECONDS:-60}
# A window needs a moment to draw after an action, so the screenshot waits.
SETTLE_SECONDS=${DESKTOP_SETTLE_SECONDS:-0.5}
REQUEST_SECONDS=30
# The harness gives each sandbox its own key. The API refuses a call with no key, so another
# sandbox on the same network cannot use it.
KEY_HEADER="X-AIO-API-Key: ${SANDBOX_API_KEY:-}"

usage() {
  cat >&2 <<'USAGE'
Usage: desktop [--no-screenshot] <command>
  screenshot                  save a screenshot and print its path
  click X Y [left|right|middle|double]
  move X Y
  drag X1 Y1 X2 Y2
  scroll DX DY                DY > 0 scrolls down, DY < 0 scrolls up, DX > 0 scrolls right
  type TEXT
  key KEY                     one key, for example Enter, Tab, Escape
  hotkey KEY1 KEY2 ...        keys that go down together, for example ctrl l
  wait SECONDS
  info                        screen size and browser addresses
An action takes a screenshot when it ends, unless you give --no-screenshot.
USAGE
  exit 2
}

die() {
  echo "desktop: $*" >&2
  exit 1
}

# The text of a JSON string value for a JSON body.
json_text() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  printf '%s' "$s"
}

is_number() { [[ ${1:-} =~ ^-?[0-9]+(\.[0-9]+)?$ ]]; }
is_integer() { [[ ${1:-} =~ ^-?[0-9]+$ ]]; }

# Wait until the API answers and the browser has started. The first call after a sandbox
# starts is the one that waits. A later call finds the browser at once.
wait_ready() {
  local deadline=$((SECONDS + READY_SECONDS))
  until curl -sf --max-time 3 -H "$KEY_HEADER" -o /dev/null "$API/v1/browser/info"; do
    [ "$SECONDS" -lt "$deadline" ] ||
      die "the desktop is not ready after $READY_SECONDS seconds. The browser or the API did not start."
    sleep 0.5
  done
}

# Send an action to the API. $1 is the JSON body.
act() {
  local body reply code
  body=$(mktemp)
  code=$(curl -s --max-time "$REQUEST_SECONDS" -H "$KEY_HEADER" -o "$body" -w '%{http_code}' \
    -X POST "$API/v1/browser/actions" -H 'Content-Type: application/json' -d "$1") ||
    code=000
  reply=$(<"$body")
  rm -f "$body"
  if [ "$code" != 200 ] || [[ $reply == *'"success":false'* ]]; then
    # The API words its fault in "message" and in each "errors" item.
    local why
    why=$(grep -o '"message":"[^"]*"' <<<"$reply" | cut -d'"' -f4 | paste -sd ' ' -)
    die "the action failed (HTTP $code). ${why:-No answer from the API.}"
  fi
}

screenshot() {
  local last n file headers width height
  mkdir -p "$SHOT_DIR" || die "cannot make $SHOT_DIR"
  last=$(find "$SHOT_DIR" -maxdepth 1 -name 'shot-*.png' | sed 's/.*shot-\([0-9]*\)\.png/\1/' | sort -n | tail -n 1)
  n=$((${last:-0} + 1))
  # The model can run two desktop commands at the same time. noclobber makes the creation of the
  # file atomic, so each command gets its own number.
  until (set -o noclobber && : >"$SHOT_DIR/shot-$n.png") 2>/dev/null; do n=$((n + 1)); done
  file=$SHOT_DIR/shot-$n.png
  headers=$(mktemp)
  curl -sf --max-time "$REQUEST_SECONDS" -H "$KEY_HEADER" -D "$headers" -o "$file" "$API/v1/browser/screenshot" ||
    die "the screenshot failed. The API did not answer with an image."
  [ "$(head -c 4 "$file" | tail -c 3)" = PNG ] || die "the screenshot is not a PNG file."
  width=$(grep -i '^x-screen-width:' "$headers" | tr -dc '0-9')
  height=$(grep -i '^x-screen-height:' "$headers" | tr -dc '0-9')
  rm -f "$headers"
  echo "[[screenshot $file]]"
  echo "Screen: ${width:-?}x${height:-?} pixels. The point 0 0 is the top left."
}

take_screenshot=1
[ "${1:-}" = --no-screenshot ] && {
  take_screenshot=0
  shift
}
[ $# -ge 1 ] || usage
command=$1
shift

body=
case $command in
  screenshot) [ $# -eq 0 ] || usage ;;
  info) [ $# -eq 0 ] || usage ;;
  click)
    [ $# -ge 2 ] && [ $# -le 3 ] && is_number "$1" && is_number "$2" || usage
    kind=${3:-left}
    case $kind in
      left | right | middle) body="{\"action_type\":\"CLICK\",\"x\":$1,\"y\":$2,\"button\":\"$kind\"}" ;;
      double) body="{\"action_type\":\"CLICK\",\"x\":$1,\"y\":$2,\"button\":\"left\",\"num_clicks\":2}" ;;
      *) usage ;;
    esac
    ;;
  move)
    [ $# -eq 2 ] && is_number "$1" && is_number "$2" || usage
    body="{\"action_type\":\"MOVE_TO\",\"x\":$1,\"y\":$2}"
    ;;
  drag)
    [ $# -eq 4 ] && is_number "$1" && is_number "$2" && is_number "$3" && is_number "$4" || usage
    ;;
  scroll)
    [ $# -eq 2 ] && is_integer "$1" && is_integer "$2" || usage
    # The API scrolls up for a positive dy. The browser delta of a wheel is the other way round,
    # so this program turns the sign.
    dy=${2#-}
    [ "$dy" = "$2" ] && dy=-$dy
    body="{\"action_type\":\"SCROLL\",\"dx\":$1,\"dy\":$dy}"
    ;;
  type)
    [ $# -ge 1 ] || usage
    body="{\"action_type\":\"TYPING\",\"text\":\"$(json_text "$*")\"}"
    ;;
  key)
    [ $# -eq 1 ] || usage
    body="{\"action_type\":\"PRESS\",\"key\":\"$(json_text "$1")\"}"
    ;;
  hotkey)
    [ $# -ge 1 ] || usage
    keys=
    for key in "$@"; do keys="$keys${keys:+,}\"$(json_text "$key")\""; done
    body="{\"action_type\":\"HOTKEY\",\"keys\":[$keys]}"
    ;;
  wait)
    [ $# -eq 1 ] && is_number "$1" || usage
    body="{\"action_type\":\"WAIT\",\"duration\":$1}"
    ;;
  *) usage ;;
esac

wait_ready
case $command in
  screenshot)
    screenshot
    exit 0
    ;;
  info)
    curl -sf --max-time "$REQUEST_SECONDS" -H "$KEY_HEADER" "$API/v1/browser/info" || die "the API did not answer."
    echo
    exit 0
    ;;
  drag)
    # The API drags from the position of the pointer, so the pointer moves to the start first.
    act "{\"action_type\":\"MOVE_TO\",\"x\":$1,\"y\":$2}"
    body="{\"action_type\":\"DRAG_TO\",\"x\":$3,\"y\":$4}"
    ;;
esac
act "$body"
echo "Done: $command."
if [ "$take_screenshot" = 1 ]; then
  sleep "$SETTLE_SECONDS"
  screenshot
fi
