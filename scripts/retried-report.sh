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
# The tests that passed only on their retry in the runs where that is
# reported, not fatal (the merge queue, main's push runs;
# scripts/retried-pass.sh): one list from their records.
#
#   scripts/retried-report.sh [--title <t>] [--json <file>] <dir>
#
# <dir> holds one directory a run, named by the run's id, with the
# retried.json files (retry-reporter.ts) its jobs uploaded, at any depth.
# The rows, one a test and engine, are scripts/flake-report.sh's
# (test, engine, runs, passed_on_retry, failed, failures), each count summed
# over the records, with the ids of the runs it was retried in (run_ids).
# Prints a Markdown table under the title; --json writes the rows. Exits 1
# if any test is listed, 0 if none, 2 if a record cannot be read. Runs where
# jq is (the CI runner, the harness tests' container).
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

title="Passed only on retry in the merge queue and on main" json=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --title) title="${2:?}"; shift 2 ;;
    --json) json="${2:?}"; shift 2 ;;
    --) shift; break ;;
    -*) echo "retried-report: unknown option $1 (--title, --json)" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ "$#" = 1 ] && [ -d "$1" ] || { echo "retried-report: name the directory of runs" >&2; exit 2; }
dir="$1"

rows='[]'
while IFS= read -r -d '' f; do
  run="${f#"$dir"/}" run="${run%%/*}"
  [[ "$run" =~ ^[0-9]+$ ]] || { echo "retried-report: $f is not under a run's id" >&2; exit 2; }
  jq -e 'type == "array" and all(.[]; (.test | type) == "string" and (.engine | type) == "string" and (.passed_on_retry | type) == "number")' "$f" >/dev/null 2>&1 ||
    { echo "retried-report: $f is not a retried-tests record" >&2; exit 2; }
  rows="$(jq -c --arg run "$run" --argjson acc "$rows" '$acc + map(. + {run: $run})' "$f")"
done < <(find "$dir" -name retried.json -type f -print0 | sort -z)

rows="$(jq -c 'group_by([.test, .engine])
  | map({test: .[0].test, engine: .[0].engine,
      runs: (map(.runs) | add), passed_on_retry: (map(.passed_on_retry) | add),
      failed: (map(.failed) | add), failures: (map(.failures) | add),
      run_ids: (map(.run) | unique)})
  | sort_by(-.failures, .engine, .test)' <<<"$rows")"
[ -z "$json" ] || jq '.' <<<"$rows" >"$json"

n="$(jq 'length' <<<"$rows")"
{
  echo "### $title"
  echo
  if [ "$n" = 0 ]; then
    echo "No test passed only on its retry there."
  else
    echo "| test | engine | passed only on retry | runs |"
    echo "| --- | --- | --- | --- |"
    jq -r '.[] | "| \(.test | gsub("\\|"; "\\|")) | \(.engine) | \(.passed_on_retry) | \(.run_ids | join(" ")) |"' <<<"$rows"
  fi
}
[ "$n" = 0 ]
