#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# scripts/e2e.sh leaves nothing behind however it ends: a run killed
# mid-phase with TERM (its EXIT trap) or KILL (its reaper) must leave no
# container, volume or network of its project.
#
#   scripts/e2e-teardown-test.sh

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# The base marked first, so a later e2e.sh run may empty it.
lem_out_dir "${E2E_OUT:-$REPO_ROOT/e2e/out}" >/dev/null || exit 1
OUT="$(lem_out_dir "${E2E_OUT:-$REPO_ROOT/e2e/out}/teardown-test")" || exit 1
rc=0

# "?" if a listing fails, which never reads as "none left".
left() {
  local label="label=com.docker.compose.project=$1" c v n
  c="$(docker ps -aq --filter "$label")" && v="$(docker volume ls -q --filter "$label")" &&
    n="$(docker network ls -q --filter "$label")" || { echo "?"; return; }
  printf '%s\n%s\n%s\n' "$c" "$v" "$n" | grep -c . || true
}

for sig in TERM KILL; do
  # Named as e2e.sh names its runs, so e2e-clean.sh --mine finds it.
  project="lem-e2e-$LEM_CHECKOUT_ID-td$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')"
  E2E_PROJECT="$project" E2E_PHASES=enroll E2E_PROJECTS=chromium E2E_OUT="$OUT/$sig" \
    bash scripts/e2e.sh >"$OUT/$sig.log" 2>&1 &
  pid=$!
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
