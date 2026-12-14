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
# The pull-request gate, locally: what gate.yml runs on a pull request (the
# fast tier) for the paths this checkout changes against origin/main
# (CI_TIER=fast scripts/ci-paths.sh: committed, staged, unstaged and
# untracked), each in containers, at once:
#   always     licence headers, vocabulary, migration pins, the retry-reporter
#              copies
#   dashboard  the dashboard image's check (tsc -b, eslint, prettier, vitest,
#              build, the dashboard rules), with no network
#   go         scripts/go-test.sh without the race pass (LEM_GO_TEST_RACE=0),
#              with the darwin cross-build (CI's pull requests leave that to
#              the queue); with --full, for a control-plane change, then the
#              race pass over the control plane and protocol packages (=cp);
#              also where CI runs go.yml's job in its place (go_full)
#   harness    scripts/harness-test.sh, wherever go runs, and when only the
#              checks and hooks it covers changed
#   runtime    the runtime suite, every spec on Chromium, on CI's topology
#              (scripts/runtime-e2e.sh), split by test between a runner per
#              four cores, up to 32, each against fakes of its own
#              (GATE_RT_SPLIT overrides; CI uses four machines of two)
#   e2e        the end-to-end smoke lane (E2E_LANES=smoke)
#   e2e_cp     for a control-plane change: every e2e spec on Chromium in
#              shards; with --full, in place of the smoke lane, e2e.yml's
#              control-plane set (the protocol suite in shards, the
#              allowance, samesite and cut lanes too), each topology at once
#   burn_in    the runtime specs the change adds or edits, alone, every test
#              repeated on Chromium, WebKit and Firefox in turn with no retry
#              (scripts/burn-in.sh, as gate.yml's burn-in job; one machine
#              here, so it takes longer than CI's). It and runtime share
#              runtime-e2e.sh's lock: one waits for the other.
#
#   scripts/gate.sh              # what the change needs on a pull request
#   scripts/gate.sh --all        # every check above, whatever changed (not
#                                # the full tier: that is CI's)
#   scripts/gate.sh --full       # plan as the merge queue does (the queue
#                                # tier): run its checks above, name the
#                                # full-tier suites the queue would add
#   scripts/gate.sh --dry-run    # say what would run, run nothing
#   scripts/gate.sh --files <f>  # the changed paths from <f>, one a line
#   GATE_ONLY=burn_in scripts/gate.sh        # the burn-in of the changed specs alone
#   GATE_ONLY="go runtime" scripts/gate.sh   # just those (of what is needed)
#   scripts/gate.sh --quick      # the inner loop, not the gate (below)
#
# --quick, for the dashboard and runtime paths changed: scripts/dev.sh on the
# dashboard files, and scripts/rt-box.sh (sealed boxes) on the runtime specs they
# reach, at once, after the always checks. The specs: a spec changed; the
# specs that import a changed tests/lib file (through another lib too); for
# a dashboard source path, QUICK_MAP below; any other dashboard or runtime
# path (the frame runtime, the fakes, the harness's config, a dashboard path
# QUICK_MAP does not name) every spec a box can run. Dashboard tests alone
# need dev.sh alone. Other paths (Go, the e2e harness, docs) it says it
# leaves to scripts/gate.sh. --files <file> takes the paths from <file>, one
# a line (as scripts/ci-paths.sh's).
#
# The full tier (WebKit and Firefox, their e2e lanes, go -race, bundle,
# installers, macOS) is CI's: gate.yml calls it in the merge queue when the
# paths need it (and on a pull request with the full-ci label).
# Run a piece of it by hand only when working on that piece.
#
# Each check runs in a process group of its own (setsid). Ctrl-C (or TERM)
# stops every check's whole group, so each harness's own teardown runs
# (its EXIT trap: compose down, the containers removed), and waits for them.
# Each check's output goes to a log under GATE_LOGS (default a fresh
# directory /tmp/lem-gate-<checkout id>.XXXXXX, printed first); the summary
# names each check and its log. Exits non-zero if any check failed. Check
# `df -h /` first: the suites' images need room.
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# This checkout's id (LEM_CHECKOUT_ID): its logs' directory and its
# dashboard image's tag say whose they are.
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# The control plane's e2e set, e2e.yml's for the tier, in fewer shards (each
# lane:i/n a topology of its own, all at once on this machine): a pull
# request's the Chromium shards, the queue's every lane but Firefox and
# WebKit.
E2E_CP_LANES_FAST="chromium:1/2 chromium:2/2"
E2E_CP_LANES_QUEUE="chromium:1/2 chromium:2/2 probe:1/2 probe:2/2 samesite:1/2 samesite:2/2 allowance cut"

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
      id="$(docker build -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
        -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)" &&
        docker run --rm --network none "$id"
      ;;
    # The race pass after the rest here (CI runs it as a job of its own).
    go)
      LEM_GO_TEST_RACE=0 scripts/go-test.sh &&
        { [ "$RACE" != cp ] || LEM_GO_TEST_RACE=cp scripts/go-test.sh; }
      ;;
    harness) scripts/harness-test.sh ;;
    # By test (--fully-parallel), as CI splits it: with many runners here,
    # the largest spec files would otherwise set the wall time.
    runtime) RT_PROJECT=chromium RT_SPLIT="${GATE_RT_SPLIT:-$(lem_runners)}" RT_OUT="$LOGS/runtime-out" scripts/runtime-e2e.sh --fully-parallel ;;
    e2e) E2E_LANES=smoke E2E_OUT="$LOGS/e2e-out" scripts/e2e.sh ;;
    e2e_cp)
      local lanes="$E2E_CP_LANES_FAST"
      [ "$TIER" = queue ] && lanes="$E2E_CP_LANES_QUEUE"
      E2E_LANES="$lanes" E2E_OUT="$LOGS/e2e-cp-out" scripts/e2e.sh ;;
    burn_in)
      local -a s
      read -ra s <<<"$GATE_BURN_IN_SPECS"
      BURN_IN_OUT="$LOGS/burn-in-out" scripts/burn-in.sh --repeat "$GATE_BURN_IN_REPEAT" "${s[@]}"
      ;;
    # --quick's two (the files and specs from its plan, in the environment).
    dev)
      local -a f
      mapfile -t f <<<"$GATE_QUICK_DEV"
      scripts/dev.sh "${f[@]}"
      ;;
    box)
      local -a s=()
      [ "$GATE_QUICK_SPECS" = ALL ] || mapfile -t s <<<"$GATE_QUICK_SPECS"
      RT_BOX_OUT="$LOGS/box-out" scripts/rt-box.sh "${s[@]}"
      ;;
    *) echo "gate: unknown check $1" >&2; return 2 ;;
  esac
}

# --quick's map: a dashboard source path (a prefix) to the runtime specs that
# reach it (globs under web/tests-runtime/tests/specs, without .spec.ts).
# Built from the test IDs: the data-testid values each directory's code
# renders, and the specs (and the tests/lib files they import) that name
# them, a directory kept only where they point at a few specs. Everything
# else under web/dashboard/src (lib/, runtime/, session/, the workspace's
# and the dialogs' components, which most specs pass through) runs every
# spec a box can run.
QUICK_MAP=(
  'web/dashboard/src/tab/=own-tab-shell-*'
  'web/dashboard/src/components/own-tab/=own-tab'
  'web/dashboard/src/components/pages/TabOpenPage.tsx=own-tab-shell-* own-tab'
  'web/dashboard/src/components/sharing/=own-tab-shell-* guest-phone view'
)
SPECS=web/tests-runtime/tests/specs
LIBS=web/tests-runtime/tests/lib

# The specs that import lib file $1 (a name under tests/lib), directly or
# through another lib file: one name a line, without .spec.ts.
lib_users() {
  local -a todo=("$1") seen=("$1")
  local l f
  while [ "${#todo[@]}" -gt 0 ]; do
    l="${todo[0]}"
    todo=("${todo[@]:1}")
    for f in "$LIBS"/*.ts; do
      f="${f##*/}"
      [[ " ${seen[*]} " == *" $f "* ]] && continue
      if grep -qF "from './$l'" "$LIBS/$f"; then seen+=("$f"); todo+=("$f"); fi
    done
  done
  for l in "${seen[@]}"; do grep -lF "from '../lib/$l'" "$SPECS"/*.spec.ts || true; done |
    sed 's#.*/##; s#\.spec\.ts$##'
}

# quick_plan: the changed paths on stdin; prints what --quick does for each,
# a line each: "dev <path>" (scripts/dev.sh), "spec <name>" (rt-box), "all
# <path>" (rt-box, every spec), "skip <path>" (nothing here: scripts/gate.sh's).
quick_plan() {
  local p m g s hit
  local -a globs
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      web/dashboard/*.test.ts | web/dashboard/*.test.tsx)
        [ -e "$p" ] && echo "dev $p" ;;
      web/dashboard/src/*)
        [ -e "$p" ] && echo "dev $p"
        # A path no entry names, or whose entry names no spec that exists
        # (the map gone stale): every spec.
        hit=0
        for m in "${QUICK_MAP[@]}"; do
          [[ "$p" == "${m%%=*}"* ]] || continue
          read -ra globs <<<"${m#*=}"
          for g in "${globs[@]}"; do
            for s in "$SPECS"/$g.spec.ts; do [ -e "$s" ] && hit=1 && s="${s##*/}" && echo "spec ${s%.spec.ts}"; done
          done
        done
        [ "$hit" = 1 ] || echo "all $p"
        ;;
      web/dashboard/*) [ -e "$p" ] && echo "dev $p"; echo "all $p" ;;
      "$SPECS"/*.spec.ts) [ -e "$p" ] && s="${p##*/}" && echo "spec ${s%.spec.ts}" ;;
      "$LIBS"/*.ts) lib_users "${p##*/}" | sed 's/^/spec /' ;;
      web/tests-runtime/*.md | web/tests-runtime/tests/meta/* | web/tests-runtime/tests/measure*) echo "skip $p" ;;
      web/tests-runtime/* | internal/control/web/* | internal/protocol/wire/schema.json) echo "all $p" ;;
      *) echo "skip $p" ;;
    esac
  done
}

# One check, as its own process group's leader (started below with setsid).
if [ "${1:-}" = --check ]; then
  LOGS="$3" RACE="$4" TIER="${5:-fast}"
  run_check "$2"
  exit
fi

if [ "${1:-}" = --quick ]; then
  shift
  dry=0 files=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --dry-run) dry=1; shift ;;
      --files) [ "$#" -ge 2 ] || { echo "gate: --files <file>" >&2; exit 2; }; files="$(cat "$2")" || exit 2; shift 2 ;;
      *) echo "gate: unknown argument $1 with --quick (--dry-run, --files <file>)" >&2; exit 2 ;;
    esac
  done
  if [ -z "$files" ]; then
    base="$(git merge-base origin/main HEAD)" || exit 1
    files="$(git diff --name-only --no-renames "$base" && git ls-files --others --exclude-standard)" || exit 1
  fi
  qp="$(sort -u <<<"$files" | quick_plan)"
  GATE_QUICK_DEV="$(sed -n 's/^dev //p' <<<"$qp")"
  if grep -q '^all ' <<<"$qp"; then
    GATE_QUICK_SPECS=ALL
  else
    GATE_QUICK_SPECS="$(sed -n 's#^spec \(.*\)#specs/\1.spec.ts#p' <<<"$qp" | sort -u)"
  fi
  export GATE_QUICK_DEV GATE_QUICK_SPECS
  checks=()
  [ -n "$GATE_QUICK_DEV" ] && checks+=(dev)
  [ -n "$GATE_QUICK_SPECS" ] && checks+=(box)
  [ -n "$GATE_QUICK_DEV" ] && echo "==> quick: dev.sh on $(wc -l <<<"$GATE_QUICK_DEV") file(s)"
  case "$GATE_QUICK_SPECS" in
    "") ;;
    ALL) echo "==> quick: rt-box on every spec a box can run (for $(sed -n 's/^all //p' <<<"$qp" | head -3 | paste -sd' '))" ;;
    *) echo "==> quick: rt-box on $(paste -sd' ' <<<"$GATE_QUICK_SPECS")" ;;
  esac
  grep '^skip ' <<<"$qp" | sed 's/^skip /==> quick leaves to scripts\/gate.sh: /'
  [ "${#checks[@]}" -gt 0 ] || echo "==> quick: no dashboard or runtime path changed"
  [ "$dry" = 1 ] && exit 0
  RACE=0 tier=fast
else
  all=0 dry=0 tier=fast
  paths=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --all) all=1 ;;
      --full) tier=queue ;;
      --dry-run) dry=1 ;;
      --files) [ "$#" -ge 2 ] || { echo "gate: --files <file>" >&2; exit 2; }; paths=(--files "$2"); shift ;;
      *) echo "gate: unknown argument $1 (--all, --full, --dry-run, --files <file>, --quick)" >&2; exit 2 ;;
    esac
    shift
  done
  [ "$all$tier" != 1queue ] || { echo "gate: --all or --full, not both" >&2; exit 2; }

  if [ "$all" = 1 ]; then plan="$(CI_FULL=1 CI_TIER=fast scripts/ci-paths.sh "${paths[@]}")"; else plan="$(CI_TIER="$tier" scripts/ci-paths.sh "${paths[@]}")"; fi || exit 1
  grep -qx 'plan_ok=true' <<<"$plan" || { echo "gate: scripts/ci-paths.sh gave no plan" >&2; exit 1; }
  # Where the full tier's Go job stands in for the gate's on CI (go_full),
  # the full tier is not run here: go and the harness tests run instead.
  grep -qx 'go_full=true' <<<"$plan" && plan+=$'\ngo=true\nharness=true'
  need() { grep -qx "$1=true" <<<"$plan" && { [ -z "${GATE_ONLY:-}" ] || grep -qw -- "$1" <<<"$GATE_ONLY"; }; }

  checks=()
  for c in dashboard go harness runtime e2e e2e_cp burn_in; do need "$c" && checks+=("$c"); done
  # The burn-in's specs and repeats, from the plan its CI job uses.
  if [[ " ${checks[*]} " == *" burn_in "* ]]; then
    bp="$(scripts/burn-in.sh --plan "${paths[@]}")" || { echo "gate: scripts/burn-in.sh --plan gave no specs" >&2; exit 1; }
    GATE_BURN_IN_SPECS="$(sed -n 's/^specs=//p' <<<"$bp")" GATE_BURN_IN_REPEAT="$(sed -n 's/^repeat=//p' <<<"$bp")"
    export GATE_BURN_IN_SPECS GATE_BURN_IN_REPEAT
    if [ -n "$GATE_BURN_IN_SPECS" ]; then
      echo "==> burn-in: $GATE_BURN_IN_SPECS, each test x$GATE_BURN_IN_REPEAT on chromium, webkit and firefox, no retry"
    else
      checks=("${checks[@]/burn_in/}")
      mapfile -t checks < <(printf '%s\n' "${checks[@]}" | grep .)
    fi
  fi
  RACE=0
  grep -qx 'go_race_cp=true' <<<"$plan" && RACE=cp
  echo "==> gate ($tier tier): always${checks[*]:+, ${checks[*]}}$([ "$RACE" = cp ] && echo ' (go with -race over the control plane)')"
  grep -E '^(runtime_full|e2e_full|go_full|bundle|installer|macos|macos_installer)=true$' <<<"$plan" |
    sed 's/=true$//; s/^/==> also in the merge queue, in the gate: /'
  [ "$dry" = 1 ] && exit 0
fi

# Named for this checkout (lem-gate-<checkout id>.*), so a run's logs are
# never taken for another checkout's.
LOGS="${GATE_LOGS:-$(mktemp -d "/tmp/lem-gate-$LEM_CHECKOUT_ID.XXXXXX")}"
mkdir -p "$LOGS"
echo "==> gate: checkout $REPO_ROOT (id $LEM_CHECKOUT_ID); logs in $LOGS"
started=$SECONDS

rc=0
echo "==> always: licence headers, vocabulary, citations, migration pins, retry-reporter copies, the retry switch"
scripts/check-license-headers.sh >"$LOGS/always.log" 2>&1 &&
  scripts/check-terms.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-citations.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-migration-pins.sh >>"$LOGS/always.log" 2>&1 &&
  cmp e2e/tests/lib/retry-reporter.ts web/tests-runtime/tests/lib/retry-reporter.ts >>"$LOGS/always.log" 2>&1 &&
  scripts/check-retried-pass.sh >>"$LOGS/always.log" 2>&1 ||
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
  setsid bash "$REPO_ROOT/scripts/gate.sh" --check "$c" "$LOGS" "$RACE" "$tier" >"$LOGS/$c.log" 2>&1 </dev/null &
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
