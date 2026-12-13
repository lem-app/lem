#!/bin/sh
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
# The retry guard's test (lib/retry-reporter.ts; e2e/README.md, "Short and
# full runs"). Run by web/tests-runtime/images/Dockerfile as the Playwright
# image is built, so every build of the runtime harness checks it; a few
# seconds, no browser, no network. A planted flake, failing its first
# attempt and passing its retry, fails the run and is named; a test that
# passes on its first attempt passes and is not named.
# e2e/tests/lib/retry-reporter.ts is the same file (ci.yml checks).
# ---------------------------------------------------------------------------

set -u
cd "$(dirname "$0")/.."
bad=0
no() { echo "retry-guard: FAIL: $*" >&2; bad=1; }

run() {
  rm -rf results
  out="$(pnpm exec playwright test -c meta/playwright.config.ts -g "$1" 2>&1)"
  rc=$?
  printf '%s\n' "$out" | sed "s/^/  [$1] /"
}

run 'plant: flake'
[ "$rc" != 0 ] || no "a test that passed only on its retry passed the run (exit 0)"
printf '%s\n' "$out" | grep -q '1 flaky' || no "the plant did not pass on its retry (the run failed for another reason)"
printf '%s\n' "$out" | grep -q '^PASSED ONLY ON RETRY: .*plant: flake' || no "the flake is not named PASSED ONLY ON RETRY"
grep -q '^PASSED ONLY ON RETRY: .*plant: flake' results/retried.txt 2>/dev/null || no "results/retried.txt does not name the flake"

run 'plant: steady'
[ "$rc" = 0 ] || no "a test that passed on its first attempt failed the run (exit $rc)"
printf '%s\n' "$out" | grep -q '^PASSED ONLY ON RETRY:' && no "a test that passed on its first attempt is named PASSED ONLY ON RETRY"
[ ! -e results/retried.txt ] || no "results/retried.txt written for a run with no retry"

# Nothing of this run may reach a real run's results (the job summary).
run 'plant: not settled'
[ "$rc" != 0 ] || no "a page that logged NotSettled passed (lib/fixtures.ts does not watch the console)"
printf '%s\n' "$out" | grep -q 'normalise did not settle' || no "the NotSettled plant failed for another reason"

run 'plant: another console error'
[ "$rc" = 0 ] || no "a console error other than NotSettled failed the test (exit $rc)"

rm -rf results
[ "$bad" = 0 ] && echo "retry-guard: ok (a pass only on retry fails the run and is named; a steady pass passes; NotSettled in a page fails its test)"
exit "$bad"
