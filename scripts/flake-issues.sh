#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One issue for each test that passed only on its retry in the merge queue or
# on main, or after it asked for a navigation again, its title the test, its text every time it happened: what a green
# run passed over is somebody's to look at. Whoever fixes it closes it; the
# next time opens it again. It is assigned to no one. More than MAX_NEW at once
# are one fault, not as many tests: they get one issue between them.
#
#   REPO=<owner/name> GH_TOKEN=... scripts/flake-issues.sh    # .github/workflows/flake-issues.yml
#   LEM_RETRIED_HOURS=<n>    how far back to read (scripts/retried-collect.sh)
#
# A record is data from the run of a change: each field of it goes into code,
# its backquotes taken out, or through a list of what it may hold, so none can
# mention anyone or draw anything. Fails if any record did not reach its issue.

set -euo pipefail
shopt -s inherit_errexit

cd "$(dirname "$0")/.."
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "flake-issues: REPO is '${REPO:-}', not owner/name" >&2; exit 2; }
MAX_TIMES=100
MAX_NEW=10
MANY="Many tests passed only on their retry at once"
AT="https://github.com/$REPO/actions/runs/"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

scripts/retried-collect.sh "$tmp/got"
rc=0
scripts/retried-report.sh --json "$tmp/rows.json" "$tmp/got/runs" >/dev/null || rc=$?
[ "$rc" -le 1 ] || exit "$rc"
# One test in several engines is one issue.
jq -c --arg at "$AT" '
  def plain: gsub("[`@[:cntrl:]]"; "") | .[:240] | gsub("^\\s+|\\s+$"; "");
  map(.test |= plain | .engine |= gsub("[^A-Za-z0-9 ,-]"; "")[:40]) | group_by(.test)[] | {
    test: .[0].test,
    retried: any(.passed_on_retry != 0),
    error: ([.[].first[]?] | max_by(.record | split("/")[0] | tonumber) | (.error // "") | gsub("[`\r]"; "") | split("\n") | .[:25] | map(.[:300]) | join("\n")),
    times: [.[] | .engine as $e | .records[] | split("/") as [$run, $artifact] | "- \($at)\($run) (\($e), \($artifact))"] | unique | reverse
  }' "$tmp/rows.json" >"$tmp/tests"
[ -s "$tmp/tests" ] || { echo "flake-issues: nothing passed only on its retry or asked for a navigation again"; exit 0; }

gh api "repos/$REPO/labels/flake" >/dev/null 2>&1 ||
  gh api -X POST "repos/$REPO/labels" -f name=flake -f color=fbca04 -f description="A test that passed only on its retry" >/dev/null
gh api --paginate "repos/$REPO/issues?state=all&labels=flake&creator=github-actions%5Bbot%5D&per_page=100" \
  --jq '.[] | select(.pull_request == null) | {number, title, state, body}' >"$tmp/issues"

issue_of() { jq -c --arg t "$1" 'select(.title == $t)' "$tmp/issues" | sed -n 1p; }
told_in() { jq -r '.body // ""' <<<"${1:-null}" | tr -d '\r' | grep -F -- "- $AT" || true; }
put() { # TITLE ISSUE, "" for a new one: with $tmp/body
  if [ -n "$2" ]; then
    gh api -X PATCH "repos/$REPO/issues/$(jq .number <<<"$2")" -f state=open -F "body=@$tmp/body" >/dev/null
    echo "flake-issues: #$(jq .number <<<"$2"): $1"
  else
    gh api -X POST "repos/$REPO/issues" -f title="$1" -f "labels[]=flake" -F "body=@$tmp/body" >/dev/null
    echo "flake-issues: opened: $1"
  fi
}

many="$(issue_of "$MANY")"
told_in "$many" >"$tmp/told"
: >"$tmp/new"
lost=0
while IFS= read -r row; do
  title="$(jq -r .test <<<"$row")"
  if [ -z "$title" ]; then
    echo "flake-issues: no issue for a record whose test has no name left to give one: $(jq -r '.times | join(" ")' <<<"$row")" >&2
    lost=1
    continue
  fi
  issue="$(issue_of "$title")"
  jq -r '.times[]' <<<"$row" | { grep -vxF -f <(told_in "$issue"; cat "$tmp/told"; echo none) || true; } >"$tmp/times"
  [ -s "$tmp/times" ] || continue
  {
    if [ "$(jq .retried <<<"$row")" = true ]; then
      echo "\`$title\` failed and then passed on its one retry, which the merge queue and main let through."
      echo
      echo "Find why the first attempt failed, fix that, and close this with the cause. The next time it happens opens it again."
      echo
      echo "The latest first attempt:"
    else
      echo "\`$title\` passed, but asked for a navigation again: the browser did not commit the first."
      echo
      echo "Find why it did not, fix that, and close this with the cause. The next time it happens opens it again."
      echo
      echo "The latest:"
    fi
    echo
    echo '```text'
    jq -r .error <<<"$row"
    echo '```'
    echo
    echo "Each time, the newest first (the last $MAX_TIMES; the record is the run's artifact):"
    echo
    { cat "$tmp/times"; told_in "$issue"; } | sort -ru | awk -v max="$MAX_TIMES" 'NR <= max'
  } >"$tmp/body"
  if [ -n "$issue" ]; then
    put "$title" "$issue"
  else
    n="$(($(wc -l <"$tmp/new") + 1))"
    printf '%s\n' "$title" >>"$tmp/new"
    mv "$tmp/body" "$tmp/body.$n"
    cat "$tmp/times" >>"$tmp/new-times"
  fi
done <"$tmp/tests"

n="$(wc -l <"$tmp/new")"
if [ "$n" -gt "$MAX_NEW" ]; then
  {
    echo "$n tests passed only on their one retry, or after they asked for a navigation again, which the merge queue and main let through: more than $MAX_NEW that have no issue yet, so likely one fault of the runner, the network or what they share. Find it and close this with the cause."
    echo
    { sed 's/.*/- `&`/' "$tmp/new"; jq -r '.body // ""' <<<"${many:-null}" | tr -d '\r' | grep '^- `' || true; } | sort -u >"$tmp/names"
    awk 'NR <= 60; END { if (NR > 60) print "- and " NR - 60 " more, in the records" }' "$tmp/names"
    echo
    echo "The records, each an artifact of its run, the newest first:"
    echo
    { cat "$tmp/new-times" "$tmp/told"; } | sort -ru | awk 'NR <= 300'
  } >"$tmp/body"
  put "$MANY" "$many"
else
  i=0
  while IFS= read -r title; do
    i=$((i + 1))
    mv "$tmp/body.$i" "$tmp/body"
    put "$title" ""
  done <"$tmp/new"
fi
exit "$lost"
