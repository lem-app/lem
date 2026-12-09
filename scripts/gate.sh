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
# The pull-request gate, locally: exactly what gate.yml runs for the paths
# this checkout changes against origin/main (scripts/ci-paths.sh: committed,
# staged, unstaged and untracked), each in containers, at once:
#   always     licence headers, vocabulary, the retry-reporter copies
#   dashboard  the dashboard image's check (tsc -b, eslint, prettier, vitest,
#              build), with no network
#   go         scripts/go-test.sh without the race pass (LEM_GO_TEST_RACE=0),
#              then scripts/harness-test.sh
#   runtime    the runtime suite, every spec on Chromium, split between two
#              runners here (RT_SPLIT=2; CI uses four machines instead)
#   e2e        the end-to-end smoke lane (E2E_LANES=smoke)
#
#   scripts/gate.sh              # what the change needs
#   scripts/gate.sh --all        # every gate check, whatever changed
#   scripts/gate.sh --dry-run    # say what would run, run nothing
#   GATE_ONLY="go runtime" scripts/gate.sh   # just those (of what is needed)
#
# The full tier (WebKit and Firefox, every e2e lane, go -race, bundle,
# installers, mutations) is CI's job: on main, nightly, and on a pull
# request with the full-ci label or paths that need it. Run a piece of it
# by hand only when working on that piece.
#
# Each check's output goes to a log under GATE_LOGS (default a fresh
# directory under /tmp); the summary names each check and its log. Exits
# non-zero if any check failed. Check `df -h /` first (CLAUDE.md, Disk).
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

all=0 dry=0
for a in "$@"; do
  case "$a" in
    --all) all=1 ;;
    --dry-run) dry=1 ;;
    *) echo "gate: unknown argument $a (--all, --dry-run)" >&2; exit 2 ;;
  esac
done

if [ "$all" = 1 ]; then plan="$(CI_FULL=1 scripts/ci-paths.sh)"; else plan="$(scripts/ci-paths.sh)"; fi || exit 1
need() { grep -qx "$1=true" <<<"$plan" && { [ -z "${GATE_ONLY:-}" ] || grep -qw -- "$1" <<<"$GATE_ONLY"; }; }

checks=()
for c in dashboard go runtime e2e; do need "$c" && checks+=("$c"); done
echo "==> gate: always${checks[*]:+, ${checks[*]}}"
grep -E '^(risky|runtime_full|e2e_full)=true$' <<<"$plan" | sed 's/^/==> full tier on CI for this change: /'
[ "$dry" = 1 ] && exit 0

LOGS="${GATE_LOGS:-$(mktemp -d /tmp/lem-gate.XXXXXX)}"
mkdir -p "$LOGS"
started=$SECONDS

run_check() {
  case "$1" in
    dashboard)
      local id
      id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" &&
        docker run --rm --network none "$id"
      ;;
    go) LEM_GO_TEST_RACE=0 scripts/go-test.sh && scripts/harness-test.sh ;;
    runtime) RT_PROJECT=chromium RT_SPLIT="${GATE_RT_SPLIT:-2}" RT_OUT="$LOGS/runtime-out" scripts/runtime-e2e.sh ;;
    e2e) E2E_LANES=smoke E2E_OUT="$LOGS/e2e-out" scripts/e2e.sh ;;
  esac
}

rc=0
echo "==> always: licence headers, vocabulary, retry-reporter copies"
scripts/check-license-headers.sh >"$LOGS/always.log" 2>&1 &&
  scripts/check-terms.sh >>"$LOGS/always.log" 2>&1 &&
  cmp e2e/tests/lib/retry-reporter.ts web/tests-runtime/tests/lib/retry-reporter.ts >>"$LOGS/always.log" 2>&1 ||
  { echo "    FAILED (log: $LOGS/always.log)"; rc=1; }

pids=()
for c in "${checks[@]}"; do
  echo "==> $c (log: $LOGS/$c.log)"
  run_check "$c" >"$LOGS/$c.log" 2>&1 &
  pids+=("$!")
done
trap 'kill "${pids[@]}" 2>/dev/null; wait; exit 143' INT TERM
for i in "${!pids[@]}"; do
  c="${checks[$i]}"
  if wait "${pids[$i]}"; then
    echo "==> $c: ok"
  else
    echo "==> $c: FAILED (log: $LOGS/$c.log)"
    grep -E -- '✘|--- FAIL|Error: |FAIL|failed' "$LOGS/$c.log" | tail -15 | sed 's/^/    /'
    rc=1
  fi
done
echo "==> gate: $([ "$rc" = 0 ] && echo green || echo RED) in $((SECONDS - started)) s; logs in $LOGS"
exit "$rc"
