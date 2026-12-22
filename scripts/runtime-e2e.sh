#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The browser runtime harness (web/tests-runtime/README.md): the real frame
# runtime and dashboard against a fake control plane and host, in Docker.
#
#   scripts/runtime-e2e.sh                          # every spec, every engine
#   scripts/runtime-e2e.sh --project=chromium hostile-app
#   RT_PROJECT=<engine> RT_SHARD=<i>/<n> RT_SPLIT=<k> scripts/runtime-e2e.sh
#
# RT_SPLIT splits the run between k runners on one machine, each on a topology
# of its own: within a runner the specs stay serial, as they read their fakes'
# logs and set hooks that hold for the whole fake. The subnets are given, not
# drawn from Docker's address pools, so k topologies do not exhaust the pools
# other harnesses use. Each topology starts once it has its share of the
# machine's cores (lib/build.sh, lem_cores_take). A run killed outright leaves
# its projects to the next run of any harness, or scripts/e2e-clean.sh --mine.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

export RT_TAG="${RT_TAG:-local-$LEM_CHECKOUT_ID}"
PROJECT="${RT_COMPOSE_PROJECT:-lem-rt-$LEM_CHECKOUT_ID-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')}"
# scripts/e2e-clean.sh knows Lem's projects by this shape.
[[ "$PROJECT" =~ ^lem-rt-[a-z0-9-]+$ ]] || { echo "runtime-e2e: RT_COMPOSE_PROJECT is lem-rt-<lower-case letters, digits, dashes>, not $PROJECT" >&2; exit 2; }
OUT="${RT_OUT:-$REPO_ROOT/web/tests-runtime/out}"
if [ -z "${RT_SPLIT:-}" ]; then
  if [ -n "${CI:-}" ] && [ -z "${RT_SHARD:-}" ]; then RT_SPLIT=2; else RT_SPLIT=1; fi
fi
# A /24 each: 64 leaves the rest of lem_pick_subnet's range for other runs.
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
pw=()
[ -n "${RT_PROJECT:-}" ] && pw+=("--project=$RT_PROJECT")
# Named specs are a selection someone is waiting on.
selection=0
for a in "$@"; do case "$a" in -*) ;; *) selection=1 ;; esac; done
TOPOS=$(seq 1 "$RT_SPLIT")

say() { printf '==> %s\n' "$*"; }

NETS=()
project_of() { echo "$PROJECT-$1"; }
runner_of() { echo "$PROJECT-$1-run"; }
results_of() { if [ "$1" = 1 ]; then echo "$OUT/playwright"; else echo "$OUT/playwright-$1"; fi; }
compose_log_of() { if [ "$1" = 1 ]; then echo "$OUT/compose.log"; else echo "$OUT/compose-$1.log"; fi; }
rt() {
  local i="$1"
  shift
  RT_NET="${NETS[$i]}" docker compose --file web/tests-runtime/compose.yaml --project-name "$(project_of "$i")" "$@"
}

started_up=0
STARTED=""
# The teardown stops the background topologies and waits for them, or one
# finishing its `up` after its teardown would be left running.
pids=()
CODES="$(mktemp -d)"
cleanup() {
  local rc=$? i copied
  set +e
  [ "${#pids[@]}" = 0 ] || { kill "${pids[@]}"; wait "${pids[@]}"; } 2>/dev/null
  rm -rf -- "$CODES"
  if [ "$started_up" = 1 ]; then
    for i in $STARTED; do
      rt "$i" --profile run logs --no-color fakecp fakehost >"$(compose_log_of "$i")" 2>&1
      copied=0
      docker cp "$(runner_of "$i"):/rt/tests/results" "$(results_of "$i")" >/dev/null 2>&1 || copied=$?
      if [ "$rc" = 0 ]; then lem_retried_record_ok "$copied" "$(results_of "$i")" <(docker logs "$(runner_of "$i")" 2>&1) || rc=1; fi
    done
    # One list of retried tests for the run: the CI job summary reads it.
    for i in $STARTED; do
      [ "$i" != 1 ] && [ -s "$OUT/playwright-$i/retried.txt" ] || continue
      mkdir -p "$OUT/playwright"
      cat "$OUT/playwright-$i/retried.txt" >>"$OUT/playwright/retried.txt"
    done
  fi
  for i in $STARTED; do lem_teardown_project "$(project_of "$i")" & done
  wait
  lem_checkout_footprint
  exit "$rc"
}

check_containment() {
  local i="$1" project net id ids
  project="$(project_of "$i")"
  net="${project}_rt"
  [ "$(docker network inspect --format '{{.Internal}}' "$net")" = "true" ] || { echo "containment: $net is not internal" >&2; return 1; }
  ids="$(rt "$i" --profile run ps --all --quiet)" && [ -n "$ids" ] ||
    { echo "containment: cannot list the containers of $project" >&2; return 1; }
  for id in $ids; do
    docker inspect --format '{{.Name}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .HostConfig.Ulimits}}{{.Name}}={{.Hard}},{{end}} {{range .Mounts}}{{.Type}} {{end}}' "$id" | {
      read -r name privileged mode ports limits mounts || true
      case "$mode" in "$net" | none | container:*) ;; *) echo "containment: $name uses $mode" >&2; exit 1 ;; esac
      [ "$privileged" = "false" ] && [ "$ports" = "0" ] || { echo "containment: $name is privileged or publishes ports" >&2; exit 1; }
      [ "$limits" = "core=0," ] || { echo "containment: $name may write core dumps (ulimits: $limits)" >&2; exit 1; }
      for m in $mounts; do [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }; done
    }
  done
}

OUT="$(lem_fresh_out "$OUT" "$REPO_ROOT/web/tests-runtime/out")" || exit 1

# Picked as a topology starts: runs waiting for cores hold no subnet.
pick_net() {
  NETS[$1]="$(lem_pick_subnet runtime-e2e "${NETS[@]}")" ||
    { echo "runtime-e2e: no /24 under 172.30.0.0/16 for topology $1 of $RT_SPLIT. Runs killed outright leave their topologies holding theirs: run scripts/e2e-clean.sh --mine (and --stale) to free them, or lower RT_SPLIT" >&2; exit 1; }
}
pick_net 1
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

# Prints the record; what it says goes to stderr.
build_record() {
  local rec refs r
  say "building images (lem-rt-*:$RT_TAG, builder $LEM_BUILDER)" >&2
  lem_builder >&2 || return 1
  rec="$(LEM_BAKE_PROGRESS=quiet lem_compose_build rt 1 --profile run)" || return 1
  refs="$(rt 1 --profile run config --images)" || return 1
  for r in $(sort -u <<<"$refs"); do
    awk -v r="$r" '$1 == r {f = 1} END {exit !f}' <<<"$rec" || rec="$rec"$'\n'"$r -"
  done
  lem_after_build
  printf '%s\n' "$rec"
}
# With RT_IMAGES_FILE, runs given the same file share one build.
if [ -n "${RT_IMAGES_FILE:-}" ]; then
  RT_IMAGES="$(lem_build_once "$RT_IMAGES_FILE" build_record)"
else
  RT_IMAGES="$(build_record)"
fi
printf '%s\n' "$RT_IMAGES" | sed 's/^/==> image /'

# Another build of this checkout moves the tags; abort rather than run code
# this run did not build.
check_images() { # TOPOLOGY BEFORE-WHAT
  if ! lem_check_images "$RT_IMAGES" "$(project_of "$1")"; then
    echo "runtime-e2e: ABORTING before $2: the images changed under this run (another build moved lem-rt-*:$RT_TAG?)" >&2
    return 1
  fi
}

# One topology and its part of the suite, in the background; its cores are
# free again as its runner ends. Fails if the runner never ran.
topology() { # TOPOLOGY SHARE PLAYWRIGHT-ARGS...
  local i="$1" share="$2" part=()
  shift 2
  # A command in the foreground, such as `up`, is finished first.
  trap 'exit 143' TERM
  check_images "$i" up || return 1
  rt "$i" up --detach --quiet-pull dns fakecp fakehost || { echo "runtime-e2e: topology $i did not start" >&2; return 1; }
  check_containment "$i" || return 1
  check_images "$i" "the suite" || return 1
  # Split k ways, a part may hold no test (--pass-with-no-tests); the run
  # fails below unless the runners ran one.
  if [ "$RT_SPLIT" = 1 ]; then
    [ "$shard_n" -gt 1 ] && part=("--shard=$shard_i/$shard_n")
  else
    part=("--shard=$((RT_SPLIT * (shard_i - 1) + i))/$((RT_SPLIT * shard_n))" --pass-with-no-tests)
  fi
  # Detached, so the runner is checked against the image record before its
  # output is followed.
  rt "$i" --profile run run --detach --no-deps --name "$(runner_of "$i")" playwright \
    pnpm exec playwright test "${pw[@]}" "${part[@]}" "$@" >/dev/null || return 1
  check_images "$i" "the suite (its runner)" || return 1
  # Its limits are the compose file's, checked like the rest on what runs.
  check_containment "$i" || return 1
  if [ "$i" = 1 ]; then
    docker logs --follow "$(runner_of 1)" 2>&1 &
  else
    docker logs --follow "$(runner_of "$i")" 2>&1 | sed -u "s/^/[$i] /" &
  fi
  docker wait "$(runner_of "$i")" >"$CODES/$i" &
  wait "$!" || return 1
  lem_cores_give "$share"
  wait
}

say "starting $PROJECT (shard: $shard_i/$shard_n; runners: $RT_SPLIT)"
[ "${LEM_RETRIED_PASS:-}" != report ] || say "a test that passes only on its retry is reported, not fatal (the merge queue, main)"
started_up=1
for i in $TOPOS; do
  # A topology that failed fails the run: no more are started.
  [ ! -e "$CODES/failed" ] || break
  class=()
  if [ "$selection" = 1 ]; then class=(--small); [ "$i" != 1 ] || class=(--now); fi
  lem_cores_take "${class[@]}" "$LEM_PART_CORES" runtime
  [ "$i" = 1 ] || pick_net "$i"
  STARTED="$STARTED $i"
  { topology "$i" "$LEM_CORES_SHARE" "$@" || { : >"$CODES/failed"; exit 1; }; } &
  pids+=("$!")
done
up_failed=0
for p in "${pids[@]}"; do wait "$p" || up_failed=1; done
pids=()
[ "$up_failed" = 0 ] || { echo "runtime-e2e: a topology did not start, or its runner was lost" >&2; exit 1; }
codes=()
for i in $TOPOS; do codes+=("$(cat "$CODES/$i")"); done
[ "$RT_SPLIT" = 1 ] && exit "${codes[0]}"
ran="$(for i in $TOPOS; do docker logs "$(runner_of "$i")" 2>&1; done |
  sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' | awk '{ n += $1 } END { print n + 0 }')"
say "tests run by the $RT_SPLIT runners: $ran"
if [ "$ran" = 0 ]; then
  echo "runtime-e2e: no runner ran a test (shard $shard_i/$shard_n)" >&2
  exit 1
fi
for c in "${codes[@]}"; do [ "$c" = 0 ] || exit "$c"; done
exit 0
