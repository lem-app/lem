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
# One report from many Playwright runs: every test that did not pass at its
# first attempt in each of them, by engine, out of how many runs.
#
#   scripts/flake-report.sh [--title <t>] [--json <file>] <results.json>...
#
# Each argument is a run's JSON report (the runtime suite's
# results/results.json; runtime-e2e.sh copies it to playwright/ and
# playwright-2/ in its output). A test repeated (--repeat-each, or the same
# spec in several runs) is one run each time; a retry is not a run. For each
# test and engine with a failure: runs, failures (first attempts that
# failed), passed_on_retry (of those, passed at the retry: a flake the gate
# fails on) and failed (no attempt passed). Prints a Markdown table (the job
# summary's) under the title; --json writes the rows as a JSON list, sorted,
# with every run's count (a test and engine with no failure is left out).
# Exits 1 if any test failed at its first attempt, 0 if none did, 2 if a
# report cannot be read. Runs where jq is (the CI runner, the harness tests'
# container).
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

title="Flaky and failing tests" json=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --title) title="${2:?}"; shift 2 ;;
    --json) json="${2:?}"; shift 2 ;;
    --) shift; break ;;
    -*) echo "flake-report: unknown option $1 (--title, --json)" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ "$#" -gt 0 ] || { echo "flake-report: name the results.json files" >&2; exit 2; }

# A test's name: the spec file, its describes and title, as the list
# reporter prints them. Its engine: the project.
# shellcheck disable=SC2016
prog='
def tests(p):
  (.specs[]? as $s | $s.tests[]? | {test: ((p + [$s.title]) | join(" › ")), engine: .projectName, status: .status}),
  (.suites[]? as $c | $c | tests(p + [$c.title]));
[.[] | .suites[]? as $f | $f | tests([$f.title])]
| group_by([.test, .engine])
| map({
    test: .[0].test,
    engine: .[0].engine,
    runs: (map(select(.status != "skipped")) | length),
    passed_on_retry: (map(select(.status == "flaky")) | length),
    failed: (map(select(.status == "unexpected")) | length)
  } | .failures = .passed_on_retry + .failed)
| {runs: (map(.runs) | add // 0), tests: length, rows: (map(select(.failures > 0)) | sort_by(-.failures, .engine, .test))}
'
for f in "$@"; do
  jq -e 'type == "object" and has("suites")' "$f" >/dev/null 2>&1 || { echo "flake-report: $f is not a Playwright JSON report" >&2; exit 2; }
done
report="$(jq -s "$prog" "$@")"
[ -z "$json" ] || jq '.rows' <<<"$report" >"$json"

rows="$(jq '.rows | length' <<<"$report")"
{
  echo "### $title"
  echo
  echo "$(jq -r '"\(.tests) tests and engines, \(.runs) runs"' <<<"$report") in $# report(s)."
  echo
  if [ "$rows" = 0 ]; then
    echo "Every run of every test passed at its first attempt."
  else
    echo "| test | engine | failures / runs | passed only on retry | failed |"
    echo "| --- | --- | --- | --- | --- |"
    # Pipes in a title would break the table's row.
    jq -r '.rows[] | "| \(.test | gsub("\\|"; "\\|")) | \(.engine) | \(.failures) / \(.runs) | \(.passed_on_retry) | \(.failed) |"' <<<"$report"
  fi
}
[ "$rows" = 0 ]
