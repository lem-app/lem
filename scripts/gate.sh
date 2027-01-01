#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The gate, locally: what gate.yml runs on a pull request for the paths this
# checkout changes against origin/main (scripts/ci-table.txt), each check in
# containers, at once. The bundle, installer and macOS suites are only named, and
# the browser runtime runs on Chromium alone.
#
#   scripts/gate.sh              # what the change needs on its pull request
#   scripts/gate.sh --all        # every check, whatever changed
#   scripts/gate.sh --dry-run    # say what would run, run nothing
#   scripts/gate.sh --full-local # from an agent's worktree: the whole run all the same
#   scripts/gate.sh --files <f>  # the changed paths from <f>, one a line
#   GATE_ONLY="go runtime" scripts/gate.sh   # just those, of what is needed
#   scripts/gate.sh --quick      # the inner loop: dev.sh, and rt-box.sh on the
#                                # runtime specs the change reaches
#
# Ctrl-C stops each check's whole process group so every harness's own
# teardown runs.

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

run_check() {
  # The harness tests' seam, honoured only inside their container.
  if [ -n "${GATE_TEST_CHECK:-}" ] && [ "${LEM_HARNESS_TEST_CONTAINER:-}" = 1 ]; then
    "$GATE_TEST_CHECK" "$1"
    return
  fi
  case "$1" in
    dashboard)
      local id
      id="$(docker build -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
        -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)" &&
        lem_dashboard_run "$id" &&
        { [ "$GATE_LOCK_NET" = 0 ] ||
          { LEM_FAULTS_SINCE="$GATE_FAULTS_SINCE" scripts/faults.sh && LEM_LOCK_SAME_SEEDED=4000 LEM_LOCK_SAME_JOURNEYS=300 scripts/lock-same.sh; }; }
      ;;
    go)
      LEM_GO_TEST_RACE=0 scripts/go-test.sh || return
      local r
      for r in $RACE; do LEM_GO_TEST_RACE="$r" scripts/go-test.sh || return; done
      ;;
    harness) scripts/harness-test.sh ;;
    # Split by test, as CI does: with many runners the largest spec files
    # would otherwise set the wall time.
    # runtime and burn_in build the same images, e2e and e2e_cp too: each
    # pair shares one build (the record file), or each would move the tags
    # under the other.
    runtime)
      # So that it knows when they cannot be counted.
      lem_cores_on || true
      RT_IMAGES_FILE="$LOGS/rt.images" RT_PROJECT=chromium RT_SPLIT="${GATE_RT_SPLIT:-$(lem_runners)}" RT_OUT="$LOGS/runtime-out" scripts/runtime-e2e.sh --fully-parallel ;;
    e2e) E2E_IMAGES_FILE="$LOGS/e2e.images" E2E_LANES=smoke E2E_OUT="$LOGS/e2e-out" scripts/e2e.sh ;;
    e2e_cp)
      E2E_IMAGES_FILE="$LOGS/e2e.images" E2E_LANES="$GATE_E2E_LANES" E2E_OUT="$LOGS/e2e-cp-out" scripts/e2e.sh ;;
    burn_in)
      local -a s
      read -ra s <<<"$GATE_BURN_IN_SPECS"
      RT_IMAGES_FILE="$LOGS/rt.images" BURN_IN_OUT="$LOGS/burn-in-out" scripts/burn-in.sh --repeat "$GATE_BURN_IN_REPEAT" "${s[@]}"
      ;;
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

# --quick's map: a dashboard source prefix to the spec globs that reach it,
# from the data-testid values its code renders. A path it does not name runs
# every spec a box can run.
QUICK_MAP=(
  'web/dashboard/src/tab/=own-tab-shell-*'
  'web/dashboard/src/components/own-tab/=own-tab'
  'web/dashboard/src/components/pages/TabOpenPage.tsx=own-tab-shell-* own-tab'
  'web/dashboard/src/components/sharing/=own-tab-shell-* guest-phone view'
)
SPECS=web/tests-runtime/tests/specs
LIBS=web/tests-runtime/tests/lib

# The specs that import lib file $1, directly or through another lib file.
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

# What the change touches of what an independent review reads before it merges
# (ci-paths.sh: its reviewed areas, and CI's own files), from paths on stdin.
# REVIEW_TOO is read as well, though its changes need no more suites: the
# dashboard's half of Lock, and of the wire format; which tests stop nobody, and
# what lets them.
REVIEW_TOO='^web/dashboard/src/(lock/|api/wire[.]ts$)|^quarantine[.]json$|^web/tests-runtime/tests/(lib/deal[.]mjs$|meta/held)'
review_note() {
  local list
  list="$(mktemp)"
  cat >"$list"
  scripts/ci-paths.sh --classify "$list" | awk -v too="$REVIEW_TOO" '
    { class = $1; sub(/^[a-z]+ /, "") }
    class != "reviewed" && class != "ci" && $0 !~ too { next }
    ++n <= 3 { s = s (n > 1 ? ", " : "") $0 }
    END { if (n) print "==> an independent review reads this change before it merges: " s (n > 3 ? " and " n - 3 " more" : "") }'
  rm -f "$list"
}

own_paths() { # what this checkout changes, one a line, as ci-paths.sh reads them
  local base
  base="$(git merge-base origin/main HEAD)" || return 1
  { git diff -z --name-only --no-renames "$base" && git ls-files -z --others --exclude-standard; } | tr '\n\0' '?\n'
}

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
        # An entry whose specs are all gone (the map gone stale) runs every spec.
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
      web/design-system/test/* | web/design-system/catalog/*) [ -e "$p" ] && echo "dev $p" ;;
      web/dashboard/* | web/design-system/*) [ -e "$p" ] && echo "dev $p"; echo "all $p" ;;
      "$SPECS"/*.spec.ts) [ -e "$p" ] && s="${p##*/}" && echo "spec ${s%.spec.ts}" ;;
      "$LIBS"/*.ts) lib_users "${p##*/}" | sed 's/^/spec /' ;;
      web/tests-runtime/*.md | web/tests-runtime/tests/meta/* | web/tests-runtime/tests/measure*) echo "skip $p" ;;
      web/tests-runtime/* | internal/control/web/* | internal/protocol/wire/schema.json) echo "all $p" ;;
      *) echo "skip $p" ;;
    esac
  done
}

if [ "${1:-}" = --check ]; then
  LOGS="$3" RACE="$4"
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
    files="$(own_paths)" || exit 1
  fi
  review_note <<<"$files"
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
  RACE=""
else
  all=0 dry=0
  paths=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --all) all=1 ;;
      --dry-run) dry=1 ;;
      # pipeline-guard.sh's override for a whole local run from a worktree.
      --full-local) ;;
      --files) [ "$#" -ge 2 ] || { echo "gate: --files <file>" >&2; exit 2; }; paths=(--files "$2"); shift ;;
      *) echo "gate: unknown argument $1 (--all, --dry-run, --files <file>, --quick)" >&2; exit 2 ;;
    esac
    shift
  done
  if [ "$all" = 1 ]; then plan="$(scripts/ci-paths.sh --all)"; else plan="$(scripts/ci-paths.sh "${paths[@]}")"; fi || exit 1
  grep -qx 'plan_ok=true' <<<"$plan" || { echo "gate: scripts/ci-paths.sh gave no plan" >&2; exit 1; }
  suites=" $(sed -n 's/^suites=//p' <<<"$plan") "
  # The probe and the same-site lanes in fewer shards than CI's: on one machine
  # every check of a whole gate is to start at once (lib/cores.sh).
  GATE_E2E_LANES="$(sed -n 's/^e2e=//p' <<<"$plan" | jq -r 'map(select(. != "smoke")) | join(" ")' |
    sed 's#probe:1/4 probe:2/4 probe:3/4 probe:4/4#probe:1/2 probe:2/2#; s#samesite:1/3 samesite:2/3 allowance samesite:3/3#samesite:1/2 samesite:2/2 allowance#')"
  export GATE_E2E_LANES GATE_LOCK_NET=0
  [[ "$suites" != *" lock-net "* ]] || GATE_LOCK_NET=1
  GATE_FAULTS_SINCE=""
  [ "$all" = 1 ] || GATE_FAULTS_SINCE="$(git merge-base origin/main HEAD)"
  asked() {
    case "$1" in
      dashboard) [[ "$suites" == *" web "* || "$suites" == *" lock-net "* ]] ;;
      go) [[ "$suites" == *" go "* || "$suites" == *" race-"* ]] ;;
      runtime) [[ "$suites" == *" page "* ]] ;;
      e2e) [[ "$suites" == *" smoke "* ]] ;;
      e2e_cp) [ -n "$GATE_E2E_LANES" ] ;;
      *) [[ "$suites" == *" ${1//_/-} "* ]] ;;
    esac
  }
  need() { asked "$1" && { [ -z "${GATE_ONLY:-}" ] || grep -qw -- "$1" <<<"$GATE_ONLY"; }; }

  checks=()
  for c in dashboard go harness runtime e2e e2e_cp burn_in; do need "$c" && checks+=("$c"); done
  if [[ " ${checks[*]} " == *" burn_in "* ]]; then
    bp="$(scripts/burn-in.sh --plan "${paths[@]}")" || { echo "gate: scripts/burn-in.sh --plan gave no specs" >&2; exit 1; }
    GATE_BURN_IN_SPECS="$(sed -n 's/^specs=//p' <<<"$bp")" GATE_BURN_IN_REPEAT="$(sed -n 's/^repeat=//p' <<<"$bp")"
    export GATE_BURN_IN_SPECS GATE_BURN_IN_REPEAT
    if [ -n "$GATE_BURN_IN_SPECS" ]; then
      echo "==> burn-in: $GATE_BURN_IN_SPECS, each test x$GATE_BURN_IN_REPEAT on chromium, no retry"
    else
      checks=("${checks[@]/burn_in/}")
      mapfile -t checks < <(printf '%s\n' "${checks[@]}" | grep .)
    fi
  fi
  RACE="$(grep -oE ' race-[a-z]+' <<<"${suites// /  }" | sed 's/ race-//' | paste -sd' ')"
  echo "==> gate: classes $(sed -n 's/^classes=//p' <<<"$plan"): always${checks[*]:+, ${checks[*]}}${RACE:+ (go with -race: $RACE)}$([ "$GATE_LOCK_NET" = 0 ] || echo " (dashboard with scripts/faults.sh and scripts/lock-same.sh)")${GATE_E2E_LANES:+ (e2e_cp: $GATE_E2E_LANES)}"
  for c in bundle installer macos; do
    if asked "$c"; then echo "==> also on the pull request, CI's to run: $c"; fi
  done
  if [ "${#paths[@]}" -gt 0 ]; then
    review_note <"${paths[1]}"
  elif [ "$all" = 0 ]; then
    own_paths | review_note
    [ "$dry" = 0 ] || echo "==> these suites read nothing of the change, so a job of theirs that an earlier run passed stands: $(scripts/ci-stands.sh --untouched "$(git merge-base origin/main HEAD)" | paste -sd' ')"
  fi
  [ "$dry" = 1 ] && exit 0
fi

LOGS="${GATE_LOGS:-$(mktemp -d "/tmp/lem-gate-$LEM_CHECKOUT_ID.XXXXXX")}"
mkdir -p "$LOGS"
# A GATE_LOGS used before holds that run's image records, of another tree.
rm -f -- "$LOGS"/rt.images "$LOGS"/e2e.images
echo "==> gate: checkout $REPO_ROOT (id $LEM_CHECKOUT_ID); logs in $LOGS"
started=$SECONDS

rc=0
echo "==> always: licence headers, the runbooks' references, documents, migration pins, the copies of retry-reporter.ts and committed.ts, the retry switch, the diff's files and messages, merged work undone, the tests' networks, statuses lost to a pipe or a bare !, new fixed waits in tests, the quarantined tests"
scripts/check-license-headers.sh >"$LOGS/always.log" 2>&1 &&
  scripts/check-doc-refs.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-docs.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-migration-pins.sh >>"$LOGS/always.log" 2>&1 &&
  cmp e2e/tests/lib/retry-reporter.ts web/tests-runtime/tests/lib/retry-reporter.ts >>"$LOGS/always.log" 2>&1 &&
  cmp e2e/tests/lib/committed.ts web/tests-runtime/tests/lib/committed.ts >>"$LOGS/always.log" 2>&1 &&
  scripts/check-retried-pass.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-pr-diff.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-undone-work.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-networks.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-lost-status.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-test-waits.sh >>"$LOGS/always.log" 2>&1 &&
  scripts/check-quarantine.sh >>"$LOGS/always.log" 2>&1 ||
  { echo "    FAILED (log: $LOGS/always.log)"; rc=1; }

pids=()
stop() {
  echo "==> gate: stopping every check (and its harness's teardown)" >&2
  kill "${LEM_WAITS_PID:-}" 2>/dev/null
  local p n
  # A signal to the check's shell alone would leave its harness running.
  for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null; done
  # Time for a whole runtime suite's teardowns, which take turns, then KILL
  # what is left. What that leaves up, the next harness removes.
  for p in "${pids[@]}"; do
    n=0
    while kill -0 -- "-$p" 2>/dev/null && [ "$n" -lt 600 ]; do sleep 0.5; n=$((n + 1)); done
    kill -KILL -- "-$p" 2>/dev/null
  done
  wait
  echo "==> gate: stopped; logs in $LOGS" >&2
  exit 130
}
trap stop INT TERM HUP
# Each check writes to its log, where nobody sees that it waits.
lem_waits "$LOGS/waits"
for c in "${checks[@]}"; do
  echo "==> $c (log: $LOGS/$c.log)"
  # Without job control this is not a group leader, so setsid makes the pid
  # lead a new group without forking: kill -- -pid reaches it all.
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
kill "$LEM_WAITS_PID" 2>/dev/null
echo "==> gate: $([ "$rc" = 0 ] && echo green || echo RED) in $((SECONDS - started)) s; logs in $LOGS"
exit "$rc"
