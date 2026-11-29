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
# scripts/e2e.sh leaves nothing behind however it ends. For each way a run
# can die mid-phase, this starts a one-topology run in a scratch project,
# waits until its runner container is up (a phase is running), ends it that
# way, and checks that within the bound no container, volume or network
# carries the project's label:
#   TERM   the run's own EXIT trap tears down (a stopped CI step, a lane
#          stopped by the full run)
#   KILL   the run cannot react; its reaper tears down once its PID is gone
# Exits non-zero if anything is left. Builds the images like a run.
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# Made (and marked) as e2e.sh makes its output directories, so a later run
# may delete it (lem_out_dir in lib/build.sh).
# The base first, as an output directory of its own (marked), so a later
# e2e.sh run on it may empty it.
lem_out_dir "${E2E_OUT:-$REPO_ROOT/e2e/out}" >/dev/null || exit 1
OUT="$(lem_out_dir "${E2E_OUT:-$REPO_ROOT/e2e/out}/teardown-test")" || exit 1
rc=0

# How many objects carry the project's label; "?" if a listing fails, which
# never reads as "none left".
left() {
  local label="label=com.docker.compose.project=$1" c v n
  c="$(docker ps -aq --filter "$label")" && v="$(docker volume ls -q --filter "$label")" &&
    n="$(docker network ls -q --filter "$label")" || { echo "?"; return; }
  printf '%s\n%s\n%s\n' "$c" "$v" "$n" | grep -c . || true
}

for sig in TERM KILL; do
  # Named for this checkout, as e2e.sh names its runs (e2e-clean.sh --mine).
  project="lem-e2e-$LEM_CHECKOUT_ID-td$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
  E2E_PROJECT="$project" E2E_PHASES=enroll E2E_PROJECTS=chromium E2E_OUT="$OUT/$sig" \
    bash scripts/e2e.sh >"$OUT/$sig.log" 2>&1 &
  pid=$!
  # The enroll phase's runner container is the sign that a phase is running.
  for _ in $(seq 1 900); do
    docker inspect "$project-run" >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if ! docker inspect "$project-run" >/dev/null 2>&1; then
    echo "teardown-test: $sig: the run never reached a phase (see $OUT/$sig.log)" >&2
    kill -KILL "$pid" 2>/dev/null
    rc=1
    continue
  fi
  before="$(left "$project")"
  kill "-$sig" "$pid"
  for _ in $(seq 1 90); do
    [ "$(left "$project")" = 0 ] && break
    sleep 1
  done
  n="$(left "$project")"
  if [ "$n" = 0 ]; then
    echo "teardown-test: $sig mid-phase: $before containers, volumes and networks, none left"
  else
    echo "teardown-test: $sig mid-phase: $n of $project left after 90 s" >&2
    rc=1
  fi
  wait "$pid" 2>/dev/null
done
exit "$rc"
