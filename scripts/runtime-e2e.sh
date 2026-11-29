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
#   scripts/runtime-e2e.sh --project=chromium -g O-08
#   RT_MUTATE=sw-toplevel-network scripts/runtime-e2e.sh --project=chromium -g O-08
#
# RT_MUTATE names entries of web/tests-runtime/fakecp/mutations.json: the
# fake CP serves the runtime (or the dashboard) with that control removed, so
# a run shows the spec that guards it failing.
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
OUT="${RT_OUT:-$REPO_ROOT/web/tests-runtime/out}"

say() { printf '==> %s\n' "$*"; }

cleanup() {
  local rc=$?
  set +e
  "${COMPOSE[@]}" --profile run logs --no-color fakecp fakehost >"$OUT/compose.log" 2>&1
  docker cp "$RUNNER:/rt/tests/results" "$OUT/playwright" >/dev/null 2>&1
  docker rm -f "$RUNNER" >/dev/null 2>&1
  "${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  lem_checkout_footprint
  exit "$rc"
}

check_containment() {
  local net="${PROJECT}_rt" id ids
  [ "$(docker network inspect --format '{{.Internal}}' "$net")" = "true" ] || { echo "containment: $net is not internal" >&2; return 1; }
  # A failed or empty listing fails the check: it must not pass unchecked.
  ids="$("${COMPOSE[@]}" ps --all --quiet)" && [ -n "$ids" ] ||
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
"${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
docker rm -f "$RUNNER" >/dev/null 2>&1 || true
trap cleanup EXIT

# The guard, as in scripts/e2e.sh: the tags still name the IDs just built,
# and the containers run them.
check_images() {
  if ! lem_check_images "$RT_IMAGES" "$PROJECT"; then
    echo "runtime-e2e: ABORTING before $1: the images changed under this run (another build moved lem-rt-*:$RT_TAG?)" >&2
    exit 1
  fi
}

say "starting (mutations: ${RT_MUTATE:-none})"
check_images up
"${COMPOSE[@]}" up --detach --quiet-pull fakecp fakehost
check_containment

say "running the suite"
check_images "the suite"
# Detached, so the runner itself is checked against the record before its
# output is followed; its exit status is the script's.
"${COMPOSE[@]}" run --detach --name "$RUNNER" playwright pnpm exec playwright test "$@" >/dev/null
check_images "the suite (its runner)"
docker logs --follow "$RUNNER" 2>&1 || true
code="$(docker wait "$RUNNER")"
exit "$code"
