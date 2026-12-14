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
# The browser runtime harness (web/tests-runtime/README.md): the real
# resource-frame runtime and dashboard against a fake control plane and a
# fake host, in Docker, driven by Playwright.
#
#   scripts/runtime-e2e.sh                          # every spec, every engine
#   scripts/runtime-e2e.sh --project=chromium hostile-app
#
# For CI's matrix (and anyone): RT_PROJECT=<engine> adds --project=<engine>;
# RT_SHARD=<i>/<n> runs Playwright's shard i of n (by spec file), so n
# runners split the suite, each with its own topology.
#
# RT_SPLIT=2 splits this run's specs (or its RT_SHARD) between two runners on
# one machine, each against fakes of its own (the compose profile shard2):
# within a runner the specs stay serial, as they read their fakes' logs and
# set hooks that hold for the whole fake. It is the default under CI when
# RT_SHARD is not set (one job running a whole engine), 1 otherwise. The
# second runner's output lines start "[2] ", its results go to playwright-2/
# in the output, and its retried tests are added to playwright/retried.txt
# (each runner's retried.json stays in its own directory).
#
# Its own compose project (lem-rt), network and subnet (172.30.232.0/24):
# it never touches the e2e harness. Those are fixed, so runs from several
# checkouts take turns (a lock file, RT_LOCK, and a check on the daemon:
# see below for what each covers); the images are each checkout's own
# (lem-rt-<name>:local-<checkout id>, or RT_TAG), their IDs taken from the
# build and checked before `up`, the suite and on its runner. Images are
# built with network access; the run itself has none. Output:
# web/tests-runtime/out/ (or $RT_OUT; deleted before a run only if these
# scripts made it, see lem_fresh_out in lib/build.sh).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

PROJECT=lem-rt
# This checkout's tags (scripts/lib/build.sh), and the lock that lets one
# lem-rt topology run at a time (below, for its limits).
export RT_TAG="${RT_TAG:-local-$LEM_CHECKOUT_ID}"
LOCK="${RT_LOCK:-/tmp/lem-rt-$(id -u).lock}"
RT_WAIT="${RT_WAIT:-3600}"
COMPOSE=(docker compose --file web/tests-runtime/compose.yaml --project-name "$PROJECT")
RUNNER="$PROJECT-playwright-run"
RUNNER2="$PROJECT-playwright-run-2"
OUT="${RT_OUT:-$REPO_ROOT/web/tests-runtime/out}"
if [ -z "${RT_SPLIT:-}" ]; then
  if [ -n "${CI:-}" ] && [ -z "${RT_SHARD:-}" ]; then RT_SPLIT=2; else RT_SPLIT=1; fi
fi
case "$RT_SPLIT" in 1 | 2) ;; *) echo "runtime-e2e: RT_SPLIT is 1 or 2, not $RT_SPLIT" >&2; exit 2 ;; esac
shard_i=1 shard_n=1
if [ -n "${RT_SHARD:-}" ]; then
  if ! [[ "$RT_SHARD" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    echo "runtime-e2e: RT_SHARD is <i>/<n> with 1 <= i <= n, not $RT_SHARD" >&2
    exit 2
  fi
  shard_i="${BASH_REMATCH[1]}" shard_n="${BASH_REMATCH[2]}"
fi
# Playwright's arguments ahead of the caller's.
pw=()
[ -n "${RT_PROJECT:-}" ] && pw+=("--project=$RT_PROJECT")
# Every profile, for the logs and the teardown: what a sharded run (or a
# killed one) left goes too.
ALL=(--profile run --profile shard2)

say() { printf '==> %s\n' "$*"; }

cleanup() {
  local rc=$?
  set +e
  if [ "$RT_SPLIT" = 2 ]; then
    "${COMPOSE[@]}" "${ALL[@]}" logs --no-color fakecp fakehost fakecp2 fakehost2 >"$OUT/compose.log" 2>&1
  else
    "${COMPOSE[@]}" --profile run logs --no-color fakecp fakehost >"$OUT/compose.log" 2>&1
  fi
  local copied1=0 copied2=0
  docker cp "$RUNNER:/rt/tests/results" "$OUT/playwright" >/dev/null 2>&1 || copied1=$?
  # Where a pass only on retry is not fatal, a lost record fails the run.
  if [ "$rc" = 0 ]; then lem_retried_record_ok "$copied1" "$OUT/playwright" <(docker logs "$RUNNER" 2>&1) || rc=1; fi
  if [ "$RT_SPLIT" = 2 ]; then
    docker cp "$RUNNER2:/rt/tests/results" "$OUT/playwright-2" >/dev/null 2>&1 || copied2=$?
    if [ "$rc" = 0 ]; then lem_retried_record_ok "$copied2" "$OUT/playwright-2" <(docker logs "$RUNNER2" 2>&1) || rc=1; fi
  fi
  if [ "$RT_SPLIT" = 2 ] && [ "$copied2" = 0 ]; then
    # One list of retried tests for the run (the CI job summary reads it).
    if [ -s "$OUT/playwright-2/retried.txt" ]; then
      mkdir -p "$OUT/playwright"
      cat "$OUT/playwright-2/retried.txt" >>"$OUT/playwright/retried.txt"
    fi
  fi
  docker rm -f "$RUNNER" "$RUNNER2" >/dev/null 2>&1
  "${COMPOSE[@]}" "${ALL[@]}" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  lem_checkout_footprint
  exit "$rc"
}

check_containment() {
  local net="${PROJECT}_rt" id ids
  [ "$(docker network inspect --format '{{.Internal}}' "$net")" = "true" ] || { echo "containment: $net is not internal" >&2; return 1; }
  # A failed or empty listing fails the check: it must not pass unchecked.
  # Both pairs' (profile shard2), whichever run.
  ids="$("${COMPOSE[@]}" "${ALL[@]}" ps --all --quiet)" && [ -n "$ids" ] ||
    { echo "containment: cannot list the containers of $PROJECT" >&2; return 1; }
  for id in $ids; do
    docker inspect --format '{{.Name}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}} {{end}}' "$id" | {
      read -r name privileged mode ports mounts || true
      case "$mode" in "$net" | none) ;; *) echo "containment: $name uses $mode" >&2; exit 1 ;; esac
      [ "$privileged" = "false" ] && [ "$ports" = "0" ] || { echo "containment: $name is privileged or publishes ports" >&2; exit 1; }
      for m in $mounts; do [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }; done
    }
  done
}

# The output directory: deleted only if these scripts made it (lib/build.sh).
OUT="$(lem_fresh_out "$OUT" "$REPO_ROOT/web/tests-runtime/out")" || exit 1

say "building images (lem-rt-*:$RT_TAG, builder $LEM_BUILDER)"
lem_builder
# The IDs come from the build's own metadata (lem_compose_build); an image
# the topology names that the build did not make is recorded as not built.
RT_IMAGES="$(LEM_BAKE_PROGRESS=quiet lem_compose_build "${COMPOSE[@]}" --profile run)"
refs="$("${COMPOSE[@]}" --profile run config --images)"
for r in $(sort -u <<<"$refs"); do
  awk -v r="$r" '$1 == r {f = 1} END {exit !f}' <<<"$RT_IMAGES" || RT_IMAGES="$RT_IMAGES"$'\n'"$r -"
done
lem_after_build
printf '%s\n' "$RT_IMAGES" | sed 's/^/==> image /'

# The topology's project, network and addresses are fixed: one run at a
# time, whichever checkout it is from. Two guards:
#  - a file lock (RT_LOCK, default /tmp/lem-rt-<uid>.lock), held until the
#    script exits, its cleanup included, waited for at most RT_WAIT s. It
#    covers the runs of one user that share /tmp; another user's, or a
#    sandbox's with its own /tmp, on the same Docker daemon do not see it;
#  - so, on the daemon: while a lem-rt container of another checkout is
#    running (another user's, a sandbox's, or an older script that takes no
#    lock), this run waits (RT_WAIT s) and never tears it down. A failed
#    listing counts as running. A window remains between this check and
#    `up` in which a run that does not see the lock can start.
if [ "$LOCK" != none ]; then
  lem_take_lock "$LOCK" "$RT_WAIT" "another runtime run on this host" ||
    { echo "runtime-e2e: no lock (RT_LOCK=none relies on the daemon-side check alone; see docker ps --filter label=com.docker.compose.project=$PROJECT)" >&2; exit 1; }
fi
foreign_running() { lem_foreign_running "$PROJECT" "$REPO_ROOT/web/tests-runtime"; }
waited=0
while foreign_running; do
  [ "$waited" = 0 ] && say "waiting for another checkout's running $PROJECT topology to end (up to $RT_WAIT s)"
  if [ "$waited" -ge "$RT_WAIT" ]; then
    echo "runtime-e2e: another checkout's $PROJECT topology is still running (or Docker cannot list it); refusing to tear it down. End it in that checkout (scripts/e2e-clean.sh --mine)" >&2
    exit 1
  fi
  sleep 10
  waited=$((waited + 10))
done
# What is left is this checkout's own (a killed run's): it goes.
"${COMPOSE[@]}" "${ALL[@]}" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
docker rm -f "$RUNNER" "$RUNNER2" >/dev/null 2>&1 || true
trap cleanup EXIT
# Stopped (scripts/gate.sh's Ctrl-C, a CI cancel): the teardown still runs.
trap 'exit 143' INT TERM HUP

# The guard, as in scripts/e2e.sh: the tags still name the IDs just built,
# and the containers run them.
check_images() {
  if ! lem_check_images "$RT_IMAGES" "$PROJECT"; then
    echo "runtime-e2e: ABORTING before $1: the images changed under this run (another build moved lem-rt-*:$RT_TAG?)" >&2
    exit 1
  fi
}

say "starting (shard: $shard_i/$shard_n; runners: $RT_SPLIT)"
# Read by lib/retry-reporter.ts in the runners: exactly `report` (the merge
# queue, main's push runs) names a pass only on retry without failing the run.
[ "${LEM_RETRIED_PASS:-}" != report ] || say "a test that passes only on its retry is reported, not fatal (the merge queue, main)"
check_images up
if [ "$RT_SPLIT" = 2 ]; then
  "${COMPOSE[@]}" "${ALL[@]}" up --detach --quiet-pull fakecp fakehost fakecp2 fakehost2
else
  "${COMPOSE[@]}" up --detach --quiet-pull fakecp fakehost
fi
check_containment

say "running the suite"
check_images "the suite"
# Detached, so the runner itself is checked against the record before its
# output is followed; its exit status is the script's.
if [ "$RT_SPLIT" = 1 ]; then
  # A shard that holds no test fails (Playwright's "No tests found").
  [ "$shard_n" -gt 1 ] && pw+=("--shard=$shard_i/$shard_n")
  "${COMPOSE[@]}" run --detach --name "$RUNNER" playwright pnpm exec playwright test "${pw[@]}" "$@" >/dev/null
  check_images "the suite (its runner)"
  docker logs --follow "$RUNNER" 2>&1 || true
  code="$(docker wait "$RUNNER")"
  exit "$code"
fi
# Two runners, each against its own fakes (already up: --no-deps, so the
# two runs start nothing of each other's): shard i of n becomes shards 2i-1
# and 2i of 2n. Playwright splits the specs by file, so one half may hold
# no test (--pass-with-no-tests); the run fails below unless the two ran at
# least one test between them.
"${COMPOSE[@]}" "${ALL[@]}" run --detach --no-deps --name "$RUNNER" playwright \
  pnpm exec playwright test "${pw[@]}" --shard=$((2 * shard_i - 1))/$((2 * shard_n)) --pass-with-no-tests "$@" >/dev/null
"${COMPOSE[@]}" "${ALL[@]}" run --detach --no-deps --name "$RUNNER2" playwright2 \
  pnpm exec playwright test "${pw[@]}" --shard=$((2 * shard_i))/$((2 * shard_n)) --pass-with-no-tests "$@" >/dev/null
check_images "the suite (its runners)"
docker logs --follow "$RUNNER" 2>&1 &
docker logs --follow "$RUNNER2" 2>&1 | sed -u 's/^/[2] /' &
wait || true
code1="$(docker wait "$RUNNER")"
code2="$(docker wait "$RUNNER2")"
# --pass-with-no-tests must not let an empty half pass alone: the tests the
# two runners ran, from Playwright's own "Running N tests" line.
ran="$(for r in "$RUNNER" "$RUNNER2"; do docker logs "$r" 2>&1; done |
  sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' | awk '{ n += $1 } END { print n + 0 }')"
say "tests run by the two runners: $ran"
if [ "$ran" = 0 ]; then
  echo "runtime-e2e: neither runner ran a test (shard $shard_i/$shard_n)" >&2
  exit 1
fi
[ "$code1" = 0 ] || exit "$code1"
exit "$code2"
