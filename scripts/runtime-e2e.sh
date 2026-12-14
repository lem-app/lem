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
# RT_SHARD=<i>/<n> runs Playwright's shard i of n (by spec file, or by test
# with --fully-parallel, as CI runs it), so n
# runners split the suite, each with its own topology.
#
# RT_SPLIT=<k> splits this run's specs (or its RT_SHARD) between k runners
# on one machine, each against a topology of its own (its own compose
# project, network, fakes): within a runner the specs stay serial, as they
# read their fakes' logs and set hooks that hold for the whole fake. It is
# 2 under CI when RT_SHARD is not set (one job running a whole engine), 1
# otherwise; scripts/gate.sh sets it from the machine's cores. Runner i's
# output lines start "[i] " (from the second), its results go to
# playwright-<i>/ in the output (the first's to playwright/), and every
# runner's retried tests are added to playwright/retried.txt (each runner's
# retried.json stays in its own directory).
#
# Each run has its own compose projects (lem-rt-<checkout id>-<random>-<i>,
# or RT_COMPOSE_PROJECT in place of the stem), and each topology a /24 of
# its own under 172.30.0.0/16 (lem_pick_subnet in lib/build.sh, reserved
# for this script while it lives), so runs from several checkouts go at
# once and never touch each other or the e2e harness. The subnets are
# given, not drawn from Docker's address pools, so k topologies do not use
# up the pools other harnesses draw from; with no /24 free the run fails,
# saying so. The images are each checkout's own (lem-rt-<name>:local-
# <checkout id>, or RT_TAG), built once a run, their IDs taken from the
# build and checked before `up`, the suite and on each runner: a run of the
# same checkout that builds meanwhile moves the tags (every build makes new
# IDs), and this one aborts rather than run code it did not build. Images
# are built with network access; the run itself has none. Output:
# web/tests-runtime/out/ (or $RT_OUT; deleted before a run only if these
# scripts made it, see lem_fresh_out in lib/build.sh). A run killed
# outright (SIGKILL) leaves its projects: scripts/e2e-clean.sh --mine.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# This checkout's tags (scripts/lib/build.sh); this run's projects.
export RT_TAG="${RT_TAG:-local-$LEM_CHECKOUT_ID}"
PROJECT="${RT_COMPOSE_PROJECT:-lem-rt-$LEM_CHECKOUT_ID-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"
# scripts/e2e-clean.sh knows Lem's projects by this shape.
[[ "$PROJECT" =~ ^lem-rt-[a-z0-9-]+$ ]] || { echo "runtime-e2e: RT_COMPOSE_PROJECT is lem-rt-<lower-case letters, digits, dashes>, not $PROJECT" >&2; exit 2; }
OUT="${RT_OUT:-$REPO_ROOT/web/tests-runtime/out}"
if [ -z "${RT_SPLIT:-}" ]; then
  if [ -n "${CI:-}" ] && [ -z "${RT_SHARD:-}" ]; then RT_SPLIT=2; else RT_SPLIT=1; fi
fi
# A /24 each, out of the 200 lem_pick_subnet deals from: 64 leaves the
# rest for other runs.
[[ "$RT_SPLIT" =~ ^[1-9][0-9]*$ ]] && [ "$RT_SPLIT" -le 64 ] ||
  { echo "runtime-e2e: RT_SPLIT is 1 to 64, not $RT_SPLIT" >&2; exit 2; }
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
TOPOS=$(seq 1 "$RT_SPLIT")

say() { printf '==> %s\n' "$*"; }

# Topology i: its project, its subnet (NETS[i]), its runner, its output.
NETS=()
project_of() { echo "$PROJECT-$1"; }
runner_of() { echo "$PROJECT-$1-run"; }
results_of() { if [ "$1" = 1 ]; then echo "$OUT/playwright"; else echo "$OUT/playwright-$1"; fi; }
compose_log_of() { if [ "$1" = 1 ]; then echo "$OUT/compose.log"; else echo "$OUT/compose-$1.log"; fi; }
# rt I COMPOSE-ARGS...: docker compose on topology I.
rt() {
  local i="$1"
  shift
  RT_NET="${NETS[$i]}" docker compose --file web/tests-runtime/compose.yaml --project-name "$(project_of "$i")" "$@"
}

started_up=0
# The background `up`s: the teardown waits for them all, or a topology
# finishing its `up` after its teardown would be left running.
pids=()
cleanup() {
  local rc=$? i copied
  set +e
  [ "${#pids[@]}" = 0 ] || wait "${pids[@]}" 2>/dev/null
  if [ "$started_up" = 1 ]; then
    for i in $TOPOS; do
      rt "$i" --profile run logs --no-color fakecp fakehost >"$(compose_log_of "$i")" 2>&1
      copied=0
      docker cp "$(runner_of "$i"):/rt/tests/results" "$(results_of "$i")" >/dev/null 2>&1 || copied=$?
      # Where a pass only on retry is not fatal, a lost record fails the run.
      if [ "$rc" = 0 ]; then lem_retried_record_ok "$copied" "$(results_of "$i")" <(docker logs "$(runner_of "$i")" 2>&1) || rc=1; fi
    done
    # One list of retried tests for the run (the CI job summary reads it).
    for i in $TOPOS; do
      [ "$i" != 1 ] && [ -s "$OUT/playwright-$i/retried.txt" ] || continue
      mkdir -p "$OUT/playwright"
      cat "$OUT/playwright-$i/retried.txt" >>"$OUT/playwright/retried.txt"
    done
  fi
  # By the projects' labels: the runners (compose run) carry them too.
  for i in $TOPOS; do lem_teardown_project "$(project_of "$i")" & done
  wait
  lem_checkout_footprint
  exit "$rc"
}

check_containment() {
  local i="$1" project net id ids
  project="$(project_of "$i")"
  net="${project}_rt"
  [ "$(docker network inspect --format '{{.Internal}}' "$net")" = "true" ] || { echo "containment: $net is not internal" >&2; return 1; }
  # A failed or empty listing fails the check: it must not pass unchecked.
  ids="$(rt "$i" --profile run ps --all --quiet)" && [ -n "$ids" ] ||
    { echo "containment: cannot list the containers of $project" >&2; return 1; }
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

# Each topology's /24, reserved for this script ($$) until it exits.
for i in $TOPOS; do
  NETS[i]="$(lem_pick_subnet runtime-e2e "${NETS[@]}")" ||
    { echo "runtime-e2e: no /24 under 172.30.0.0/16 for topology $i of $RT_SPLIT. Runs killed outright leave their topologies holding theirs: run scripts/e2e-clean.sh --mine (and --stale) to free them, or lower RT_SPLIT" >&2; exit 1; }
done
trap cleanup EXIT
# Stopped (scripts/gate.sh's Ctrl-C, a CI cancel): the teardown still runs.
trap 'exit 143' INT TERM HUP

say "building images (lem-rt-*:$RT_TAG, builder $LEM_BUILDER)"
lem_builder
# The IDs come from the build's own metadata (lem_compose_build); an image
# the topology names that the build did not make is recorded as not built.
# Every topology runs the same images, built once.
RT_IMAGES="$(LEM_BAKE_PROGRESS=quiet lem_compose_build rt 1 --profile run)"
refs="$(rt 1 --profile run config --images)"
for r in $(sort -u <<<"$refs"); do
  awk -v r="$r" '$1 == r {f = 1} END {exit !f}' <<<"$RT_IMAGES" || RT_IMAGES="$RT_IMAGES"$'\n'"$r -"
done
lem_after_build
printf '%s\n' "$RT_IMAGES" | sed 's/^/==> image /'

# The guard, as in scripts/e2e.sh: the tags still name the IDs just built,
# and every topology's containers run them.
check_images() {
  local i
  for i in $TOPOS; do
    if ! lem_check_images "$RT_IMAGES" "$(project_of "$i")"; then
      echo "runtime-e2e: ABORTING before $1: the images changed under this run (another build moved lem-rt-*:$RT_TAG?)" >&2
      exit 1
    fi
  done
}

say "starting $PROJECT (shard: $shard_i/$shard_n; runners: $RT_SPLIT; subnets: ${NETS[*]/%/.0/24})"
# Read by lib/retry-reporter.ts in the runners: exactly `report` (the merge
# queue, main's push runs) names a pass only on retry without failing the run.
[ "${LEM_RETRIED_PASS:-}" != report ] || say "a test that passes only on its retry is reported, not fatal (the merge queue, main)"
check_images up
started_up=1
for i in $TOPOS; do
  rt "$i" up --detach --quiet-pull fakecp fakehost &
  pids+=("$!")
done
# Every `up` returns before the run goes on or fails.
up_failed=0
for p in "${pids[@]}"; do wait "$p" || up_failed=1; done
pids=()
[ "$up_failed" = 0 ] || { echo "runtime-e2e: a topology did not start" >&2; exit 1; }
for i in $TOPOS; do check_containment "$i"; done

say "running the suite"
check_images "the suite"
# Detached, so each runner is checked against the record before its output
# is followed; their exit statuses are the script's. Already up, so
# --no-deps: no runner starts anything. With one runner, a shard that holds
# no test fails (Playwright's "No tests found"). With k, shard i of n
# becomes shards k(i-1)+1 to ki of kn; Playwright splits the specs by file
# (by test with --fully-parallel), so a part may hold no test
# (--pass-with-no-tests), and the run fails below unless the runners ran
# at least one test between them.
for i in $TOPOS; do
  part=()
  if [ "$RT_SPLIT" = 1 ]; then
    [ "$shard_n" -gt 1 ] && part=("--shard=$shard_i/$shard_n")
  else
    part=("--shard=$((RT_SPLIT * (shard_i - 1) + i))/$((RT_SPLIT * shard_n))" --pass-with-no-tests)
  fi
  rt "$i" --profile run run --detach --no-deps --name "$(runner_of "$i")" playwright \
    pnpm exec playwright test "${pw[@]}" "${part[@]}" "$@" >/dev/null
done
check_images "the suite (its runners)"
for i in $TOPOS; do
  if [ "$i" = 1 ]; then
    docker logs --follow "$(runner_of 1)" 2>&1 &
  else
    docker logs --follow "$(runner_of "$i")" 2>&1 | sed -u "s/^/[$i] /" &
  fi
done
wait || true
codes=()
for i in $TOPOS; do codes+=("$(docker wait "$(runner_of "$i")")"); done
[ "$RT_SPLIT" = 1 ] && exit "${codes[0]}"
# --pass-with-no-tests must not let empty parts pass alone: the tests the
# runners ran, from Playwright's own "Running N tests" line.
ran="$(for i in $TOPOS; do docker logs "$(runner_of "$i")" 2>&1; done |
  sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' | awk '{ n += $1 } END { print n + 0 }')"
say "tests run by the $RT_SPLIT runners: $ran"
if [ "$ran" = 0 ]; then
  echo "runtime-e2e: no runner ran a test (shard $shard_i/$shard_n)" >&2
  exit 1
fi
for c in "${codes[@]}"; do [ "$c" = 0 ] || exit "$c"; done
exit 0
