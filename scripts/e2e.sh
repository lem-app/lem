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
# The end-to-end harness, start to finish (see e2e/README.md):
#
#   1. build every image from this checkout (the only step with network);
#   2. bring up e2e/compose.yaml on its internal network;
#   3. check containment: the network is internal, nothing is published,
#      privileged, host-networked or bind-mounted;
#   4. run the Playwright suite, whose ratchet passes only if exactly the
#      tests in e2e/known-failing.txt fail;
#   5. copy logs and Playwright output to e2e/out/ (or $E2E_OUT), then tear
#      down containers, network and volumes, whatever happened.
#
# Exits non-zero on any unexpected result. Extra arguments go to
# `playwright test`, e.g.  scripts/e2e.sh --project=chromium -g terminal
# (a filtered run skips the ratchet's stale-entry check).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

PROJECT=lem-e2e
COMPOSE=(docker compose --file e2e/compose.yaml --project-name "$PROJECT")
RUNNER="$PROJECT-playwright-run"
OUT="${E2E_OUT:-$REPO_ROOT/e2e/out}"
started=$SECONDS

say() { printf '==> %s\n' "$*"; }

cleanup() {
  local rc=$?
  set +e
  say "collecting logs into $OUT"
  "${COMPOSE[@]}" --profile run logs --no-color --timestamps >"$OUT/compose.log" 2>&1
  "${COMPOSE[@]}" cp agent-a:/logs "$OUT/logs" >/dev/null 2>&1
  docker cp "$RUNNER:/e2e/tests/results" "$OUT/playwright" >/dev/null 2>&1
  docker rm -f "$RUNNER" >/dev/null 2>&1
  say "tearing down"
  "${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  say "wall clock: $((SECONDS - started)) s"
  exit "$rc"
}

# Containment, checked on what Docker actually created rather than on what
# compose.yaml says.
check_containment() {
  local net="${PROJECT}_e2e" bad=0 id name
  if [ "$(docker network inspect --format '{{.Internal}}' "$net")" != "true" ]; then
    echo "containment: network $net is not internal" >&2
    bad=1
  fi
  for id in $("${COMPOSE[@]}" ps --all --quiet); do
    name="$(docker inspect --format '{{.Name}}' "$id")"
    docker inspect --format \
      '{{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}} {{end}}' \
      "$id" | {
      read -r privileged mode ports mounts || true
      case "$mode" in
        "${net}" | none) ;;
        *) echo "containment: $name uses network mode $mode" >&2; exit 1 ;;
      esac
      [ "$privileged" = "false" ] || { echo "containment: $name is privileged" >&2; exit 1; }
      [ "$ports" = "0" ] || { echo "containment: $name publishes ports" >&2; exit 1; }
      for m in $mounts; do
        [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }
      done
    } || bad=1
  done
  return "$bad"
}

rm -rf "$OUT"
mkdir -p "$OUT"

say "building images"
"${COMPOSE[@]}" --profile run build

# A previous run that was killed before its own teardown.
"${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
docker rm -f "$RUNNER" >/dev/null 2>&1 || true

trap cleanup EXIT

say "starting the topology"
"${COMPOSE[@]}" up --detach --quiet-pull

say "checking containment"
check_containment

say "running the suite"
"${COMPOSE[@]}" run --name "$RUNNER" playwright pnpm exec playwright test "$@"
