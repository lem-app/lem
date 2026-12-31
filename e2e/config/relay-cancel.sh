#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# relay-cancel.sh SESSION...: ends these allocations, through coturn's CLI, as the relay meter does
# (internal/cp/relaymeter/cli.go). Run in coturn's container.
set -euo pipefail
: "${TURN_CLI_PASSWORD:?}"
exec 3<>/dev/tcp/127.0.0.1/5766

# coturn takes what one read gives it as one command, so each waits for the prompt before it.
prompted() {
  local got="" c
  while [[ "$got" != *"$1" ]]; do
    IFS= read -r -d '' -n 1 -t 5 -u 3 c || { echo "relay-cancel: no \"$1\" from coturn's CLI" >&2; exit 1; }
    got+="$c"
  done
}

prompted "Enter password: "
printf '%s\r\n' "$TURN_CLI_PASSWORD" >&3
prompted "> "
for s in "$@"; do
  printf 'cs %s\r\n' "$s" >&3
  prompted "> "
done
