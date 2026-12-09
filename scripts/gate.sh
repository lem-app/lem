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
# The pull-request gate, locally: what gate.yml runs itself for the paths
# this checkout changes against origin/main (scripts/ci-paths.sh: committed,
# staged, unstaged and untracked), each in containers, at once:
#   always     licence headers, vocabulary, the patch ledger, the retry-reporter copies
#   dashboard  the dashboard image's check (tsc -b, eslint, prettier, vitest,
#              build, the dashboard rules), with no network
#   go         scripts/go-test.sh without the race pass (LEM_GO_TEST_RACE=0),
#              for a control-plane change then the race pass over the control
#              plane and protocol packages (=cp), then scripts/harness-test.sh
#   harness    scripts/harness-test.sh alone, when only the checks and hooks
#              it covers changed (where go runs, go runs it)
#   runtime    the runtime suite, every spec on Chromium, split between two
#              runners here (RT_SPLIT=2; CI uses four machines instead)
#   e2e        the end-to-end smoke lane (E2E_LANES=smoke)
#   e2e_cp     for a control-plane change instead: e2e.yml's control-plane
#              set, every e2e spec on Chromium and the protocol suite in
#              shards, the allowance and samesite lanes, each topology at once
#
#   scripts/gate.sh              # what the change needs
#   scripts/gate.sh --all        # every check above, whatever changed (not
#                                # the full tier: that is CI's)
#   scripts/gate.sh --dry-run    # say what would run, run nothing
#   GATE_ONLY="go runtime" scripts/gate.sh   # just those (of what is needed)
#
# The full tier (WebKit and Firefox, their e2e lanes, go -race, bundle,
# installers, macOS) is CI's: gate.yml calls it on a pull request whose plan
# needs it, and it runs on every push to main. Run a piece of it by hand only
# when working on that piece.
#
# Each check runs in a process group of its own (setsid). Ctrl-C (or TERM)
# stops every check's whole group, so each harness's own teardown runs
# (its EXIT trap: compose down, the containers removed), and waits for them.
# Each check's output goes to a log under GATE_LOGS (default a fresh
# directory under /tmp); the summary names each check and its log. Exits
# non-zero if any check failed. Check `df -h /` first (CLAUDE.md, Disk).
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# The control plane's e2e set, e2e.yml's without Firefox and WebKit, in fewer
# shards (each lane:i/n a topology of its own, all at once on this machine).
E2E_CP_LANES="chromium:1/2 chromium:2/2 probe:1/2 probe:2/2 samesite:1/2 samesite:2/2 allowance"

run_check() {
  # The harness tests' seam (scripts/test/harness-test.sh): a fake check, a
  # child of this shell as a harness script is.
  if [ -n "${GATE_TEST_CHECK:-}" ] && [ "${LEM_HARNESS_TEST_CONTAINER:-}" = 1 ]; then
    "$GATE_TEST_CHECK" "$1"
    return
  fi
  case "$1" in
    dashboard)
      local id
      id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" &&
        docker run --rm --network none "$id"
      ;;
    # The race pass after the rest here (CI runs it as a job of its own).
    go)
      LEM_GO_TEST_RACE=0 scripts/go-test.sh &&
        { [ "$RACE" != cp ] || LEM_GO_TEST_RACE=cp scripts/go-test.sh; } &&
        scripts/harness-test.sh
      ;;
    harness) scripts/harness-test.sh ;;
    runtime) RT_PROJECT=chromium RT_SPLIT="${GATE_RT_SPLIT:-2}" RT_OUT="$LOGS/runtime-out" scripts/runtime-e2e.sh ;;
    e2e) E2E_LANES=smoke E2E_OUT="$LOGS/e2e-out" scripts/e2e.sh ;;
    e2e_cp) E2E_LANES="$E2E_CP_LANES" E2E_OUT="$LOGS/e2e-cp-out" scripts/e2e.sh ;;
    *) echo "gate: unknown check $1" >&2; return 2 ;;
  esac
}

# One check, as its own process group's leader (started below with setsid).
if [ "${1:-}" = --check ]; then
  LOGS="$3" RACE="$4"
  run_check "$2"
  exit
fi

all=0 dry=0
for a in "$@"; do
  case "$a" in
    --all) all=1 ;;
    --dry-run) dry=1 ;;
    *) echo "gate: unknown argument $a (--all, --dry-run)" >&2; exit 2 ;;
  esac
done

if [ "$all" = 1 ]; then plan="$(CI_FULL=1 scripts/ci-paths.sh)"; else plan="$(scripts/ci-paths.sh)"; fi || exit 1
grep -qx 'plan_ok=true' <<<"$plan" || { echo "gate: scripts/ci-paths.sh gave no plan" >&2; exit 1; }
need() { grep -qx "$1=true" <<<"$plan" && { [ -z "${GATE_ONLY:-}" ] || grep -qw -- "$1" <<<"$GATE_ONLY"; }; }

checks=()
for c in dashboard go harness runtime e2e e2e_cp; do need "$c" && checks+=("$c"); done
RACE=0
grep -qx 'go_race_cp=true' <<<"$plan" && RACE=cp
echo "==> gate: always${checks[*]:+, ${checks[*]}}$([ "$RACE" = cp ] && echo ' (go with -race over the control plane)')"
grep -E '^(risky|runtime_full|e2e_full|go_full|bundle|installer|macos|macos_installer)=true$' <<<"$plan" |
  sed 's/=true$//; s/^/==> also on CI, in the gate: /'
[ "$dry" = 1 ] && exit 0

LOGS="${GATE_LOGS:-$(mktemp -d /tmp/lem-gate.XXXXXX)}"
mkdir -p "$LOGS"
started=$SECONDS

rc=0
echo "==> always: licence headers, vocabulary, patch ledger, retry-reporter copies"
scripts/check-license-headers.sh >"$LOGS/always.log" 2>&1 &&
  scripts/check-terms.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-patch-ledger.sh >>"$LOGS/always.log" 2>&1 &&
  cmp e2e/tests/lib/retry-reporter.ts web/tests-runtime/tests/lib/retry-reporter.ts >>"$LOGS/always.log" 2>&1 ||
  { echo "    FAILED (log: $LOGS/always.log)"; rc=1; }

pids=()
stop() {
  echo "==> gate: stopping every check (and its harness's teardown)" >&2
  local p n
  # The whole group: the harness script under the check's shell, and what
  # it started. A signal to the shell alone would leave the script running.
  for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null; done
  # Until every process of every group is gone (the teardowns done), or two
  # minutes, then KILL what is left.
  for p in "${pids[@]}"; do
    n=0
    while kill -0 -- "-$p" 2>/dev/null && [ "$n" -lt 240 ]; do sleep 0.5; n=$((n + 1)); done
    kill -KILL -- "-$p" 2>/dev/null
  done
  wait
  echo "==> gate: stopped; logs in $LOGS" >&2
  exit 130
}
trap stop INT TERM HUP
for c in "${checks[@]}"; do
  echo "==> $c (log: $LOGS/$c.log)"
  # Not a group leader (no job control), so setsid makes this pid the
  # leader of a new group without forking: kill -- -pid reaches it all.
  setsid bash "$REPO_ROOT/scripts/gate.sh" --check "$c" "$LOGS" "$RACE" >"$LOGS/$c.log" 2>&1 </dev/null &
  pids+=("$!")
done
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
