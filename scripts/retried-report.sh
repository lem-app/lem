#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tests that passed only on their retry where that is reported, not
# fatal, as one Markdown table from scripts/retried-collect.sh's records.
#
#   scripts/retried-report.sh [--title <t>] [--json <file>] [--told <file>] <dir>
#
# --told names the list (--json) of the report before this one. A test all of
# whose records are in it is listed apart and is no news: it may be fixed since,
# and if it is not, its next retried pass is a record not told of. A record is
# one attempt's: a run's second attempt is news again. --json holds
# them all. Under the news, what each first attempt failed with, and the
# artifact that has its trace.
#
# Exits 1 if any test is news, 0 if none, 2 if a record cannot be read.

set -euo pipefail
shopt -s inherit_errexit

title="Passed only on retry in the merge queue and on main" json="" told=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --title) title="${2:?}"; shift 2 ;;
    --json) json="${2:?}"; shift 2 ;;
    --told) told="${2:?}"; shift 2 ;;
    --) shift; break ;;
    -*) echo "retried-report: unknown option $1 (--title, --json, --told)" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ "$#" = 1 ] && [ -d "$1" ] || { echo "retried-report: name the directory of runs" >&2; exit 2; }
dir="$1"
before='[]'
if [ -n "$told" ]; then
  before="$(jq -c 'if type == "array" and all(.[]; (.test | type) == "string" and (.engine | type) == "string" and (.run_ids | type) == "array") then . else error("not a list") end' "$told" 2>/dev/null)" && [ -n "$before" ] ||
    { echo "retried-report: $told is not a list this script wrote" >&2; exit 2; }
fi

rows='[]'
while IFS= read -r -d '' f; do
  rel="${f#"$dir"/}" run="${rel%%/*}" record=""
  # <run id>/<the artifact's name, which ends in the attempt>/...
  [[ "$rel" =~ ^([0-9]+/[^/]+)/ ]] && record="${BASH_REMATCH[1]}"
  [ -n "$record" ] || { echo "retried-report: $f is not under a run's id and an artifact's name" >&2; exit 2; }
  jq -e 'type == "array" and all(.[]; (.test | type) == "string" and (.engine | type) == "string" and (.passed_on_retry | type) == "number")' "$f" >/dev/null 2>&1 ||
    { echo "retried-report: $f is not a retried-tests record" >&2; exit 2; }
  rows="$(jq -c --arg run "$run" --arg record "$record" --argjson acc "$rows" '$acc + map(. + {run: $run, record: $record})' "$f")"
done < <(find "$dir" -name retried.json -type f -print0 | sort -z)

rows="$(jq -c 'group_by([.test, .engine])
  | map({test: .[0].test, engine: .[0].engine,
      runs: (map(.runs) | add), passed_on_retry: (map(.passed_on_retry) | add),
      failed: (map(.failed) | add), failures: (map(.failures) | add),
      security: any(.[]; (.tags // []) | index("@security") != null),
      run_ids: (map(.run) | unique), records: (map(.record) | unique),
      first: map(select(.first_error | type == "string") | {record, error: .first_error, kept: ((.kept // []) | length)})})
  | sort_by(-.failures, .engine, .test)' <<<"$rows")"
[ -z "$json" ] || jq '.' <<<"$rows" >"$json"

split="$(jq -c --argjson before "$before" '
  map(. as $r | . + {news: (.records - [$before[] | select(.test == $r.test and .engine == $r.engine) | .records[]?] != [])})
  | {news: map(select(.news)), old: map(select(.news | not))}' <<<"$rows")"
table() { # news or old
  echo "| test | engine | passed only on retry | runs |"
  echo "| --- | --- | --- | --- |"
  jq -r --arg k "$1" '.[$k][] | "| \(.test | gsub("\\|"; "\\|")) | \(.engine) | \(.passed_on_retry) | \(.run_ids | join(" ")) |"' <<<"$split"
}
n="$(jq '.news | length' <<<"$split")" old="$(jq '.old | length' <<<"$split")"
{
  echo "### $title"
  echo
  if [ "$n" != 0 ]; then
    table news
    # In a code block without a backquote of its own: a page under test can put any text in an error.
    jq -r '.news[] | . as $r | .first[:3][] |
      "", "\($r.test | gsub("`"; "")) (\($r.engine)), first attempt, run \(.record | split("/")[0])\(if .kept > 0 then ", its trace in the artifact \(.record | split("/")[1] | sub("^retried-tests-"; "retried-traces-"))" else "" end):", "",
      "```text", (.error | gsub("`"; "") | gsub("\r"; "") | split("\n") | .[:25] | map(.[:300]) | join("\n")), "```"' <<<"$split"
  elif [ "$old" = 0 ]; then echo "No test passed only on its retry there."
  else echo "No test passed only on its retry there since the last report."
  fi
  if [ "$old" != 0 ]; then
    echo
    echo "In the last report already:"
    echo
    table old
  fi
}
[ "$n" = 0 ]
