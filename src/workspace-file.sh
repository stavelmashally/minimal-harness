#!/usr/bin/env bash
# Reads or writes one file of the workspace for the sandbox binding.
#
# Input, as environment variables:
#   MH_MODE   read or write
#   MH_PATH   the path from the eval code
#   MH_STAGE  write only: the uploaded content. The script opens it and removes it first.
#   MH_LIMIT  the most bytes of one file
#
# Output: a verdict that ends with a NUL byte, `inside <status> <real path>`, `outside <reason>`
# or `error <message>`. The status is ok, not_found, directory, not_directory, not_regular or
# too_large. After `inside ok`, a read prints the content of the file.
#
# The checks hold for a file tree that does not change while the script runs. A command that
# runs at the same time as root can defeat them, and that gives it nothing: it can already read
# and write every file of the sandbox. The script works in the directory that it opened as
# /workspace and does not look up /workspace by name again, so a rename of /workspace does not
# move a read or a write to another directory.
set -u
exec 2>/dev/null

say() {
  printf '%s\0' "$1"
  exit 0
}

if [[ $MH_MODE == write ]]; then
  exec 5<"$MH_STAGE" || say "error the uploaded content is missing"
  rm -f -- "$MH_STAGE"
fi

[[ $(realpath --version) == *"GNU coreutils"* ]] || say "error the sandbox image needs GNU coreutils"

WORKSPACE=/workspace
cd -P -- "$WORKSPACE" || say "error $WORKSPACE is not available"
[[ $(readlink /proc/$$/cwd) == "$WORKSPACE" ]] || say "outside $WORKSPACE is a symbolic link"

inside() { [[ $1 == "$WORKSPACE" || $1 == "$WORKSPACE"/* ]]; }
outside() { say "outside it resolves to $1, which is outside $WORKSPACE"; }

real=$(realpath -m -- "$MH_PATH") || say "error the path cannot be resolved"
inside "$real" || outside "$real"
# The path from the working directory, which is the directory that the script opened.
relative=.${real#"$WORKSPACE"}

if [[ $MH_MODE == read ]]; then
  [[ -e $relative ]] || say "inside not_found $real"
  [[ -d $relative ]] && say "inside directory $real"
  [[ -f $relative ]] || say "inside not_regular $real"
  exec 4<"$relative" || say "error the file cannot be opened"
  # A link that a command swapped in after the checks above shows in the path of the open file.
  opened=$(readlink /proc/$$/fd/4) || say "error the open file cannot be checked"
  inside "$opened" || outside "$opened"
  [[ -f /proc/$$/fd/4 ]] || say "inside not_regular $real"
  size=$(stat -L -c %s /proc/$$/fd/4) || say "error the file cannot be checked"
  ((size <= MH_LIMIT)) || say "inside too_large $real"
  printf 'inside ok %s\0' "$real"
  head -c "$((MH_LIMIT + 1))" <&4
  exit 0
fi

[[ $real == "$WORKSPACE" ]] && say "inside directory $real"

# Walk to the parent one directory at a time, and after each step ask the kernel where the
# working directory is. The file is then written by name in the last directory that passed.
IFS=/
set -f
# shellcheck disable=SC2206
parts=(${real#"$WORKSPACE"/})
IFS=$' \t\n'
last=$((${#parts[@]} - 1))
for ((i = 0; i < last; i++)); do
  part=${parts[i]}
  if [[ ! -d $part ]]; then
    { [[ -e $part || -L $part ]] && say "inside not_directory $real"; } || true
    mkdir -- "$part" || [[ -d $part ]] || say "error a directory cannot be made"
  fi
  cd -P -- "$part" || say "error a directory cannot be entered"
  here=$(readlink /proc/$$/cwd) || say "error the directory cannot be checked"
  inside "$here" || outside "$here"
done

name=${parts[last]}
[[ -d $name ]] && say "inside directory $real"

# The temporary file is new, and rename replaces a link at the name and does not follow it.
# The harness stops a call that takes too long with TERM, and the trap removes the file.
temporary=.mh-write-$$-$RANDOM
trap 'rm -f -- "$temporary"' EXIT
trap 'exit 1' TERM INT HUP
(
  set -o noclobber
  head -c "$((MH_LIMIT + 1))" <&5 >"$temporary"
) || say "error the file cannot be written"
size=$(stat -c %s -- "$temporary") || say "error the file cannot be checked"
((size <= MH_LIMIT)) || say "error the uploaded content is larger than the limit"
if [[ -f $name ]]; then
  chown --reference="$name" -- "$temporary"
  chmod --reference="$name" -- "$temporary"
fi
mv -T -- "$temporary" "$name" || say "error the file cannot be replaced"
temporary=
say "inside ok $real"
