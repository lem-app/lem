#!/bin/sh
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
# The connector side of ADR-0001 #1: `lem connect` to agent-a's terminal
# and run one command, once trusting the run's CA (LEM_CA_FILE) and once
# with the system store only, which lacks it. Each attempt's output and
# exit status go to /logs/connector-<name>.log for signaling.spec.ts.
set -u
log=/logs/agent-a-shell.log
url=
i=0
while :; do
  if grep -qx Ready "$log" 2>/dev/null; then
    url=$(sed -n 's/^URL: //p' "$log" | head -n 1)
    [ -n "$url" ] && break
  fi
  i=$((i + 1))
  [ "$i" -lt 240 ] || { echo "connector: agent-a-shell never registered" >&2; exit 1; }
  sleep 0.5
done

attempt() {
  name=$1 ca=$2
  out=/logs/connector-$name.log
  LEM_CA_FILE=$ca lem connect -home "/data/$name" -nosave -timeout 20s "$url" \
    -- echo connector-ran-on-agent-a >"$out.tmp" 2>&1 </dev/null
  echo "exit=$?" >>"$out.tmp"
  mv "$out.tmp" "$out" # the test reads only a finished log
}
attempt trusted /certs/ca.crt
attempt untrusted ""
exec sleep infinity
