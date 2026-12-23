#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The browser runtime harness (web/tests-runtime/README.md): the real frame
# runtime and dashboard against a fake control plane and host, in Docker.
#
#   scripts/runtime-e2e.sh                   # every spec on Chromium, the subsets in
#                                            # tests/playwright.config.ts on Firefox and WebKit
#   RT_ALL_ENGINES=1 scripts/runtime-e2e.sh specs/keybar.spec.ts
#                                            # those specs on every engine; every spec is the
#                                            # merge queue's to run, or here with RT_ALL_HERE=1
#   scripts/runtime-e2e.sh --project=chromium hostile-app
#   RT_PROJECT=<engine> RT_SHARD=<i>/<n> RT_SPLIT=<k> scripts/runtime-e2e.sh
#   RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens
#                                            # pictures of every page and dialog: out/playwright/screens/
#   RT_TERM_RENDERER=dom|webgl scripts/runtime-e2e.sh --project=chromium
#                                            # xterm's DOM renderer throughout, or WebGL with the
#                                            # software GL passed off as a GPU
#   RT_CPUS=1 scripts/runtime-e2e.sh -g flick --repeat-each=10
#                                            # the browsers on one CPU: a loaded CI runner
#
# RT_SPLIT splits the run between k runners on one machine, each on a topology
# of its own: within a runner the specs stay serial, as they read their fakes'
# logs and set hooks that hold for the whole fake. The subnets are given, not
# drawn from Docker's address pools, so k topologies do not exhaust the pools
# other harnesses use. Each topology starts as the machine has room for it
# (lib/build.sh, lem_host_enter) and is taken down as its runner ends, so that
# a run holds no more of the machine than it is using. A run killed outright
# leaves its projects to the next run of any harness.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

lem_all_engines_ok runtime-e2e "$@" || exit 2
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
lem_cores_browser topology "${pw[@]}" "$@"
PART="$REPLY"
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
  # A topology's own subnet is known to its own process alone; what the others
  # ask of it does not depend on it.
  # With a limit it is the program, for what needs no place on the network.
  RT_NET="${NETS[$i]:-${NETS[1]}}" ${RT_LIMIT:+timeout -s KILL "$RT_LIMIT"} docker compose --file web/tests-runtime/compose.yaml --project-name "$(project_of "$i")" "$@"
}

STATE="$(mktemp -d)"
# What a topology leaves is copied out, and the topology taken down.
collect() { # TOPOLOGY RUNNER-EXIT-CODE
  local i="$1" copied=0
  RT_LIMIT=60 rt "$i" --profile run logs --no-color fakecp fakehost >"$(compose_log_of "$i")" 2>&1
  lem_ended 60 logs "$(runner_of "$i")" >"$STATE/$i.log" 2>&1
  lem_ended 120 cp "$(runner_of "$i"):/rt/tests/results" "$(results_of "$i")" >/dev/null 2>&1 || copied=$?
  if [ "$2" = 0 ]; then lem_retried_record_ok "$copied" "$(results_of "$i")" "$STATE/$i.log" || : >"$STATE/failed"; fi
  lem_teardown_project "$(project_of "$i")" || true
  [ -z "${NETS[$i]:-}" ] || rm -f -- "$LEM_SUBNET_DIR/${NETS[$i]}"
  : >"$STATE/$i.down"
}
# The topologies are stopped and waited for first, or one finishing its `up`
# after its teardown would be left running.
pids=()
cleanup() {
  local rc=$? i
  set +e
  trap '' INT TERM HUP
  # Side by side, so each in a place of its own, waited for at the same time.
  LEM_HOST_WAIT="$LEM_HOST_LAST" LEM_CLEANING=1
  [ "${#pids[@]}" = 0 ] || { kill "${pids[@]}"; wait "${pids[@]}"; } 2>/dev/null
  if [ "${#pids[@]}" != 0 ]; then
    for i in $TOPOS; do [ -e "$STATE/$i.down" ] || collect "$i" none & done
    wait
    # One list of retried tests for the run: the CI job summary reads it.
    for i in $TOPOS; do
      [ "$i" != 1 ] && [ -s "$OUT/playwright-$i/retried.txt" ] || continue
      mkdir -p "$OUT/playwright"
      cat "$OUT/playwright-$i/retried.txt" >>"$OUT/playwright/retried.txt"
    done
  fi
  [ "$rc" != 0 ] || [ ! -e "$STATE/failed" ] || rc=1
  rm -rf -- "$STATE"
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
    docker inspect --format '{{.Name}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}} {{end}}' "$id" | {
      read -r name privileged mode ports mounts || true
      case "$mode" in "$net" | none | container:*) ;; *) echo "containment: $name uses $mode" >&2; exit 1 ;; esac
      [ "$privileged" = "false" ] && [ "$ports" = "0" ] || { echo "containment: $name is privileged or publishes ports" >&2; exit 1; }
      for m in $mounts; do [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }; done
    } || return 1
  done
}

OUT="$(lem_fresh_out "$OUT" "$REPO_ROOT/web/tests-runtime/out")" || exit 1

pick_net() { # TOPOLOGY
  NETS[$1]="$(lem_pick_subnet runtime-e2e "${NETS[@]}")" ||
    { echo "runtime-e2e: no /24 under 172.30.0.0/16 for topology $1 of $RT_SPLIT. Runs killed outright leave their topologies holding theirs: run scripts/e2e-clean.sh --mine (and --stale) to free them, or lower RT_SPLIT" >&2; return 1; }
}
pick_net 1 || exit 1
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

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

# One topology and its part of the suite, from its start to its teardown.
# Fails if its runner was not seen through to its end.
topology() { # TOPOLOGY PLAYWRIGHT-ARGS...
  local i="$1" run=(pnpm exec playwright test)
  shift
  # A command in the foreground, such as `up`, is finished first.
  trap 'exit 143' TERM
  # No more of them at once than may start at once on this machine: the rest
  # would sit on cores in line for the network.
  if [ "${GITHUB_ACTIONS:-}" != true ]; then
    exec 9>"$STATE/start.$((i % LEM_HOST_STARTS))"
    flock 9
  fi
  lem_cores_take "$PART" || return 1
  # One that did not start fails the run: no more are started.
  [ ! -e "$STATE/failed" ] || return 1
  lem_host_enter || return 1
  [ ! -e "$STATE/failed" ] || return 1
  [ "$i" = 1 ] || pick_net "$i" || return 1
  check_images "$i" up || return 1
  rt "$i" up --detach --quiet-pull dns fakecp fakehost || { echo "runtime-e2e: topology $i did not start" >&2; return 1; }
  lem_host_leave
  exec 9>&-
  check_containment "$i" || return 1
  check_images "$i" "the suite" || return 1
  # Dealt by seconds (lib/deal.mjs), but where one runner takes everything.
  # Split k ways, a part may hold no test; the run fails below unless the
  # runners ran one.
  if [ "$((RT_SPLIT * shard_n))" -gt 1 ]; then
    run=(node lib/deal.mjs "$((RT_SPLIT * (shard_i - 1) + i))/$((RT_SPLIT * shard_n))")
  fi
  # Detached, so the runner is checked against the image record before its
  # output is followed.
  rt "$i" --profile run run --detach --no-deps --name "$(runner_of "$i")" playwright \
    "${run[@]}" "${pw[@]}" "$@" >/dev/null || return 1
  check_images "$i" "the suite (its runner)" || return 1
  if [ "$i" = 1 ]; then
    docker logs --follow "$(runner_of 1)" 2>&1 &
  else
    docker logs --follow "$(runner_of "$i")" 2>&1 | sed -u "s/^/[$i] /" &
  fi
  docker wait "$(runner_of "$i")" >"$STATE/$i.code" &
  wait "$!" || return 1
  lem_cores_give
  wait
  collect "$i" "$(cat "$STATE/$i.code")"
}

say "starting $PROJECT (shard: $shard_i/$shard_n; runners: $RT_SPLIT)"
[ "${LEM_RETRIED_PASS:-}" != report ] || say "a test that passes only on its retry is reported, not fatal (the merge queue, main)"
for i in $TOPOS; do
  { topology "$i" "$@" || { : >"$STATE/failed"; exit 1; }; } &
  pids+=("$!")
done
lost=0
for p in "${pids[@]}"; do wait "$p" || lost=1; done
[ "$lost" = 0 ] || { echo "runtime-e2e: a topology did not start, or its runner was lost" >&2; exit 1; }
codes=()
for i in $TOPOS; do codes+=("$(cat "$STATE/$i.code")"); done
[ "$((RT_SPLIT * shard_n))" = 1 ] && exit "${codes[0]}"
ran="$(for i in $TOPOS; do cat "$STATE/$i.log"; done |
  sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' | awk '{ n += $1 } END { print n + 0 }')"
say "tests run by the $RT_SPLIT runners: $ran"
if [ "$ran" = 0 ]; then
  echo "runtime-e2e: no runner ran a test (shard $shard_i/$shard_n)" >&2
  exit 1
fi
for c in "${codes[@]}"; do [ "$c" = 0 ] || exit "$c"; done
exit 0
