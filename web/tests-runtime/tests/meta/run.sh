#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The retry guard's test (lib/retry-reporter.ts; e2e/README.md, "Short and
# full runs"). Run by web/tests-runtime/images/Dockerfile as the Playwright
# image is built, so every build of the runtime harness checks it; a few
# seconds, no browser, no network. A planted flake, failing its first
# attempt and passing its retry, fails the run and is named, unless
# LEM_RETRIED_PASS is exactly `report` (the merge queue, main's push runs),
# where it is named and recorded and the run passes; a test that fails every
# attempt fails the run either way; a test that passes on its first attempt
# passes and is not named.
# e2e/tests/lib/retry-reporter.ts is the same file (ci.yml checks).
# ---------------------------------------------------------------------------

set -u
cd "$(dirname "$0")/.."
bad=0
no() { echo "retry-guard: FAIL: $*" >&2; bad=1; }

# The switch comes only from each run's own line: none from the build.
unset LEM_RETRIED_PASS
run() { # grep, then the switch's value for this run (unset if none)
  rm -rf results
  if [ "$#" -gt 1 ]; then
    out="$(LEM_RETRIED_PASS="$2" pnpm exec playwright test -c meta/playwright.config.ts -g "$1" 2>&1)"
  else
    out="$(pnpm exec playwright test -c meta/playwright.config.ts -g "$1" 2>&1)"
  fi
  rc=$?
  printf '%s\n' "$out" | sed "s/^/  [$1 ${2-unset}] /"
}
named() { # the flake is named in the output and both records
  printf '%s\n' "$out" | grep -q '1 flaky' || no "$1: the plant did not pass on its retry (the run failed for another reason)"
  printf '%s\n' "$out" | grep -q '^PASSED ONLY ON RETRY: .*plant: flake' || no "$1: the flake is not named PASSED ONLY ON RETRY"
  grep -q '^PASSED ONLY ON RETRY: .*plant: flake' results/retried.txt 2>/dev/null || no "$1: results/retried.txt does not name the flake"
  tr -d ' \n' <results/retried.json 2>/dev/null |
    grep -qE '^\[\{"test":"plant.spec.ts›plant:flake","engine":"","runs":1,"passed_on_retry":1,"failed":0,"failures":1,"first_error":"Error:thefirstattemptfails.*Received:0.*","kept":\["retried/1/evidence[^"]*\.txt".*\]\}\]$' ||
    no "$1: results/retried.json is not the flake's row, with what the first attempt failed with"
  [ "$(cat results/retried/1/evidence*.txt 2>/dev/null)" = 'attempt 0' ] || no "$1: the first attempt's files are not in results/retried/1"
}

# Strict: unset, empty, or any value but exactly `report`.
for v in unset '' Report 'report ' true 1 strict; do
  if [ "$v" = unset ]; then run 'plant: flake'; else run 'plant: flake' "$v"; fi
  [ "$rc" != 0 ] || no "LEM_RETRIED_PASS=$v: a test that passed only on its retry passed the run (exit 0)"
  named "LEM_RETRIED_PASS=$v"
done

# The queue and main: named and recorded, and the run passes.
run 'plant: flake' report
[ "$rc" = 0 ] || no "LEM_RETRIED_PASS=report: a test that passed on its retry failed the run (exit $rc)"
named "LEM_RETRIED_PASS=report"
printf '%s\n' "$out" | grep -q 'reported, the run does not fail for it' || no "LEM_RETRIED_PASS=report: the output does not say the flake is reported"

# A test that fails every attempt fails the run under either rule.
for v in unset report; do
  if [ "$v" = unset ]; then run 'plant: broken'; else run 'plant: broken' "$v"; fi
  [ "$rc" != 0 ] || no "LEM_RETRIED_PASS=$v: a test that failed every attempt passed the run"
  printf '%s\n' "$out" | grep -q '1 failed' || no "LEM_RETRIED_PASS=$v: the broken plant did not fail as planted"
done
run 'plant: (flake|broken)' report
[ "$rc" != 0 ] || no "LEM_RETRIED_PASS=report: a flake beside a test that failed every attempt passed the run"

run 'plant: steady'
[ "$rc" = 0 ] || no "a test that passed on its first attempt failed the run (exit $rc)"
printf '%s\n' "$out" | grep -q '^PASSED ONLY ON RETRY:' && no "a test that passed on its first attempt is named PASSED ONLY ON RETRY"
[ ! -e results/retried.txt ] && [ ! -e results/retried.json ] && [ ! -e results/retried ] || no "a record written for a run with no retry"

# A navigation asked for again: recorded and named, and under neither rule does the run fail for it.
for v in unset report; do
  if [ "$v" = unset ]; then run 'plant: navigation'; else run 'plant: navigation' "$v"; fi
  [ "$rc" = 0 ] || no "LEM_RETRIED_PASS=$v: a navigation asked for again failed the run (exit $rc)"
  printf '%s\n' "$out" | grep -q '^NAVIGATION ASKED AGAIN: .*plant: navigation (answered, never committed)' || no "LEM_RETRIED_PASS=$v: the navigation asked for again is not named"
  [ ! -e results/retried.txt ] || no "LEM_RETRIED_PASS=$v: a navigation asked for again is in retried.txt"
  tr -d ' \n' <results/retried.json 2>/dev/null |
    grep -qF '[{"test":"plant.spec.ts›plant:navigation","engine":"","runs":1,"passed_on_retry":0,"failed":0,"failures":0,"first_error":"answered,nevercommitted","kept":[]}]' ||
    no "LEM_RETRIED_PASS=$v: results/retried.json is not the navigation's row"
done

# Nothing of this run may reach a real run's results (the job summary).
run 'plant: not settled'
[ "$rc" != 0 ] || no "a page that logged NotSettled passed (lib/fixtures.ts does not watch the console)"
printf '%s\n' "$out" | grep -q 'normalise did not settle' || no "the NotSettled plant failed for another reason"

run 'plant: another console error'
[ "$rc" = 0 ] || no "a console error other than NotSettled failed the test (exit $rc)"

rm -rf results
[ "$bad" = 0 ] && echo "retry-guard: ok (a pass only on retry fails the run and is named, and with LEM_RETRIED_PASS=report alone is named and recorded, with its first attempt's error and files; a steady failure fails; a steady pass passes; NotSettled in a page fails its test)"
exit "$bad"
