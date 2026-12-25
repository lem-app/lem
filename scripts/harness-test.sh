#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The harness scripts' own tests (scripts/test/harness-test.sh), in a
# container with no network, no Docker socket and no bind mount.
#
#   scripts/harness-test.sh [PATTERN...]   # only the sections whose file name holds one
#
# A section that uses another's helpers says so in its head (`# needs:`), and a
# partial run loads them by itself.
#
# In a run of all of them a section that fails runs once more, alone. A pass
# then is a record in LEM_RETRIED_OUT where LEM_RETRIED_PASS is report, and
# fails the run anywhere else.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# A pattern no section has would end green over nothing.
for p in "$@"; do
  compgen -G "scripts/test/harness/[0-9][0-9]-*.sh" | sed 's#.*/##' | grep -F -e "$p" >/dev/null || { echo "harness-test: no section's file name holds '$p'" >&2; exit 2; }
done
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

lem_retried_ready || exit

IMAGE="lem-harness-test:local-$LEM_CHECKOUT_ID"
IIDFILE="$(mktemp)"
lem_builder
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress quiet \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --iidfile "$IIDFILE" --file docker/harness-test.Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build

NAME="lem-harness-test-$LEM_CHECKOUT_ID-$$"
run() { # container name, then harness-test.sh's arguments
  docker run --rm --name "$1" --network none --tmpfs /tmp:exec --cpus "$LEM_CORES_CAP" --security-opt no-new-privileges \
    --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID" bash scripts/test/harness-test.sh "${@:2}"
}
if [ $# -gt 0 ]; then
  lem_cores_take harness-test
  run "$NAME" "$@"
  exit
fi

# All of them: in parts side by side, each a container of its own, since a
# section plants files where another reads.
PARTS="${LEM_HARNESS_PARTS:-4}"
LOGS="$(mktemp -d)"
shown=0 again=()
finish() {
  local i left=("${again[@]}")
  for ((i = shown + 1; i <= PARTS; i++)); do left+=("$NAME-$i"); done
  # Its end is bounded, since no signal ends it: one that does not answer is
  # killed, as it inherits their being ignored. `timeout` starts the program and
  # not lib/build.sh's function: these have no network to wait for a place on.
  [ "${#left[@]}" = 0 ] || timeout -s KILL 30 docker rm -f "${left[@]}" >/dev/null 2>&1 || true
  for ((i = shown + 1; i <= PARTS; i++)); do
    [ ! -s "$LOGS/$i" ] || { echo "== part $i of $PARTS, not finished"; cat "$LOGS/$i"; }
  done
  rm -rf "$LOGS"
}
trap finish EXIT
# The first signal has the others ignored before anything else, since they come
# in twos: one more, while this leaves, would end it with containers running.
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP
# failed_in LOG: "SECTION CHECK" for each check that failed in a part, or
# nothing where one of them was in no section, or the part did not come to its end.
failed_in() {
  local n
  n="$(sed -n '$s/^harness-test: \([1-9][0-9]*\) failed$/\1/p' "$1")"
  [ -n "$n" ] && [ "$(grep -cE '^harness-test: failed [0-9][0-9]-[a-z0-9-]+ ' "$1")" = "$n" ] &&
    sed -n 's/^harness-test: failed //p' "$1"
}
# asked SECTION...: the second run asked of each just what the first did: as
# many checks, of the same names. One that is asked only where every section
# runs is not in it, and may have been the one that failed.
asked() {
  local s line rc=0
  for s; do
    line="$(grep "^harness-test: asked $s " "$LOGS/first")" && grep -xF -- "$line" "$LOGS/again" >/dev/null ||
      { echo "harness-test: $s was not asked the same checks again, so it still failed" >&2; rc=1; }
  done
  return "$rc"
}
pids=() rc=0 once_more=1 began=$SECONDS
for ((i = 1; i <= PARTS; i++)); do
  # Here and not in the part's own process, which would outlive a run stopped
  # while it waits and then start.
  lem_cores_take harness-test
  {
    part=0
    run "$NAME-$i" --part "$i/$PARTS" >"$LOGS/$i" 2>&1 || part=$?
    # The next part may be waiting for these.
    lem_cores_give
    exit "$part"
  } &
  pids+=("$!")
done
for ((i = 1; i <= PARTS; i++)); do
  wait "${pids[$((i - 1))]}" || { rc=1; failed_in "$LOGS/$i" >>"$LOGS/failed" || once_more=0; }
  echo "== part $i of $PARTS"
  cat "$LOGS/$i"
  shown=$i
done
took=$((SECONDS - began))
if [ "$rc" = 1 ] && [ "$once_more" = 1 ]; then
  mapfile -t sections < <(cut -d' ' -f1 "$LOGS/failed" | sort -u)
  echo "== once more: ${sections[*]}"
  cat "$LOGS"/[0-9]* >"$LOGS/first"
  again=("$NAME-again")
  lem_cores_take harness-test
  if run "$NAME-again" "${sections[@]}" 2>&1 | tee "$LOGS/again" && grep -qx 'harness-test: 0 failed' "$LOGS/again" && asked "${sections[@]}"; then
    while read -r section name; do
      printf '%s › %s\tFAIL %s\n' "$section" "$name" "$name"
    done <"$LOGS/failed" | lem_retried "script checks" "$LOGS/first" && rc=0
  fi
  again=()
  lem_cores_give
fi

echo "== the sections, by their seconds"
sed -n 's/^harness-test: seconds //p' "$LOGS"/[0-9]* | grep -v '(its helpers)$' | sort -rn >"$LOGS/seconds" || true
head -n 12 "$LOGS/seconds"
# What ran, not what was dealt: each section in one part, once.
if ! diff <(cut -d' ' -f2 "$LOGS/seconds" | sort) <(basename -a -s .sh scripts/test/harness/[0-9][0-9]-*.sh | sort); then
  echo "harness-test: a section above ran in no part, or in two" >&2
  rc=1
fi
# A name nothing set empties a check inside $( ), which may pass for it.
if grep -E '/harness/[^ ]*\.sh: line [0-9]+: .*: unbound variable' "$LOGS"/[0-9]*; then
  echo "harness-test: a section reads a name none that it needs has set" >&2
  rc=1
fi
echo "harness-test: $took s in $PARTS parts"
# The job that runs this has a time limit; this is its warning. A slow runner
# must not put a queue out, so only a pull request's run is given a budget.
if [ -n "${LEM_HARNESS_BUDGET:-}" ] && [ "$took" -gt "$LEM_HARNESS_BUDGET" ]; then
  echo "harness-test: over its budget of $LEM_HARNESS_BUDGET s. A runner can be slow: run the job again once. Red again, make the slowest section above cheaper; no part ends before it, however they are dealt" >&2
  rc=1
fi
exit "$rc"
