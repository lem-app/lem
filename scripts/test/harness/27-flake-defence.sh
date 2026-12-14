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
# ---------------------------------------------------------------------------
# Harness tests, section 27: flake-defence.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 27. the burn-in of changed specs, and the nightly flake report ----
# A planted tree: two specs, one of them big, and a lib.
FS=web/tests-runtime/tests/specs FL=web/tests-runtime/tests/lib
mkdir -p "$FS" "$FL"
printf "test('a', () => {});\ntest('b', () => {});\n" >"$FS/small.spec.ts"
for i in $(seq 1 60); do printf "  test('t%s', () => {});\n" "$i"; done >"$FS/big.spec.ts"
printf "export const x = 1;\n" >"$FL/rt.ts"
BF=/tmp/bf
mkdir -p "$BF"
bplan() { # tier (fast, queue, full), then paths: the true keys
  printf '%s\n' "${@:2}" >"$BF/files"
  case "$1" in
    full) CI_FULL=1 bash scripts/ci-paths.sh --files "$BF/files" ;;
    *) CI_TIER="$1" bash scripts/ci-paths.sh --files "$BF/files" ;;
  esac | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
bhas() { [[ " $(bplan "$@") " == *" burn_in "* ]]; }
check "ci-paths fast: a changed spec asks for its burn-in" bhas fast "$FS/small.spec.ts"
check "ci-paths fast: a changed spec beside a dashboard page still does" bhas fast "$FS/small.spec.ts" web/dashboard/src/components/MachineView.tsx
check "ci-paths fast: a changed spec beside CI's own paths: everything, and its burn-in" \
  bash -c '[[ " $1 " == *" full "* && " $1 " == *" burn_in "* ]]' _ "$(bplan fast "$FS/small.spec.ts" .github/workflows/gate.yml)"
check "ci-paths full (the full-ci label, with its paths): the burn-in too" bhas full "$FS/small.spec.ts"
check "ci-paths fast: a deleted spec asks for no burn-in" not bhas fast "$FS/gone.spec.ts"
check "ci-paths fast: a lib alone asks for no burn-in" not bhas fast "$FL/rt.ts"
check "ci-paths fast: the fakes ask for no burn-in" not bhas fast web/tests-runtime/fakecp/server.mjs
check "ci-paths queue: no burn-in in the queue" not bhas queue "$FS/small.spec.ts"
check "ci-paths: CI_FULL with no paths (a push, the schedule): no burn-in" \
  bash -c '! CI_FULL=1 bash scripts/ci-paths.sh | grep -qx burn_in=true'
check "ci-paths: every plan prints burn_in" bash -c 'printf "docs/x.md\n" >"$1/files"; for t in fast queue; do CI_TIER=$t bash scripts/ci-paths.sh --files "$1/files" | grep -qx burn_in=false || exit 1; done' _ "$BF"

# scripts/burn-in.sh --plan: the specs and the size.
bip() { printf '%s\n' "$@" >"$BF/files"; bash scripts/burn-in.sh --plan --files "$BF/files"; }
check "burn-in --plan: a small spec, ten repeats on one machine an engine" \
  test "$(bip "$FS/small.spec.ts" docs/x.md | paste -sd' ')" = "specs=specs/small.spec.ts repeat=10 jobs=1 shards=[1]"
# 60 tests: 480 s a repeat, nine repeats fill six machines of 720 s.
check "burn-in --plan: a big spec, fewer repeats on six machines" \
  test "$(bip "$FS/big.spec.ts" | paste -sd' ')" = "specs=specs/big.spec.ts repeat=9 jobs=6 shards=[1,2,3,4,5,6]"
for i in $(seq 1 12); do cp "$FS/big.spec.ts" "$FS/big$i.spec.ts"; done
check "burn-in --plan: many specs, never fewer than three repeats nor more than six machines" \
  bash -c 'o="$(printf "%s\n" "$1"/big*.spec.ts >"$2/files"; bash scripts/burn-in.sh --plan --files "$2/files")" && grep -qx repeat=3 <<<"$o" && grep -qx jobs=6 <<<"$o"' _ "$FS" "$BF"
rm -f "$FS"/big[0-9]*.spec.ts
check "burn-in --plan: no spec in the tree: exit 3" bash -c 'printf "%s\n" "$1/gone.spec.ts" >"$2/files"; bash scripts/burn-in.sh --plan --files "$2/files" >/dev/null 2>&1; [ $? = 3 ]' _ "$FS" "$BF"
check "burn-in: a spec not in the tree is refused" bash -c 'bash scripts/burn-in.sh specs/gone.spec.ts 2>/dev/null; [ $? = 2 ]'
check "burn-in: a path outside the specs is refused" bash -c 'bash scripts/burn-in.sh ../../../etc/passwd 2>/dev/null; [ $? = 2 ]'
check "burn-in: an unknown engine is refused" bash -c 'bash scripts/burn-in.sh --project edge specs/small.spec.ts 2>/dev/null; [ $? = 2 ]'
check "burn-in: no spec named is refused" bash -c 'bash scripts/burn-in.sh 2>/dev/null; [ $? = 2 ]'

# scripts/gate.sh: the burn-in in its plan, with the specs.
printf '%s\n' "$FS/small.spec.ts" >"$BF/gate-files"
check "gate --dry-run: a changed spec: the burn-in, named" \
  bash -c 'o="$(bash scripts/gate.sh --dry-run --files "$1")" && grep -q "^==> gate (fast tier): .*burn_in" <<<"$o" && grep -qx "==> burn-in: specs/small.spec.ts, each test x10 on chromium, webkit and firefox, no retry" <<<"$o"' _ "$BF/gate-files"
printf 'docs/x.md\n' >"$BF/gate-docs"
check "gate --dry-run: no spec changed: no burn-in" bash -c '! bash scripts/gate.sh --dry-run --files "$1" | grep -q burn' _ "$BF/gate-docs"

# ---- gate.yml: every job but the plan's own is in the verdict ----
# A job the verdict does not name could fail and leave the gate green; one
# missing from its needs would not even be waited for.
verdict_whole() { # gate.yml
  local y="$1" jobs needs loop outs j k
  jobs="$(sed -n '/^jobs:$/,$p' "$y" | sed -nE 's/^  ([a-z0-9-]+):$/\1/p' | grep -vxE 'plan|gate|license-headers' | sort)"
  needs="$(sed -n '/^  gate:$/,$p' "$y" | sed -nE 's/^    needs: \[(.*)\]$/\1/p' | tr -d ' ' | tr ',' '\n' | grep -vxE 'plan|license-headers' | sort)"
  loop="$(sed -n '/^  gate:$/,$p' "$y" | sed -n '/for p in/,/; do$/p' | tr -d ';' | tr -s ' \\\n' '\n' | grep ':' | sort)"
  outs="$(sed -n '/^  plan:$/,/^    steps:$/p' "$y" | sed -nE 's/^      ([a-z0-9_]+): .*/\1/p')"
  [ -n "$jobs" ] && [ "$jobs" = "$needs" ] || { echo "gate.yml: jobs and the verdict's needs differ" >&2; return 1; }
  [ "$jobs" = "$(cut -d: -f1 <<<"$loop" | sort)" ] || { echo "gate.yml: jobs and the verdict's loop differ" >&2; return 1; }
  while IFS=: read -r j k; do
    grep -qx "$k" <<<"$outs" || { echo "gate.yml: the plan has no output $k" >&2; return 1; }
    sed -n "/^  $j:\$/,/^  [a-z]/p" "$y" | grep -qxF "    if: needs.plan.outputs.$k == 'true'" || { echo "gate.yml: $j does not run on $k" >&2; return 1; }
  done <<<"$loop"
}
check "gate.yml: every job is in the verdict's needs and loop, on its own plan key" verdict_whole .github/workflows/gate.yml
GV=/tmp/gv
mkdir -p "$GV"
vplant() { sed "$2" .github/workflows/gate.yml >"$GV/$1.yml"; cmp -s .github/workflows/gate.yml "$GV/$1.yml" && return 1; ! verdict_whole "$GV/$1.yml" 2>/dev/null; }
check "gate.yml guard: burn-in out of the verdict's loop fails" vplant loop 's/ burn-in:burn_in; do$/; do/'
check "gate.yml guard: burn-in out of the verdict's needs fails" vplant needs 's/, burn-in\]$/]/'
check "gate.yml guard: burn-in on another key fails" vplant key "s/^    if: needs.plan.outputs.burn_in == 'true'/    if: needs.plan.outputs.runtime == 'true'/"
check "gate.yml guard: the plan's burn_in output dropped fails" vplant out '/^      burn_in: /d'

# ---- the new workflows: read-only, pinned, outside every gate ----
FW=.github/workflows/flake-watch.yml BW=.github/workflows/burn-in.yml
pinned() { ! grep -E '^\s*(- )?uses: ' "$1" | grep -vE 'uses: (\./\.github/workflows/[a-z-]+\.yml|[a-z-]+/[a-z-]+@[0-9a-f]{40} # v[0-9.]+)$' | grep -q .; }
for f in "$FW" "$BW"; do
  check "$f: every action pinned by its full sha" pinned "$f"
  check "$f: contents: read, and no other permission" \
    bash -c '[ "$(sed -n "/^permissions:\$/,/^[a-z]/p" "$1" | grep -c "^  ")" = 1 ] && grep -qx "  contents: read" "$1" && ! grep -qE "^ +(issues|pull-requests|actions|checks|statuses|id-token): write|write-all" "$1"' _ "$f"
  check "$f: no continue-on-error" not grep -q continue-on-error "$f"
done
check "flake-watch.yml: the schedule and a manual run, nothing else" \
  bash -c '[ "$(sed -n "/^on:\$/,/^[a-z]/p" "$1" | grep -E "^  [a-z_]+:" | tr -d " " | paste -sd" ")" = "schedule: workflow_dispatch:" ]' _ "$FW"
check "burn-in.yml: called by the gate, nothing else" \
  bash -c '[ "$(sed -n "/^on:\$/,/^[a-z]/p" "$1" | grep -E "^  [a-z_]+:" | tr -d " ")" = "workflow_call:" ]' _ "$BW"
check "flake-watch.yml: in no full-green or deploy table, and gate.yml calls it nowhere" \
  bash -c '! grep -q flake-watch scripts/ci-full-green.sh deploy/bin/lem-green .github/workflows/gate.yml .github/workflows/release-check.yml'

# ---- scripts/flake-report.sh: one report from many runs ----
# Two runs of one spec on WebKit and one on Chromium, with a describe: a
# flake, a steady failure, a skipped test, a clean one.
fr_run() { # engine, then the statuses of tests a, b, c, d
  cat <<EOF
{"suites":[{"title":"x.spec.ts","specs":[
  {"title":"a","tests":[{"projectName":"$1","status":"$2"}]},
  {"title":"b","tests":[{"projectName":"$1","status":"$3"}]}],
  "suites":[{"title":"group","specs":[
    {"title":"c","tests":[{"projectName":"$1","status":"$4"}]},
    {"title":"d | e","tests":[{"projectName":"$1","status":"$5"}]}]}]}]}
EOF
}
fr_run webkit flaky expected skipped unexpected >"$BF/r1.json"
fr_run webkit expected expected skipped unexpected >"$BF/r2.json"
fr_run chromium expected expected expected expected >"$BF/r3.json"
bash scripts/flake-report.sh --title T --json "$BF/rows.json" "$BF/r1.json" "$BF/r2.json" "$BF/r3.json" >"$BF/md"
check "flake-report: a flake or a failure exits 1" test "$?" = 1
check "flake-report: the rows, by failures: the steady failure, then the flake" \
  test "$(jq -c '.' "$BF/rows.json")" = '[{"test":"x.spec.ts › group › d | e","engine":"webkit","runs":2,"passed_on_retry":0,"failed":2,"failures":2},{"test":"x.spec.ts › a","engine":"webkit","runs":2,"passed_on_retry":1,"failed":0,"failures":1}]'
check "flake-report: the table names each, failures out of runs" \
  bash -c 'grep -qxF "| x.spec.ts › a | webkit | 1 / 2 | 1 | 0 |" "$1" && grep -qxF "| x.spec.ts › group › d \\| e | webkit | 2 / 2 | 0 | 2 |" "$1"' _ "$BF/md"
check "flake-report: the runs counted, skips left out" grep -q '^8 tests and engines, 10 runs in 3 report(s)\.$' "$BF/md"
check "flake-report: clean runs exit 0" bash scripts/flake-report.sh "$BF/r3.json"
check "flake-report: no report named exits 2" bash -c 'bash scripts/flake-report.sh 2>/dev/null; [ $? = 2 ]'
echo '{"not":"a report"}' >"$BF/bad.json"
check "flake-report: a file that is not a report exits 2, not a clean list" bash -c 'bash scripts/flake-report.sh "$1" "$2" >/dev/null 2>&1; [ $? = 2 ]' _ "$BF/r3.json" "$BF/bad.json"
rm -rf web/tests-runtime
