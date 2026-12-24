#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What the quarantined tests of a job did, to its summary, with a warning for
# each that failed: they fail no job, so this is where they are seen.
#
#   scripts/quarantine-report.sh <job> <quarantine.json>...
#
# A name that is no file is a runner that held none. Always exits 0 on records
# it can read, and 1 on one it cannot.

set -euo pipefail

[ $# -ge 1 ] || { echo "usage: scripts/quarantine-report.sh <job> <quarantine.json>..." >&2; exit 2; }
what="$1"
shift
files=()
for f in "$@"; do [ ! -f "$f" ] || files+=("$f"); done
[ "${#files[@]}" -gt 0 ] || { echo "no quarantined test ran here"; exit 0; }
rows="$(jq -se 'add | group_by(.id) | map({id: .[0].id, issue: .[0].issue, until: .[0].until, runs: (map(.runs) | add), failed: (map(.failed) | add),
  missed: any(.runs == 0), error: (map(.error | select(. != "")) | .[0] // "")}) | sort_by(.failed == 0 and (.missed | not), .id)' "${files[@]}")" || { echo "quarantine-report: a record that cannot be read: ${files[*]}" >&2; exit 1; }

# One line each, and nothing in it a table or a workflow command would take.
LINE='def line: split("\n")[0] | gsub("[\r|]"; " ") | gsub("[`<>]"; "") | .[:300];'
{
  jq -r --arg what "$what" '"### \($what): quarantined: \(map(select(.runs > 0)) | length) ran, \(map(select(.failed > 0)) | length) failed (not blocking)"' <<<"$rows"
  printf '\n| test | failed / runs | owner | out by | what it failed with |\n| --- | --- | --- | --- | --- |\n'
  jq -r "$LINE"' .[] | "| \(.id | line) | \(.failed) / \(.runs) | #\(.issue) | \(.until) | \(.error | line) |"' <<<"$rows"
} >>"${GITHUB_STEP_SUMMARY:-/dev/stdout}"
jq -r --arg what "$what" "$LINE"' .[] | select(.failed > 0 or .missed) | "::warning title=quarantined (\($what)), not blocking::\(.id | line), #\(.issue): \(.error | line)"' <<<"$rows"
