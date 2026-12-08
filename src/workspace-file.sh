#!/usr/bin/env bash
# Reads or writes one file of the workspace. It is the only code that decides which paths the
# sandbox binding can reach, and it checks the path as the sandbox resolves it, in the same
# command as the file operation.
#
# Input, as environment variables:
#   MH_MODE   read or write
#   MH_PATH   the path from the eval code
#   MH_STAGE  read: the file that gets a copy of the content. write: the file that holds it.
#   MH_LIMIT  the most bytes that one read can copy
#
# Output, one line: `inside <status> <real path>`, `outside <reason>` or `error <message>`.
# The status is ok, not_found, directory, not_directory, not_regular or too_large.
set -u

say() {
  printf '%s' "$*"
  exit 0
}

WORKSPACE=/workspace
if [[ -L $WORKSPACE ]]; then
  say "outside $WORKSPACE is a symbolic link"
fi
root=$(realpath -- "$WORKSPACE") || say "error /workspace is not available"
cd -- "$root" || say "error /workspace is not available"

inside() { [[ $1 == "$root" || $1 == "$root"/* ]]; }
outside_reason() { printf 'it resolves to %s, which is outside %s' "$1" "$WORKSPACE"; }

real=$(realpath -m -- "$MH_PATH") || say "error the path cannot be resolved"
inside "$real" || say "outside $(outside_reason "$real")"

if [[ $MH_MODE == read ]]; then
  [[ -e $real ]] || say "inside not_found $real"
  [[ -d $real ]] && say "inside directory $real"
  [[ -f $real ]] || say "inside not_regular $real"
  # The check above can be stale when a command swaps a link now. The check below reads the
  # path of the file that is open, so the content of a file outside never leaves this command.
  {
    opened=$(readlink "/proc/$$/fd/3") || say "error the open file cannot be checked"
    inside "$opened" || say "outside $(outside_reason "$opened")"
    head -c "$((MH_LIMIT + 1))" <&3 >"$MH_STAGE" || say "error the file cannot be copied"
  } 3<"$real" 2>/dev/null || say "error the file cannot be opened"
  size=$(stat -c %s -- "$MH_STAGE") || say "error the copy cannot be checked"
  ((size <= MH_LIMIT)) || say "inside too_large $real"
  say "inside ok $real"
fi

[[ $real == "$root" ]] && say "inside directory $real"

# Walk to the parent one directory at a time. After each step, ask the kernel where the
# working directory is. A link that a command put into the path leads outside, and the
# check sees it. The file is written by name in the directory that the check approved.
IFS=/
set -f
# shellcheck disable=SC2206
parts=(${real#"$root"/})
IFS=$' \t\n'
last=$((${#parts[@]} - 1))
for ((i = 0; i < last; i++)); do
  part=${parts[i]}
  if [[ ! -d $part ]]; then
    { [[ -e $part || -L $part ]] && say "inside not_directory $real"; } || true
    mkdir -- "$part" 2>/dev/null || [[ -d $part ]] || say "error a directory cannot be made"
  fi
  cd -P -- "$part" 2>/dev/null || say "error a directory cannot be entered"
  here=$(readlink "/proc/$$/cwd") || say "error the directory cannot be checked"
  inside "$here" || say "outside $(outside_reason "$here")"
done

name=${parts[last]}
[[ -d $name ]] && say "inside directory $real"
# The temporary file is new, and rename replaces a link at the name and does not follow it.
temporary=".write-$$-$RANDOM"
if ! (
  set -o noclobber
  cat -- "$MH_STAGE" >"$temporary"
) 2>/dev/null; then
  rm -f -- "$temporary"
  say "error the file cannot be written"
fi
[[ -f $name ]] && chmod --reference="$name" -- "$temporary" 2>/dev/null
if ! mv -T -- "$temporary" "$name" 2>/dev/null; then
  rm -f -- "$temporary"
  say "error the file cannot be replaced"
fi
say "inside ok $real"
