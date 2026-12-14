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
# Harness tests, section 28: retried-pass.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 28. a pass only on retry: reported in the queue and on main, else fatal ----
# The reporter's own behaviour under the switch is tested where Playwright
# is, as the runtime image is built (web/tests-runtime/tests/meta/run.sh);
# here: who may turn the switch on.

# scripts/retried-pass.sh, for every event: `report` only in the queue (as
# the gate says) and on a push to main.
rp() { # script, EVENT, REF, then GIVEN if given: the value it prints
  if [ "$#" -gt 3 ]; then
    EVENT="$2" REF="$3" GIVEN="$4" bash "$1" 2>/dev/null
  else
    env -u GIVEN EVENT="$2" REF="$3" bash "$1" 2>/dev/null
  fi
}
rule_ok() { # script
  local s="$1" e r g want got
  while IFS='|' read -r e r g want; do
    if [ "$g" = '-' ]; then got="$(rp "$s" "$e" "$r")"; else got="$(rp "$s" "$e" "$r" "$g")"; fi
    [ "$got" = "retried_pass=$want" ] || { echo "retried-pass.sh: $e $r ${g/#-/(no GIVEN)}: '$got', not $want" >&2; return 1; }
  done <<'EOF'
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|-|report
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|report|report
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|strict|strict
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc||strict
merge_group|refs/heads/gh-readonly-queue/main/pr-1-abc|Report|strict
push|refs/heads/main|-|report
push|refs/heads/main||report
push|refs/heads/main|strict|report
pull_request|refs/pull/1/merge|-|strict
pull_request|refs/pull/1/merge|report|strict
pull_request|refs/heads/main|report|strict
pull_request_target|refs/heads/main|-|strict
schedule|refs/heads/main|-|strict
schedule|refs/heads/main||strict
workflow_dispatch|refs/heads/main|-|strict
workflow_dispatch|refs/heads/main|report|strict
workflow_call|refs/heads/main|report|strict
push|refs/heads/feature|-|strict
push|refs/heads/main-x|-|strict
push|refs/heads/release/main|-|strict
push|refs/tags/main|-|strict
push|refs/tags/v1.2.3|-|strict
push||-|strict
|refs/heads/main|-|strict
||-|strict
EOF
}
check "retried-pass.sh: report only in the queue and on a push to main, strict for every other event" rule_ok scripts/retried-pass.sh
RQ=/tmp/rq
mkdir -p "$RQ"
rplant() { sed "$2" scripts/retried-pass.sh >"$RQ/$1.sh"; cmp -s scripts/retried-pass.sh "$RQ/$1.sh" && return 1; ! rule_ok "$RQ/$1.sh" 2>/dev/null; }
check "retried-pass.sh guard: on for pull_request fails" rplant pr 's/^  push:refs\/heads\/main) v=report ;;$/&\n  pull_request:*) v=report ;;/'
check "retried-pass.sh guard: on for the schedule fails" rplant schedule 's/^  push:refs\/heads\/main) v=report ;;$/&\n  schedule:*) v=report ;;/'
check "retried-pass.sh guard: on for workflow_dispatch fails" rplant dispatch 's/^  push:refs\/heads\/main) v=report ;;$/&\n  workflow_dispatch:*) v=report ;;/'
check "retried-pass.sh guard: on for a push to any branch fails" rplant branch 's/^  push:refs\/heads\/main) /  push:refs\/heads\/*) /'
check "retried-pass.sh guard: on for a push of a tag fails" rplant tag 's/^  push:refs\/heads\/main) /  push:refs\/heads\/main | push:refs\/tags\/*) /'
check "retried-pass.sh guard: on for every push fails" rplant push 's/^  push:refs\/heads\/main) /  push:*) /'
check "retried-pass.sh guard: on unconditionally fails" rplant always 's/^v=strict$/v=report/'
check "retried-pass.sh guard: the gate's word ignored in the queue fails" rplant given 's/if \[ -z "${GIVEN+set}" \] || \[ "$GIVEN" = report \]; then v=report; fi/v=report/'
check "retried-pass.sh guard: an empty word from the gate read as a yes fails" rplant empty 's/\[ -z "${GIVEN+set}" \]/[ -z "${GIVEN:-}" ]/'

# The workflows: the switch is the step's word, from the script, in three
# workflows; nothing else sets it, nor the inputs that carry it.
wiring_ok() { # the workflows directory
  local d="$1" f n
  for f in "$d"/*.yml; do
    case "$(basename "$f")" in gate.yml | e2e.yml | runtime-e2e.yml) ;;
      *) ! grep -qE 'LEM_RETRIED_PASS|retried_pass|run: .*retried-pass\.sh' "$f" || { echo "$f: names the switch" >&2; return 1; } ;;
    esac
  done
  for f in gate.yml e2e.yml runtime-e2e.yml; do
    f="$d/$f"
    # One step decides, from the event and the ref, with the script.
    [ "$(grep -c 'run: .*retried-pass\.sh' "$f")" = 1 ] && [ "$(grep -cx '        id: retried' "$f")" = 1 ] || { echo "$f: not one step running retried-pass.sh" >&2; return 1; }
    awk '/^        id: retried$/ {p = 1} p {print} p && /^        run: / {exit}' "$f" >"$RQ/step"
    grep -qxF '          EVENT: ${{ github.event_name }}' "$RQ/step" && grep -qxF '          REF: ${{ github.ref }}' "$RQ/step" &&
      grep -qxF '        run: scripts/retried-pass.sh | tee -a "$GITHUB_OUTPUT"' "$RQ/step" || { echo "$f: the step does not run the script on the event and ref" >&2; return 1; }
    [ "$(grep -cE '^          [A-Z_]+: ' "$RQ/step")" = "$([ "${f##*/}" = gate.yml ] && echo 2 || echo 3)" ] || { echo "$f: the step has other variables" >&2; return 1; }
    # Every value of the switch is the step's output (gate.yml: the plan's).
    n="$(grep -c 'LEM_RETRIED_PASS: ' "$f")"
    [ "$n" -gt 0 ] || { echo "$f: the switch never reaches a suite" >&2; return 1; }
    if [ "${f##*/}" = gate.yml ]; then
      [ "$(grep -cxF '          LEM_RETRIED_PASS: ${{ needs.plan.outputs.retried_pass }}' "$f")" = "$n" ] || { echo "$f: the switch set from elsewhere than the plan" >&2; return 1; }
      [ "$(grep -cE '^ +retried_pass: ' "$f")" = 3 ] &&
        grep -qxF '      retried_pass: ${{ steps.retried.outputs.retried_pass }}' "$f" &&
        [ "$(grep -cxF '      retried_pass: ${{ needs.plan.outputs.retried_pass }}' "$f")" = 2 ] || { echo "$f: retried_pass not the plan's, or not passed to e2e and runtime-full" >&2; return 1; }
      ! grep -q '^          GIVEN:' "$RQ/step" || { echo "$f: the plan takes a word from elsewhere" >&2; return 1; }
    else
      [ "$(grep -cxF '          LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}' "$f")" = "$n" ] || { echo "$f: the switch set from elsewhere than its step" >&2; return 1; }
      grep -qxF '          GIVEN: ${{ inputs.retried_pass }}' "$RQ/step" || { echo "$f: the step does not take the gate's word" >&2; return 1; }
      # The input: under workflow_call alone, strict unless given.
      [ "$(grep -cE '^ +retried_pass:' "$f")" = 1 ] &&
        sed -n '/^  workflow_call:$/,/^[a-z]/p' "$f" | grep -A3 -E '^      retried_pass:$' | grep -qxF '        default: strict' || { echo "$f: the input is not workflow_call's with default strict" >&2; return 1; }
    fi
    # Only the decided value counts as on: the steps' tests are exact.
    ! grep -E "retried_pass (==|!=) " "$f" | grep -vqE "retried_pass == 'report'" || { echo "$f: a test of the switch other than == 'report'" >&2; return 1; }
  done
}
check "workflows: the switch decided by retried-pass.sh alone, in gate.yml, e2e.yml and runtime-e2e.yml, passed down with a strict default" wiring_ok .github/workflows
WQ=/tmp/wq
wplant() { # name, file, sed
  rm -rf "$WQ" && cp -r .github/workflows "$WQ"
  sed "$3" ".github/workflows/$2" >"$WQ/$2"
  cmp -s ".github/workflows/$2" "$WQ/$2" && return 1
  ! wiring_ok "$WQ" 2>/dev/null
}
check "wiring guard: the gate's plan on for every event fails" wplant gate_always gate.yml "s/^          EVENT: \${{ github.event_name }}\$/          EVENT: merge_group/"
check "wiring guard: the gate's plan on for pull_request fails" wplant gate_pr gate.yml "s/^          EVENT: \${{ github.event_name }}\$/          EVENT: \${{ github.event_name == 'pull_request' \&\& 'merge_group' || github.event_name }}/"
check "wiring guard: the gate's plan on for a push fails" wplant gate_push gate.yml "s/^          REF: \${{ github.ref }}\$/          REF: refs\/heads\/main/"
check "wiring guard: a gate job's switch set to report fails" wplant gate_job gate.yml "0,/^          LEM_RETRIED_PASS: .*/s//          LEM_RETRIED_PASS: report/"
check "wiring guard: report passed to a suite by the gate fails" wplant gate_with gate.yml "0,/^      retried_pass: \${{ needs.plan.outputs.retried_pass }}\$/s//      retried_pass: report/"
check "wiring guard: the plan's output not the step's fails" wplant gate_out gate.yml "s/^      retried_pass: \${{ steps.retried.outputs.retried_pass }}\$/      retried_pass: report/"
check "wiring guard: a suite's input defaulting to report fails" wplant default e2e.yml '/^      retried_pass:$/,/default:/s/default: strict/default: report/'
check "wiring guard: a suite's step ignoring the gate's word fails" wplant given runtime-e2e.yml '/^          GIVEN: /d'
check "wiring guard: a suite's switch set unconditionally fails" wplant suite_job runtime-e2e.yml "0,/^          LEM_RETRIED_PASS: .*/s//          LEM_RETRIED_PASS: report/"
check "wiring guard: a suite's step on for a push to any branch fails" wplant suite_ref e2e.yml "s/^          REF: \${{ github.ref }}\$/          REF: refs\/heads\/main/"
check "wiring guard: the switch on in the burn-in fails" wplant burn burn-in.yml 's/^          ENGINE: \(.*\)$/          ENGINE: \1\n          LEM_RETRIED_PASS: report/'
check "wiring guard: the switch on in flake-watch's runs fails" wplant watch flake-watch.yml 's/^          RT_ALL_ENGINES: "1"$/&\n          LEM_RETRIED_PASS: report/'
check "wiring guard: a dispatch input that carries the word fails" wplant dispatch runtime-e2e.yml 's/^  workflow_dispatch:$/&\n    inputs:\n      retried_pass:\n        type: string/'
check "wiring guard: a job reporting on a word other than exactly report fails" wplant ne gate.yml "s/if: always() \&\& needs.plan.outputs.retried_pass == 'report'/if: always() \&\& needs.plan.outputs.retried_pass != 'strict'/"

# The reporter: both copies the same file, reading the switch exactly.
RR=/work/reporters
check "retry-reporter.ts: the two copies are identical" cmp -s "$RR/tests-runtime.ts" "$RR/e2e.ts"
printf '// a drift\n' | cat "$RR/e2e.ts" - >"$RQ/e2e-drift.ts"
check "retry-reporter.ts guard: a drifted copy fails the comparison" not cmp -s "$RR/tests-runtime.ts" "$RQ/e2e-drift.ts"
reporter_switch() { # the reporter
  [ "$(grep -c 'LEM_RETRIED_PASS' "$1")" -ge 1 ] &&
    [ "$(grep -c 'process\.env\.LEM_RETRIED_PASS' "$1")" = 1 ] &&
    grep -qxF "const REPORT_ONLY = process.env.LEM_RETRIED_PASS === 'report';" "$1" &&
    grep -qxF "    return REPORT_ONLY ? undefined : { status: 'failed' };" "$1"
}
check "retry-reporter.ts: on only for exactly report, read in one place" reporter_switch "$RR/tests-runtime.ts"
sed "s/process.env.LEM_RETRIED_PASS === 'report'/!!process.env.LEM_RETRIED_PASS/" "$RR/tests-runtime.ts" >"$RQ/loose.ts"
check "retry-reporter.ts guard: any non-empty value read as on fails" not reporter_switch "$RQ/loose.ts"

# scripts/retried-report.sh: the queue's and main's records, one list.
RD=/tmp/rd
rm -rf "$RD" && mkdir -p "$RD/runs/101/retried-tests-runtime-webkit-1-1/playwright" "$RD/runs/101/retried-tests-e2e-3-1/chromium_1/playwright-browsers" "$RD/runs/202/retried-tests-e2e-smoke-1" "$RD/empty"
row() { printf '{"test":"%s","engine":"%s","runs":1,"passed_on_retry":1,"failed":0,"failures":1}' "$1" "$2"; }
echo "[$(row 'specs/a.spec.ts › a' webkit),$(row 'specs/b.spec.ts › g › b | c' webkit)]" >"$RD/runs/101/retried-tests-runtime-webkit-1-1/playwright/retried.json"
echo "[$(row 'specs/x.spec.ts › x' chromium)]" >"$RD/runs/101/retried-tests-e2e-3-1/chromium_1/playwright-browsers/retried.json"
echo "[$(row 'specs/a.spec.ts › a' webkit)]" >"$RD/runs/202/retried-tests-e2e-smoke-1/retried.json"
bash scripts/retried-report.sh --title T --json "$RD/rows.json" "$RD/runs" >"$RD/md"
check "retried-report: a retried test listed exits 1" test "$?" = 1
check "retried-report: the rows, summed by test and engine, with their runs" \
  test "$(jq -c '.' "$RD/rows.json")" = '[{"test":"specs/a.spec.ts › a","engine":"webkit","runs":2,"passed_on_retry":2,"failed":0,"failures":2,"run_ids":["101","202"]},{"test":"specs/x.spec.ts › x","engine":"chromium","runs":1,"passed_on_retry":1,"failed":0,"failures":1,"run_ids":["101"]},{"test":"specs/b.spec.ts › g › b | c","engine":"webkit","runs":1,"passed_on_retry":1,"failed":0,"failures":1,"run_ids":["101"]}]'
check "retried-report: the table names each, with its runs" \
  bash -c 'grep -qxF "| specs/a.spec.ts › a | webkit | 2 | 101 202 |" "$1" && grep -qxF "| specs/b.spec.ts › g › b \\| c | webkit | 1 | 101 |" "$1"' _ "$RD/md"
check "retried-report: no record exits 0" bash scripts/retried-report.sh "$RD/empty"
check "retried-report: no directory named exits 2" bash -c 'bash scripts/retried-report.sh 2>/dev/null; [ $? = 2 ]'
mkdir -p "$RD/bad/303/x" && echo '{"not":"a record"}' >"$RD/bad/303/x/retried.json"
check "retried-report: a record that is not one exits 2, not an empty list" bash -c 'bash scripts/retried-report.sh "$1" >/dev/null 2>&1; [ $? = 2 ]' _ "$RD/bad"

# flake-watch.yml reads them with actions: read, nothing more, and lists
# the Gate's queue runs and the suites' pushes to main.
FW=.github/workflows/flake-watch.yml
watch_perms() {
  [ "$(sed -n '/^  report:$/,/^    steps:$/p' "$1" | sed -n '/^    permissions:$/,/^    [a-z]/p' | grep -E '^      [a-z-]+: ' | sed 's/^ *//' | sort | paste -sd' ')" = "actions: read contents: read" ] &&
    [ "$(grep -cE '^ +actions: ' "$1")" = 1 ]
}
check "flake-watch.yml: the report job alone has actions: read, and nothing more" watch_perms "$FW"
check "flake-watch.yml: it lists the Gate's merge_group runs and the suites' pushes to main" \
  bash -c 'grep -qF "runs gate.yml merge_group" "$1" && grep -qF "runs runtime-e2e.yml push main" "$1" && grep -qF "runs e2e.yml push main" "$1" && grep -qF "scripts/retried-report.sh" "$1"' _ "$FW"
sed 's/^      actions: read$/      actions: write/' "$FW" >"$RQ/fw.yml"
check "flake-watch.yml guard: actions: write fails" not watch_perms "$RQ/fw.yml"
rm -rf "$RQ" "$WQ" "$RD"
