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
# Runtime specs in sealed boxes, for the inner loop: no lock, no queue.
#
#   scripts/rt-box.sh own-tab-shell                    # the named specs, on Chromium
#   scripts/rt-box.sh --shards 8 own-tab-shell keybar
#   scripts/rt-box.sh --project webkit -g TS-10 own-tab-shell
#   scripts/rt-box.sh                                  # every spec a box can run
#   scripts/rt-box.sh own-tab-shell -- --repeat-each 3 # after --, to Playwright
#
# A box is one container holding what web/tests-runtime/compose.yaml spreads
# over four: a resolver, the fake CP, the fake host and the Playwright runner
# (the runtime harness Dockerfile's target box, config/box-entry.sh), on an
# --internal network (no route out while the tests run; images are built
# with network access, as everywhere). N boxes run at once
# (--shards, default RT_BOX_SHARDS or 8, at most one per test), each with
# fakes of its own, and the tests are split between them (Playwright's
# --shard with --fully-parallel: by test, not by file, so one spec spreads
# over every box; within a box the tests stay serial, as the specs need).
# The boxes of one run share that run's network (lem-rt-box-<checkout id>-
# <pid>): each box's browser talks only to its own fakes (127.0.0.1, and its
# own address for TURN), and Docker's address pools hold about 30 networks
# for the whole host: a network a box used them up at 2 x 16 boxes beside
# other checkouts' harnesses. The boxes are <network>-<i>, so no two
# checkouts and no two runs share anything, all labelled org.lem.harness
# (scripts/e2e-clean.sh --mine removes them); this script removes them
# itself on exit, Ctrl-C included. The image is this
# checkout's (lem-rt-box:local-<checkout id>, shared with scripts/preview.sh),
# run by the ID just built.
#
# Fails if any box fails, if any box runs no test, or if the boxes ran
# fewer tests than Playwright lists for the run. With CI set, a failed test
# is retried once and a [secure] assertion that passed only on retry fails
# its box (lib/retry-reporter.ts), as in scripts/runtime-e2e.sh.
#
# What a box cannot run is refused, pointing at the lem-rt topology
# (scripts/runtime-e2e.sh): Firefox, which makes no WebRTC connection when
# its browser, the fake host and TURN share one address (measured: every
# test that connects times out, baseline's included), and any spec named in
# BOX_REFUSED below. Neither is the merge gate; CI runs runtime-e2e.sh.
#
# RT_MUTATE (fakecp/mutations.json) and RT_TERM_RENDERER reach the boxes as
# they reach runtime-e2e.sh's fakes. Named specs run on WebKit
# too (RT_ALL_ENGINES=1); with none named, the project's default set.
# Output: web/tests-runtime/box-out/<pid>/ (box-<i>/ each box's results and
# fakes' logs, box-<i>.log its output), or $RT_BOX_OUT; a later run removes
# the directories of runs that have ended.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# Specs a box cannot run on Chromium and WebKit, as "<file>=<why>". None
# today: every Chromium spec, and the own-tab-shell specs on WebKit, passed
# in boxes, and the network-path mutations (relay-only, sw-external-location)
# are killed in one as on lem-rt. In a box the browser, the fakes and TURN
# share one address, so a spec that asserts on the path's addresses goes here.
BOX_REFUSED=()
# The default number of boxes: the knee measured on a 128-core host (this
# script's PR). No test ran slower at 2 x 16 boxes than alone; past 8, a
# spec or two gain little, and the full set's boxes go uneven.
DEFAULT_SHARDS=8

usage() {
  echo "usage: scripts/rt-box.sh [--shards N] [--project chromium|webkit] [-g pattern] [spec ...] [-- playwright args]" >&2
  exit 2
}

shards="${RT_BOX_SHARDS:-$DEFAULT_SHARDS}" project=chromium grep_args=() specs=() extra=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --shards) [ "$#" -ge 2 ] || usage; shards="$2"; shift 2 ;;
    --shards=*) shards="${1#*=}"; shift ;;
    --project) [ "$#" -ge 2 ] || usage; project="$2"; shift 2 ;;
    --project=*) project="${1#*=}"; shift ;;
    -g | --grep) [ "$#" -ge 2 ] || usage; grep_args+=(--grep "$2"); shift 2 ;;
    -h | --help) usage ;;
    --) shift; extra=("$@"); break ;;
    -*) echo "rt-box: unknown option $1 (Playwright's own go after --)" >&2; usage ;;
    *) specs+=("$1"); shift ;;
  esac
done
[[ "$shards" =~ ^[1-9][0-9]*$ ]] || { echo "rt-box: --shards is a positive number, not $shards" >&2; exit 2; }
case "$project" in
  chromium | webkit) ;;
  firefox)
    echo "rt-box: Firefox makes no WebRTC connection in a box (its browser, fake host and TURN server share one address), so its specs cannot run here. Run them on the lem-rt topology: scripts/runtime-e2e.sh --project=firefox ..." >&2
    exit 2
    ;;
  *) echo "rt-box: --project is chromium or webkit, not $project" >&2; exit 2 ;;
esac

# The spec files a filter names, as Playwright reads it: a regular expression
# over the file's path (in the box, /rt/tests/specs/<name>), a :line or
# :line:column at its end taken off.
SPEC_DIR=web/tests-runtime/tests/specs
spec_files() {
  local f="${1%%:[0-9]*}"
  (cd "$SPEC_DIR" && ls -- *.spec.ts) | sed 's#^#/rt/tests/specs/#' | grep -E -- "$f" | sed 's#^/rt/tests/specs/##' || true
}
refused_why() {
  local r
  for r in "${BOX_REFUSED[@]}"; do [ "${r%%=*}" = "$1" ] && { echo "${r#*=}"; return 0; }; done
  return 1
}
if [ "${#specs[@]}" -gt 0 ]; then
  no=0
  for s in "${specs[@]}"; do
    files="$(spec_files "$s")"
    [ -n "$files" ] || { echo "rt-box: no spec file under $SPEC_DIR matches $s" >&2; exit 2; }
    for f in $files; do
      if why="$(refused_why "$f")"; then
        echo "rt-box: $f (matched by $s) cannot run in a box: $why. Run it on the lem-rt topology: scripts/runtime-e2e.sh --project=$project $f" >&2
        no=1
      fi
    done
  done
  [ "$no" = 0 ] || exit 2
  filters=("${specs[@]}")
  all_engines=1
else
  filters=()
  for f in $(cd "$SPEC_DIR" && ls -- *.spec.ts); do
    refused_why "$f" >/dev/null || filters+=("specs/${f//./\\.}\$")
  done
  all_engines="${RT_ALL_ENGINES:-}"
fi

say() { printf '==> %s\n' "$*"; }

# The output: this run's own directory, beside the others still running.
BOX_ROOT="$REPO_ROOT/web/tests-runtime/box-out"
if [ -n "${RT_BOX_OUT:-}" ]; then
  OUT="$(lem_fresh_out "$RT_BOX_OUT")" || exit 1
else
  BOX_ROOT="$(lem_out_dir "$BOX_ROOT")" || exit 1
  for d in "$BOX_ROOT"/*/; do
    [ -d "$d" ] && [ -f "$d/$LEM_OUT_MARKER" ] || continue
    p="$(cat "$d/.pid" 2>/dev/null || true)"
    if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then rm -rf --one-file-system -- "$d"; fi
  done
  OUT="$(lem_fresh_out "$BOX_ROOT/$$")" || exit 1
fi
echo "$$" >"$OUT/.pid"

IMAGE="lem-rt-box:local-$LEM_CHECKOUT_ID"
NAME="lem-rt-box-$LEM_CHECKOUT_ID-$$"
LABELS=(--label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT")
IIDFILE="$(mktemp)"
started=$SECONDS
lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BAKE_PROGRESS:-quiet}" "${LABELS[@]}" \
  --iidfile "$IIDFILE" --target box --file web/tests-runtime/images/Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
say "image $IMAGE $IMAGE_ID ($((SECONDS - started)) s)"

envs=(-e "CI=${CI:-}" -e "RT_MUTATE=${RT_MUTATE:-}" -e "RT_DEBUG=${RT_DEBUG:-}" -e "RT_ALL_ENGINES=$all_engines"
  -e "RT_TERM_RENDERER=${RT_TERM_RENDERER:-}")
pw=(--project="$project" "${grep_args[@]}" "${extra[@]}" "${filters[@]}")

# How many tests the run holds, as Playwright lists them (no network, no
# fakes): the boxes must run them all between them.
listing="$(docker run --rm --network none "${LABELS[@]}" "${envs[@]}" "$IMAGE_ID" \
  sh -c 'cd /rt/tests && exec pnpm exec playwright test --list "$@"' sh "${pw[@]}" 2>&1)" ||
  { printf '%s\n' "$listing" | tail -20 >&2; echo "rt-box: Playwright could not list the tests" >&2; exit 1; }
total="$(sed -nE 's/^Total: ([0-9]+) tests? in .*/\1/p' <<<"$listing")"
if [ -z "$total" ] || [ "$total" = 0 ]; then
  echo "rt-box: no test matches (project $project${grep_args[*]:+, ${grep_args[*]}}${specs[*]:+, ${specs[*]}})" >&2
  exit 1
fi
if [ "$shards" -gt "$total" ]; then
  say "$total test(s): $total box(es), not $shards"
  shards="$total"
fi

boxes=()
cleanup() {
  local rc=$? i
  set +e
  for i in "${!boxes[@]}"; do
    docker cp "${boxes[$i]}:/rt/tests/results/." "$OUT/box-$((i + 1))" >/dev/null 2>&1
  done
  for i in "${!boxes[@]}"; do docker rm -f "${boxes[$i]}" >/dev/null 2>&1; done
  # A run stopped before it made all its boxes: what it made, by its name.
  docker ps -aq --filter "name=^$NAME-" | xargs -r docker rm -f >/dev/null 2>&1
  docker network rm "$NAME" >/dev/null 2>&1
  jobs -p | xargs -r kill 2>/dev/null
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

say "$total test(s) in $shards box(es), $project (output: $OUT)"
docker network create --internal "${LABELS[@]}" "$NAME" >/dev/null
[ "$(docker network inspect --format '{{.Internal}}' "$NAME")" = true ] || { echo "rt-box: $NAME is not internal" >&2; exit 1; }
for i in $(seq 1 "$shards"); do
  b="$NAME-$i"
  boxes+=("$b")
  shard=()
  [ "$shards" -gt 1 ] && shard=(--fully-parallel "--shard=$i/$shards")
  docker run --detach --name "$b" "${LABELS[@]}" --network "$NAME" --init --shm-size 1g \
    --security-opt no-new-privileges "${envs[@]}" "$IMAGE_ID" \
    sh /usr/local/bin/box-entry.sh "${pw[@]}" "${shard[@]}" >/dev/null
done

# Each box's output to its log; its finished tests, and its summary, here.
logs=()
for i in "${!boxes[@]}"; do
  n=$((i + 1))
  docker logs --follow "${boxes[$i]}" >"$OUT/box-$n.log" 2>&1 &
  logs+=("$!")
done
for i in "${!boxes[@]}"; do
  n=$((i + 1))
  tail -n +1 -F "$OUT/box-$n.log" 2>/dev/null |
    grep --line-buffered -E '^ +(✓|✘|-) +[0-9]+ ' | sed -u "s/^/[$n]/" &
done

failed=0 ran=0
for i in "${!boxes[@]}"; do
  n=$((i + 1))
  code="$(docker wait "${boxes[$i]}")"
  # docker logs --follow ends with the container.
  wait "${logs[$i]}" || true
  k="$(sed -nE 's/^Running ([0-9]+) tests? using.*/\1/p' "$OUT/box-$n.log" | head -1)"
  ran=$((ran + ${k:-0}))
  if [ "$code" != 0 ] || [ "${k:-0}" = 0 ]; then
    failed=1
    echo "---- box $n: exit $code, ${k:-0} test(s) (log: $OUT/box-$n.log)" >&2
    # Playwright's account of the failures, from the first, to the end.
    awk '/^  1\) /{f=1} f' "$OUT/box-$n.log" | tail -80 >&2
    [ "${k:-0}" != 0 ] || tail -20 "$OUT/box-$n.log" >&2
  fi
done
grep -h -E '^(RETRIED|SECURE FLAKE):' "$OUT"/box-*.log 2>/dev/null || true
if [ "$ran" != "$total" ]; then
  echo "rt-box: the boxes ran $ran test(s) of the $total listed" >&2
  failed=1
fi
say "rt-box: $([ "$failed" = 0 ] && echo passed || echo FAILED): $ran test(s), $shards box(es), $((SECONDS - started)) s"
exit "$failed"
