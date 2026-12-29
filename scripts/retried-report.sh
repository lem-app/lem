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
# artifact that has its trace. A test that passed on its first attempt, but
# asked for a navigation again, has 0 for passed_on_retry and is listed under
# a heading of its own.
#
# Exits 1 if any test that passed only on its retry is news, 0 if none, 2 if a record cannot be read.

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

rows="$(jq -c 'group_by([.test, .engine, .passed_on_retry == 0])
  | map({test: .[0].test, engine: .[0].engine,
      runs: (map(.runs) | add), passed_on_retry: (map(.passed_on_retry) | add),
      failed: (map(.failed) | add), failures: (map(.failures) | add),
      run_ids: (map(.run) | unique), records: (map(.record) | unique),
      first: map(select(.first_error | type == "string") | {record, error: .first_error, kept: ((.kept // []) | length)})})
  | sort_by(-.failures, .engine, .test)' <<<"$rows")"
[ -z "$json" ] || jq '.' <<<"$rows" >"$json"

split="$(jq -c --argjson before "$before" '
  map(. as $r | . + {news: (.records - [$before[] | select(.test == $r.test and .engine == $r.engine) | .records[]?] != [])})
  | {retried: map(select(.passed_on_retry != 0)), again: map(select(.passed_on_retry == 0))} | map_values({news: map(select(.news)), old: map(select(.news | not))})' <<<"$rows")"
table() { # KIND, news or old
  local column="passed only on retry"
  [ "$1" = retried ] || column="asked again"
  echo "| test | engine | $column | runs |"
  echo "| --- | --- | --- | --- |"
  jq -r --arg kind "$1" --arg k "$2" '.[$kind][$k][] | "| \(.test | gsub("\\|"; "\\|")) | \(.engine) | \(if $kind == "again" then .runs else .passed_on_retry end) | \(.run_ids | join(" ")) |"' <<<"$split"
}
section() { # KIND, heading, what did not happen
  local n old
  n="$(jq --arg kind "$1" '.[$kind].news | length' <<<"$split")" old="$(jq --arg kind "$1" '.[$kind].old | length' <<<"$split")"
  echo "### $2"
  echo
  if [ "$n" != 0 ]; then
    table "$1" news
    # In a code block without a backquote of its own: a page under test can put any text in an error.
    jq -r --arg kind "$1" '.[$kind].news[] | . as $r | .first[:3][] |
      "", "\($r.test | gsub("`"; "")) (\($r.engine)), \(if $kind == "retried" then "first attempt, " else "" end)run \(.record | split("/")[0])\(if .kept > 0 then ", its trace in the artifact \(.record | split("/")[1] | sub("^retried-tests-"; "retried-traces-"))" else "" end):", "",
      "```text", (.error | gsub("`"; "") | gsub("\r"; "") | split("\n") | .[:25] | map(.[:300]) | join("\n")), "```"' <<<"$split"
  elif [ "$old" = 0 ]; then echo "$3 there."
  else echo "$3 there since the last report."
  fi
  if [ "$old" != 0 ]; then
    echo
    echo "In the last report already:"
    echo
    table "$1" old
  fi
}
section retried "$title" "No test passed only on its retry"
if jq -e '.again | .news + .old != []' <<<"$split" >/dev/null; then
  echo
  section again "Passed, with a navigation asked for again" "No test asked for a navigation again"
fi
jq -e '.retried.news == []' <<<"$split" >/dev/null
