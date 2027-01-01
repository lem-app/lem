#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Keeps one issue open while main is red, its text the failing workflows,
# jobs and test lines, and for full.yml what merged since its last green run;
# closes it once full.yml is green again and main's newest commit has its other
# push runs ended and none failed. main-red.yml runs it after each such run, in
# a checkout of main with its history.
# Keeps another the same way for the nightly flake watch, its text the watch's
# own report: a red night that tells nobody is found by nobody.
#
#   scripts/ci-main-red.sh      # REPO=<owner/name>, GH_TOKEN for gh;
#                               # RUN_SHA: the commit of the run that ended
#   WATCH=<run id> scripts/ci-main-red.sh    # the flake watch run that ended
#
# Red: the newest full.yml run of main that ended failed, whatever started it
# (one run stands for every merge up to its commit; cancelled once a job of it
# ran, at a time limit or by hand, it is red; cancelled before, it was replaced and
# says nothing; started again, it closes nothing until it is green); or
# another push run failed on main's newest commit, or on RUN_SHA, an older
# commit of main whose long run ended after a newer push, unless the newest
# commit is already green.
#
# A full run red on its first attempt gets its failed jobs started again, once,
# unless a newer full run is going, which tries them too: the queue shuts on the
# second red (main-open.sh). This is all it does but write its issue.
#
# What it writes is read from GitHub's records, the jobs' logs and the watch's
# report, never run: a line of them goes into a code block, its backquotes
# taken out, so it can neither end the block nor mention anyone. The body stays under
# GitHub's limit of 65,536 characters.

set -euo pipefail
# shellcheck source=lib/gh-retry.sh
. "$(dirname "$0")/lib/gh-retry.sh"

GH="${GH:-gh}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
RUN_SHA="${RUN_SHA:-}"
WATCH="${WATCH:-}"
TITLE="main is red"
[ -z "$WATCH" ] || TITLE="The flake watch is red"
RED_JOB='(.conclusion == "failure" or .conclusion == "timed_out" or (.conclusion == "cancelled" and (.steps | length) > 0))'
MAX_LINES=15
MAX_BODY=50000
MAX_REPORT=35000
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "usage: REPO=<owner/name> scripts/ci-main-red.sh" >&2; exit 2; }
[ -z "$RUN_SHA" ] || [[ "$RUN_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "main-red: RUN_SHA is not a commit" >&2; exit 2; }
[ -z "$WATCH" ] || [[ "$WATCH" =~ ^[0-9]+$ ]] || { echo "main-red: WATCH is not a run's id" >&2; exit 2; }

api() { "$GH" api "$@"; }

FULL=.github/workflows/full.yml
# runs_of SHA: main's own push runs of it but full.yml's, the newest of each workflow.
runs_of() {
  api --paginate "repos/$REPO/actions/runs?head_sha=$1&event=push&per_page=100" --jq \
    '.workflow_runs[] | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'")
     | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .name, .html_url, .head_sha] | @tsv' |
    sort -t$'\t' -k1,1 -k5,5r | awk -F'\t' -v f="$FULL" '$1 != f && !seen[$1]++'
}
# full_runs: main's runs of full.yml, the newest first, but for one not ended on
# its first attempt. One started again is not green until that ends so.
full_runs() {
  api "repos/$REPO/actions/workflows/full.yml/runs?branch=main&per_page=100" --jq \
    '.workflow_runs[] | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'" and (.event == "push" or .event == "schedule" or .event == "workflow_dispatch") and (.run_attempt > 1 or .status == "completed"))
     | [.path, (.id | tostring), .status, (if (.conclusion // "") == "" then "-" else .conclusion end), .created_at, .name, .html_url, .head_sha, .run_attempt] | @tsv' | sort -t$'\t' -k2,2nr
}
# since_green GREEN RED FAILED-JOBS: the merges after the one commit up to the
# other, and the failed jobs each one's paths reach (scripts/ci-table.txt): the
# job itself, or for one that runs on main alone a job of its workflow.
since_green() {
  local c jobs j reach
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    jobs="$(bash "$(dirname "$0")/ci-paths.sh" --jobs "$c^1" "$c" 2>/dev/null)" || jobs="?"
    reach=""
    while IFS= read -r j; do
      if [ "$jobs" = "?" ] || grep -qxF -- "$j" <<<"$jobs" ||
        { main_only "$j" && grep -qF -- "${j%% / *} / " <<<"$jobs"; }; then
        reach+="${reach:+; }$j"
      fi
    done <<<"$3"
    printf '%s\n    reaches: %s\n' "$(git log -1 --format='%h %s' "$c")" "${reach:-none of the failed jobs}"
  done < <(git rev-list --first-parent "$1..$2")
}
main_only() { sed -nE 's/^job main +[^ ]+ +//p' "$(dirname "$0")/ci-table.txt" | grep -xF -- "$1" >/dev/null; }
failed_of() { awk -F'\t' '$3 == "completed" && ($4 == "failure" || $4 == "timed_out" || $4 == "startup_failure")' <<<"$1"; }

clean() { sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z //; s/\x1b\[[0-9;]*m//g' | tr -d '`\r' | cut -c1-300; }
body="$(mktemp)" part="$(mktemp)" got="$(mktemp -d)"
trap 'rm -rf "$body" "$part" "$got"' EXIT

if [ -n "$WATCH" ]; then
  # A night's run of main, or one started by hand there; a cancelled one says
  # nothing either way.
  runs="$(api "repos/$REPO/actions/workflows/flake-watch.yml/runs?branch=main&per_page=30" --jq \
    '.workflow_runs[] | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'" and (.event == "schedule" or .event == "workflow_dispatch"))
     | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .name, .html_url, .head_sha] | @tsv')"
  run="$(awk -F'\t' -v id="$WATCH" '$2 == id' <<<"$runs")"
  newest="$(awk -F'\t' '$3 == "completed" && $4 != "cancelled" {print $2}' <<<"$runs" | sort -rn | sed -n 1p)"
  # An older run tried again says nothing of main as it is.
  if [ -z "$run" ] || [ "$newest" != "$WATCH" ]; then
    echo "main-red: run $WATCH is not the newest flake watch of main that ended: nothing changes"
    exit 0
  fi
  head="$(cut -f8 <<<"$run")"
  failed="$(failed_of "$run")"
  green=0
  [ "$(cut -f4 <<<"$run")" != success ] || green=1
  is_green="The flake watch is green again: run $WATCH, main at $head."
  {
    echo "The newest flake watch is red. This issue is updated by each night's run and closes itself once one is green."
    echo
    echo "$(cut -f7 <<<"$run")"
    echo
  } >"$body"
  if [ -n "$failed" ]; then
    if "$GH" run download "$WATCH" --repo "$REPO" --name flake-watch-report --dir "$got" >/dev/null 2>&1 && [ -s "$got/report.md" ]; then
      sed 's/\x1b\[[0-9;]*m//g' "$got/report.md" | tr -d '`\r' | cut -c1-1000 >"$part"
      {
        echo '```text'
        # Whole lines only.
        awk -v max="$MAX_REPORT" '{n += length($0) + 1} n > max {print "(cut here: the rest is in the run)"; exit} {print}' "$part"
        echo '```'
        ids="$({ grep -oE '\b[0-9]{9,}\b' "$part" || true; } | sort -u | awk 'NR <= 40')"
        [ -z "$ids" ] || { echo; echo "The runs it names:"; echo; sed "s|^|- https://github.com/$REPO/actions/runs/|" <<<"$ids"; }
      } >>"$body"
    else
      echo "It left no report: its failed jobs are below." >>"$body"
    fi
  fi
else
  head="$(api "repos/$REPO/commits/main" --jq .sha)"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || { echo "main-red: main's commit is '$head'" >&2; exit 1; }
  runs="$(runs_of "$head")"
  failed="$(failed_of "$runs")"
  fulls="$(full_runs)"
  full="" full_red=""
  while IFS= read -r run; do
    full="$(cut -f1-8 <<<"$run")"
    full_red="$(failed_of "$full")"
    [ "$(cut -f4 <<<"$full")" = cancelled ] || break
    ran="$(jobs_ran "$REPO" "$(cut -f2 <<<"$full")")"
    [ -z "$ran" ] || full_red="$full"
    [ -z "$ran" ] && [ "$(cut -f9 <<<"$run")" = 1 ] || break
    full=""
  done <<<"$fulls"
  green=0
  [ "$(cut -f4 <<<"$full")" != success ] || [ -z "$runs" ] || [ -n "$failed" ] || [ -n "$(awk -F'\t' '$3 != "completed"' <<<"$runs")" ] || green=1
  # An older commit's run that ended red after main moved on still counts,
  # until a newer commit is green.
  if [ -n "$RUN_SHA" ] && [ "$RUN_SHA" != "$head" ] && [ "$green" = 0 ]; then
    failed="$(printf '%s\n%s\n' "$failed" "$(failed_of "$(runs_of "$RUN_SHA")")" | grep . || true)"
  fi
  is_green="Main is green again: full.yml passed on $(cut -f8 <<<"$full"), and every other push run of $head ended, none failed."
  echo "Main's newest commit is $head. This issue is updated while main stays red and closes itself once it is green." >"$body"
  if [ -n "$full_red" ]; then
    id="$(cut -f2 <<<"$full_red")"
    state="**The merge queue is shut** once a job is red twice in a row (scripts/main-open.sh), as after this. Revert first: \`gh pr revert\` the merge's number, label that pull request \`fixes-main\`, and queue it."
    if [ "$(cut -f9 <<<"$run")" = 1 ] && [ "$(cut -f4 <<<"$full_red")" != startup_failure ]; then
      newer="$(api "repos/$REPO/actions/workflows/full.yml/runs?branch=main&per_page=100" --jq \
        '.workflow_runs[] | select(.head_branch == "main" and .status != "completed" and .id > '"$id"') | .id')"
      if [ -n "$newer" ]; then
        state="Red for the first time. A newer full run is going, and the merge queue shuts if a job is red in that too (scripts/main-open.sh)."
      elif api -X POST "repos/$REPO/actions/runs/$id/rerun-failed-jobs" >/dev/null; then
        state="Red for the first time: its failed jobs were started again, once. The merge queue shuts if one of them is red again (scripts/main-open.sh)."
      else
        echo "::error::the failed jobs of run $id could not be started again: gh run rerun $id --failed"
        state="Its failed jobs could not be started again. Do it by hand, once: \`gh run rerun $id --failed\`."
      fi
    fi
    failed="$(printf '%s\n%s\n' "$full_red" "$failed" | grep .)"
    red_sha="$(cut -f8 <<<"$full_red")"
    last="$(awk -F'\t' '$4 == "success" {print $8; exit}' <<<"$fulls")"
    names="$(run_jobs "$REPO" "$(cut -f2 <<<"$full_red")" latest --jq \
      ".jobs[] | select($RED_JOB and .name != \"full verdict\") | .name")"
    {
      echo
      echo "$state"
      echo
      echo "Merged since the last green full run (${last:-there is none}), the newest first, and the failed jobs each one's paths reach:"
      echo
      echo '```text'
      if [ -z "$last" ]; then echo "(not known: no full run was green)"
      else since_green "$last" "$red_sha" "$names" | tr -d '`\r' | cut -c1-300 | awk 'NR <= 60'; fi
      echo '```'
    } >>"$body"
  fi
fi

issue="$(api --paginate "repos/$REPO/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100" --jq \
  '.[] | select(.pull_request == null and .title == "'"$TITLE"'") | .number' | sed -n 1p)"

if [ -z "$failed" ]; then
  if [ "$green" = 0 ]; then
    echo "main-red: ${WATCH:-$head} did not fail, and is not green: nothing changes"
  elif [ -n "$issue" ]; then
    api -X POST "repos/$REPO/issues/$issue/comments" -f body="$is_green" >/dev/null
    api -X PATCH "repos/$REPO/issues/$issue" -f state=closed -f state_reason=completed >/dev/null
    echo "main-red: $head is green: closed #$issue"
  else
    echo "main-red: $head is green"
  fi
  exit 0
fi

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
  done < <(run_jobs "$REPO" "$id" latest --jq \
    ".jobs[] | select($RED_JOB)"' | [(.id | tostring), .name, .conclusion] | @tsv')
done <<<"$failed"
[ "$left" = 0 ] || printf '\n+%s more failed jobs: see the runs above.\n' "$left" >>"$body"

if [ -n "$issue" ]; then
  api -X PATCH "repos/$REPO/issues/$issue" -F "body=@$body" >/dev/null
  echo "main-red: $TITLE: updated #$issue"
else
  api -X POST "repos/$REPO/issues" -f title="$TITLE" -F "body=@$body" >/dev/null
  echo "main-red: $TITLE: opened an issue"
fi
