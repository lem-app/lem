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
# Burn-in: the runtime specs a change adds or edits, alone, each test run many
# times with no retry, on the harness the gate runs them on
# (scripts/runtime-e2e.sh, every engine). The merge queue fails a run on any
# test that passed only on its retry, so one flaky test throws out the whole
# group it is in; a new or edited test that fails one run in ten is caught
# here, on its own pull request, instead. gate.yml's burn-in job
# (burn-in.yml) and scripts/gate.sh both call this script.
#
#   scripts/burn-in.sh --plan [<base> <head> | --files <file>]
#       What to run, as GitHub's output lines: specs= (space-separated,
#       specs/<name>.spec.ts), repeat=, jobs= (the runners an engine gets)
#       and shards= (their numbers, a JSON list). The changed paths as
#       scripts/ci-paths.sh reads them (default: this checkout against
#       origin/main); a spec counts only if it is in the tree. No spec: exit 3.
#   scripts/burn-in.sh [--project <engine>] [--shard <i>/<n>] [--repeat <n>] <spec>...
#       Run them: every test <n> times (default 10), with no retry, on that
#       engine (default: chromium, webkit and firefox in turn), split between
#       two Playwright runners (RT_SPLIT=2) and, with --shard, Playwright's
#       shard i of n by test (--fully-parallel), so the runs of one spec
#       spread over CI's machines. Every spec on every engine
#       (RT_ALL_ENGINES=1): the merge queue runs them all there too.
#
# The size (--plan): the repeats and runners an engine needs for about six
# minutes of tests a runner, from the tests the specs hold at 8 s each (the
# runtime suite's mean on WebKit, its slowest engine, is about 6 s, plus
# the page set-up between tests). Ten repeats, on up to six machines an
# engine, two runners each; a change to so many specs that ten would not
# fit repeats each fewer times, never fewer than three.
# Output: web/tests-runtime/burn-in-out/<engine>/ (or $BURN_IN_OUT/<engine>),
# runtime-e2e.sh's output for each engine.
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# The same specs as scripts/ci-paths.sh's burn_in.
SPEC_RE='^web/tests-runtime/tests/specs/.+\.spec\.ts$'
SPECS_DIR=web/tests-runtime/tests/specs
ENGINES="chromium webkit firefox"
SECS_PER_TEST=8
# Seconds of tests a job holds (two runners of about six minutes), the
# machines an engine may have, and the repeats.
JOB_SECS=720
MAX_JOBS=6
REPEAT=10
MIN_REPEAT=3

if [ "${1:-}" = --plan ]; then
  shift
  if [ "${1:-}" = --files ]; then
    files="$(cat "$2")"
  elif [ $# -ge 2 ]; then
    files="$(git diff --name-only --no-renames "$1" "$2")"
  else
    base="$(git merge-base origin/main HEAD)"
    files="$(
      git diff --name-only --no-renames "$base"
      git ls-files --others --exclude-standard
    )"
  fi
  specs=() tests=0
  while IFS= read -r f; do
    [[ $f =~ $SPEC_RE ]] && [ -f "$f" ] || continue
    specs+=("specs/${f#"$SPECS_DIR"/}")
    # A test defined in a loop counts once: the floor of one a spec keeps
    # the estimate from reaching nothing.
    n="$(grep -cE '^[[:space:]]*test(\.(only|fixme|skip|fail|slow))?\(' "$f" || true)"
    tests=$((tests + (n > 0 ? n : 1)))
  done < <(sort -u <<<"$files")
  if [ "${#specs[@]}" = 0 ]; then
    echo "burn-in: no changed spec in the tree" >&2
    exit 3
  fi
  per=$((tests * SECS_PER_TEST))
  repeat=$((MAX_JOBS * JOB_SECS / per))
  [ "$repeat" -le "$REPEAT" ] || repeat=$REPEAT
  [ "$repeat" -ge "$MIN_REPEAT" ] || repeat=$MIN_REPEAT
  jobs=$(((per * repeat + JOB_SECS - 1) / JOB_SECS))
  [ "$jobs" -le "$MAX_JOBS" ] || jobs=$MAX_JOBS
  [ "$jobs" -ge 1 ] || jobs=1
  echo "specs=${specs[*]}"
  echo "repeat=$repeat"
  echo "jobs=$jobs"
  echo "shards=[$(seq -s, 1 "$jobs")]"
  exit 0
fi

engines="$ENGINES" shard="" repeat="$REPEAT"
specs=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) engines="${2:?}"; shift 2 ;;
    --shard) shard="${2:?}"; shift 2 ;;
    --repeat) repeat="${2:?}"; shift 2 ;;
    -*) echo "burn-in: unknown option $1 (--project, --shard, --repeat)" >&2; exit 2 ;;
    *) specs+=("$1"); shift ;;
  esac
done
for e in $engines; do
  case " $ENGINES " in *" $e "*) ;; *) echo "burn-in: --project is one of $ENGINES, not $e" >&2; exit 2 ;; esac
done
[[ "$repeat" =~ ^[1-9][0-9]*$ ]] || { echo "burn-in: --repeat is a count, not $repeat" >&2; exit 2; }
[ -z "$shard" ] || [[ "$shard" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]] || { echo "burn-in: --shard is <i>/<n>, not $shard" >&2; exit 2; }
[ "${#specs[@]}" -gt 0 ] || { echo "burn-in: name the specs (specs/<name>.spec.ts)" >&2; exit 2; }
# Each a spec file in the tree, named as Playwright's filter: a filter
# naming nothing would let the run pass on the specs it did find.
for i in "${!specs[@]}"; do
  s="${specs[$i]#web/tests-runtime/tests/}"
  [[ "$s" =~ ^specs/[A-Za-z0-9._/-]+\.spec\.ts$ ]] && [ -f "web/tests-runtime/tests/$s" ] ||
    { echo "burn-in: no spec ${specs[$i]} in $SPECS_DIR" >&2; exit 2; }
  specs[i]="$s"
done

OUT="${BURN_IN_OUT:-$REPO_ROOT/web/tests-runtime/burn-in-out}"
rc=0
for e in $engines; do
  printf '==> burn-in: %s x%s on %s%s\n' "${specs[*]}" "$repeat" "$e" "${shard:+, shard $shard}"
  # No retry: a test that fails once here fails the run. Locally CI is
  # unset and the config retries nothing anyway.
  if RT_ALL_ENGINES=1 RT_PROJECT="$e" RT_SHARD="$shard" RT_SPLIT=2 RT_OUT="$OUT/$e" \
    scripts/runtime-e2e.sh --repeat-each="$repeat" --retries=0 --fully-parallel "${specs[@]}"; then
    echo "==> burn-in on $e: every run passed"
  else
    echo "==> burn-in on $e: FAILED (output: $OUT/$e)" >&2
    rc=1
  fi
done
exit "$rc"
