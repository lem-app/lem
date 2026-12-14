#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tests that passed only on their retry where that is reported, not
# fatal, as one Markdown table from scripts/retried-collect.sh's records.
#
#   scripts/retried-report.sh [--title <t>] [--json <file>] <dir>
#
# Exits 1 if any test is listed, 0 if none, 2 if a record cannot be read.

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
