#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One issue for each test that passed only on its retry in the merge queue or
# on main, its title the test, its text every time it happened: what a green
# run passed over is somebody's to fix. Whoever fixes it closes it; the next
# time opens it again. It is assigned to no one.
#
#   REPO=<owner/name> GH_TOKEN=... scripts/flake-issues.sh    # .github/workflows/flake-issues.yml
#   LEM_RETRIED_HOURS=<n>    how far back to read (scripts/retried-collect.sh)
#
# Each has the label `flake`; a test that guards a security control
# (scripts/security-test.sh, or its tag @security) has `security-flake` too,
# and a stable release is refused while one of those is open
# (scripts/release/security-flakes.sh).
#
# A record is data from the run of a change: what it says goes into code, its
# backquotes taken out, so it can neither end the block nor mention anyone.
# Fails if any record did not reach its issue.

set -euo pipefail
shopt -s inherit_errexit

cd "$(dirname "$0")/.."
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "flake-issues: REPO is '${REPO:-}', not owner/name" >&2; exit 2; }
MAX_TIMES=100
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

scripts/retried-collect.sh "$tmp/got"
rc=0
scripts/retried-report.sh --json "$tmp/rows.json" "$tmp/got/runs" >/dev/null || rc=$?
[ "$rc" -le 1 ] || exit "$rc"
# One test in several engines is one issue.
jq -c --arg at "https://github.com/$REPO/actions/runs/" '
  def plain: gsub("[`\r]"; "") | gsub("\n"; " ");
  group_by(.test)[] | {
    test: (.[0].test | plain),
    security: any(.[]; .security),
    error: ([.[].first[]?] | max_by(.record | split("/")[0] | tonumber) | (.error // "") | gsub("[`\r]"; "") | split("\n") | .[:25] | map(.[:300]) | join("\n")),
    times: [.[] | .engine as $e | .records[] | split("/") as [$run, $artifact] | "- \($at)\($run) (\($e | plain), \($artifact))"] | sort | reverse
  }' "$tmp/rows.json" >"$tmp/tests"
[ -s "$tmp/tests" ] || { echo "flake-issues: nothing passed only on its retry"; exit 0; }

label() { # NAME COLOUR WHAT
  gh api "repos/$REPO/labels/$1" >/dev/null 2>&1 || gh api -X POST "repos/$REPO/labels" -f name="$1" -f color="$2" -f description="$3" >/dev/null
}
label flake fbca04 "A test that passed only on its retry"
label security-flake b60205 "A security test that passed only on its retry: no stable release while it is open"
gh api --paginate "repos/$REPO/issues?state=all&labels=flake&creator=github-actions%5Bbot%5D&per_page=100" \
  --jq '.[] | select(.pull_request == null) | {number, title, state, body}' >"$tmp/issues"

while IFS= read -r row; do
  test="$(jq -r .test <<<"$row")"
  # GitHub takes 256 characters.
  title="$test"
  [ "${#title}" -le 240 ] || title="${test:0:220}… ($(sha256sum <<<"$test" | cut -c1-8))"
  issue="$(jq -c --arg t "$title" 'select(.title == $t)' "$tmp/issues" | sed -n 1p)"
  old="$(jq -r '.body // ""' <<<"${issue:-null}" | tr -d '\r' | grep "^- https://github.com/$REPO/actions/runs/" || true)"
  now="$(jq -r '.times[]' <<<"$row")"
  new="$(grep -vxF -- "${old:-none}" <<<"$now" || true)"
  [ -n "$new" ] || continue
  labels=(-f "labels[]=flake") held=""
  if [ "$(jq .security <<<"$row")" = true ] || scripts/security-test.sh "$test"; then
    labels+=(-f "labels[]=security-flake")
    held=" It guards a security control: no stable release goes out while this is open."
  fi
  {
    echo "\`$test\` failed and then passed on its one retry, which the merge queue and main let through.$held"
    echo
    echo "Find why the first attempt failed, fix that, and close this with the cause. The next time it happens opens it again."
    echo
    echo "The latest first attempt:"
    echo
    echo '```text'
    jq -r .error <<<"$row"
    echo '```'
    echo
    echo "Each time, the newest first (the last $MAX_TIMES; the record is the run's artifact):"
    echo
    printf '%s\n%s\n' "$new" "$old" | grep . | sort -ru | awk -v max="$MAX_TIMES" 'NR <= max'
  } >"$tmp/body"
  if [ -n "$issue" ]; then
    n="$(jq .number <<<"$issue")"
    # Labels are added, not set: one that a person gave it stays.
    gh api -X POST "repos/$REPO/issues/$n/labels" "${labels[@]}" >/dev/null
    gh api -X PATCH "repos/$REPO/issues/$n" -f state=open -F "body=@$tmp/body" >/dev/null
    echo "flake-issues: #$n: $title"
  else
    gh api -X POST "repos/$REPO/issues" -f title="$title" "${labels[@]}" -F "body=@$tmp/body" >/dev/null
    echo "flake-issues: opened: $title"
  fi
done <"$tmp/tests"
