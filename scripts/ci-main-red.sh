#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Keeps one issue open while main is red, its text the failing workflows,
# jobs and test lines; closes it once main's newest commit has every push run
# ended and none failed. main-red.yml runs it after each push run on main.
#
#   scripts/ci-main-red.sh      # REPO=<owner/name>, GH_TOKEN for gh;
#                               # RUN_SHA: the commit of the run that ended
#
# Red: a push run that failed (cancelled does not count) on main's newest
# commit, or on RUN_SHA, an older commit of main whose long run ended after
# a newer push, unless the newest commit is already green.
#
# What it writes is read from GitHub's records and the jobs' logs, never
# run: a log line goes into a code block, its backquotes taken out, so it
# can neither end the block nor mention anyone. The body stays under
# GitHub's limit of 65,536 characters.

set -euo pipefail

GH="${GH:-gh}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
RUN_SHA="${RUN_SHA:-}"
TITLE="main is red"
MAX_LINES=15
MAX_BODY=50000
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "usage: REPO=<owner/name> scripts/ci-main-red.sh" >&2; exit 2; }
[ -z "$RUN_SHA" ] || [[ "$RUN_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "main-red: RUN_SHA is not a commit" >&2; exit 2; }

api() { "$GH" api "$@"; }

# runs_of SHA: main's own push runs of it, the newest of each workflow.
runs_of() {
  api --paginate "repos/$REPO/actions/runs?head_sha=$1&event=push&per_page=100" --jq \
    '.workflow_runs[] | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'")
     | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .name, .html_url, .head_sha] | @tsv' |
    sort -t$'\t' -k1,1 -k5,5r | awk -F'\t' '!seen[$1]++'
}
failed_of() { awk -F'\t' '$3 == "completed" && ($4 == "failure" || $4 == "timed_out" || $4 == "startup_failure")' <<<"$1"; }

head="$(api "repos/$REPO/commits/main" --jq .sha)"
[[ "$head" =~ ^[0-9a-f]{40}$ ]] || { echo "main-red: main's commit is '$head'" >&2; exit 1; }
runs="$(runs_of "$head")"
failed="$(failed_of "$runs")"
green=0
[ -z "$runs" ] || [ -n "$failed" ] || [ -n "$(awk -F'\t' '$3 != "completed"' <<<"$runs")" ] || green=1
# An older commit's run that ended red after main moved on still counts,
# until a newer commit is green.
if [ -n "$RUN_SHA" ] && [ "$RUN_SHA" != "$head" ] && [ "$green" = 0 ]; then
  failed="$(printf '%s\n%s\n' "$failed" "$(failed_of "$(runs_of "$RUN_SHA")")" | grep . || true)"
fi

issue="$(api --paginate "repos/$REPO/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" --jq \
  '.[] | select(.pull_request == null and .title == "'"$TITLE"'") | .number' | head -1)"

if [ -z "$failed" ]; then
  if [ "$green" = 0 ]; then
    echo "main-red: $head has no failed push run, and is not done: nothing changes"
  elif [ -n "$issue" ]; then
    api -X POST "repos/$REPO/issues/$issue/comments" -f body="Main is green again at $head: every push run ended, none failed." >/dev/null
    api -X PATCH "repos/$REPO/issues/$issue" -f state=closed -f state_reason=completed >/dev/null
    echo "main-red: $head is green: closed #$issue"
  else
    echo "main-red: $head is green"
  fi
  exit 0
fi

clean() { sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z //; s/\x1b\[[0-9;]*m//g' | tr -d '`\r' | cut -c1-300; }
body="$(mktemp)" part="$(mktemp)"
trap 'rm -f "$body" "$part"' EXIT
echo "A push run on main failed (main's newest commit is $head). This issue is updated while main stays red and closes itself once main's newest commit has every push run ended with none failed." >"$body"
left=0
while IFS=$'\t' read -r path id _ concl _ name url sha; do
  while IFS=$'\t' read -r jid jname jconcl; do
    if [ "$left" -gt 0 ]; then left=$((left + 1)); continue; fi
    {
      echo
      echo "## $name ($path) on $sha: $concl"
      echo
      echo "$url"
      echo
      echo "### $jname: $jconcl"
      echo
      lines="$(api "repos/$REPO/actions/jobs/$jid/logs" 2>/dev/null | clean |
        grep -E -- '--- FAIL|^FAIL[[:space:]]|✘|##\[error\]|^panic:|[0-9]+ failed' | head -n "$MAX_LINES" || true)"
      echo '```text'
      printf '%s\n' "${lines:-(no failing test line in the log)}"
      echo '```'
    } >"$part"
    # Whole jobs only, the rest counted: a body past the limit is refused.
    if [ $(($(wc -c <"$body") + $(wc -c <"$part"))) -gt "$MAX_BODY" ]; then
      left=1
      continue
    fi
    cat "$part" >>"$body"
  done < <(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100" --jq \
    '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | [(.id | tostring), .name, .conclusion] | @tsv')
done <<<"$failed"
[ "$left" = 0 ] || printf '\n+%s more failed jobs: see the runs above.\n' "$left" >>"$body"

if [ -n "$issue" ]; then
  api -X PATCH "repos/$REPO/issues/$issue" -F "body=@$body" >/dev/null
  echo "main-red: main is red: updated #$issue"
else
  api -X POST "repos/$REPO/issues" -f title="$TITLE" -F "body=@$body" >/dev/null
  echo "main-red: main is red: opened an issue"
fi
