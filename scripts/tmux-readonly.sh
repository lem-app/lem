#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# tmux-readonly.sh DIR: "name alias" of every tmux command in DIR/cmd-*.c
# marked CMD_READONLY, sorted. Reads the source as text and runs none of it.
set -eu
dir="$1"
ls "$dir"/cmd-*.c >/dev/null
for f in "$dir"/cmd-*.c; do
  awk '
    /^const struct cmd_entry [A-Za-z0-9_]+ = \{/ { in_entry = 1; name = ""; alias = "-"; ro = 0; next }
    !in_entry { next }
    /\.name[ \t]*=[ \t]*"/ { match($0, /"[^"]*"/); name = substr($0, RSTART + 1, RLENGTH - 2) }
    /\.alias[ \t]*=[ \t]*"/ { match($0, /"[^"]*"/); alias = substr($0, RSTART + 1, RLENGTH - 2) }
    /CMD_READONLY/ { ro = 1 }
    /^\};/ {
      if (name == "") { print "unparsed entry in " FILENAME > "/dev/stderr"; exit 1 }
      if (ro) print name, alias
      in_entry = 0
    }
  ' "$f"
done | LC_ALL=C sort
