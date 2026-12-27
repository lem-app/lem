#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Run in one of Lem's terminals, it is a coding agent with one session at work,
# as far as the engine can tell: it speaks through lem agent-link, as Claude
# Code's plugin does (internal/agentplugin/shared/link.js), until it is ended.
#
#   agent.sh TITLE
set -euo pipefail
: "${1:?}"
coproc LINK { exec lem agent-link; }
while read -r line <&"${LINK[0]}"; do
  [[ "$line" == *'"t":"linked"'* && "$line" =~ \"n\":([0-9]+) ]] || continue
  printf '%s\n' \
    "{\"t\":\"begin\",\"n\":${BASH_REMATCH[1]},\"session\":{\"agent\":\"claude-code\",\"version\":\"2\",\"id\":\"e2e-$$\",\"cwd\":\"$PWD\"}}" \
    '{"t":"event","event":{"kind":"state","status":"busy"}}' \
    "{\"t\":\"title\",\"title\":\"$1\"}" \
    '{"t":"live"}' >&"${LINK[1]}"
  echo "linked: $1"
done
