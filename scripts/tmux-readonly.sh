#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# tmux-readonly.sh DIR: prints, one line each and sorted, "name alias" (alias
# "-" if none) of every tmux command whose cmd_entry in DIR/cmd-*.c is
# marked CMD_READONLY: the commands tmux runs for a read-only client, which
# is what the view guard's audit table (viewaudit.go) records per version.
# Used by docker/tmux-canary.Dockerfile on tmux's release and master
# sources; it reads the source as text and runs none of it.
# ---------------------------------------------------------------------------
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
