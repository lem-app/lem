#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether main takes another change. It does not once a job of full.yml was red
# on main twice in a row: in a run and in its second attempt, or in two runs with
# no green one between. After the first red it does: ci-main-red.sh starts the
# failed jobs once more. Nor does it once a commit of main is three hours old with
# no green full run at or after it: that finds a run that never started too. What
# GitHub does not say is a no. gate.yml asks for each queue entry, queue.sh before
# it queues one.
#
#   GH_TOKEN=... REPO=<owner/name> scripts/main-open.sh        # HEAD's entry
#   scripts/main-open.sh <pull request>
#
# The way in for the fix is the label `fixes-main` on its pull request: it is let
# past this check, and past nothing else.

set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/gh-retry.sh
. scripts/lib/gh-retry.sh

LABEL=fixes-main
MAX_AGE=10800
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
[ -n "$REPO" ] || REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "main-open: REPO is '$REPO'" >&2; exit 2; }
n="${1:-}"
if [ -z "$n" ]; then n="$(git log -1 --format=%s HEAD | sed -nE 's/^Merge pull request #([0-9]+) from .+$/\1/p')"; fi
[[ "$n" =~ ^[1-9][0-9]*$ ]] || { echo "main-open: no pull request (HEAD is no entry of the queue)" >&2; exit 2; }

shut() {
  local labels
  labels="$(gh_retry gh api "repos/$REPO/issues/$n/labels" --jq '.[].name')" || labels=""
  if grep -qxF "$LABEL" <<<"$labels"; then
    echo "main-open: main is shut: $*. Pull request $n is labelled $LABEL, so it goes on"
    exit 0
  fi
  {
    echo "main-open: main is shut: $*."
    echo "  The issue \"main is red\" names what failed and which merges reach it. Revert first:"
    echo "    gh pr revert <the merge's number>, label that pull request $LABEL, and queue it"
    echo "  Its failed jobs have had their second try: what fails twice is no flake"
    echo "  No run at all: gh workflow run full.yml"
  } >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Main is shut::$*" >&2
  exit 1
}

# Back to the newest green run: each attempt that ended red is a try. One not
# ended yet, or that a newer run replaced before any job ran, says nothing.
runs="$(gh_retry gh api "repos/$REPO/actions/workflows/full.yml/runs?branch=main&per_page=50" --jq '.workflow_runs[]
  | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'" and (.event == "push" or .event == "schedule" or .event == "workflow_dispatch"))
  | select(.run_attempt > 1 or .status == "completed")
  | [.id, .status, (if (.conclusion // "") == "" then "none" else .conclusion end), .run_attempt, .head_sha, .html_url] | @tsv')" ||
  shut "the runs of full.yml could not be read"
tries=0 red="" sha="" first=""
while IFS=$'\t' read -r id status concl attempts at url; do
  [[ "$id" =~ ^[0-9]+$ && "$at" =~ ^[0-9a-f]{40}$ ]] || break
  if [ "$status:$concl" = completed:success ]; then sha="$at"; break; fi
  for ((n_try = attempts; n_try > 0 && tries < 2; n_try--)); do
    [ "$n_try" != "$attempts" ] || [ "$status" = completed ] || continue
    ran="$(gh_retry jobs_ran "$REPO" "$id/attempts/$n_try")" || shut "the jobs of its full run $id could not be read"
    if [ -z "$ran" ] && { [ "$n_try" != "$attempts" ] || [ "$concl" = cancelled ]; }; then continue; fi
    was="$red"
    red="$(awk -F'\t' '$1 != "success" && $1 != "skipped" && $2 != "full verdict" {print $2}' <<<"$ran")"
    [ -n "$red" ] || shut "its full run ended $concl on ${at:0:9} and names no job for it ($url)"
    tries=$((tries + 1))
    [ -n "$first" ] || first="$(paste -sd';' - <<<"$red") on ${at:0:9} ($url)"
    [ "$tries" = 2 ] || continue
    twice="$(grep -xF -f <(printf '%s\n' "$was") <<<"$red" | paste -sd';' -)" || twice=""
    [ -z "$twice" ] || shut "red twice in a row: $twice (first seen on ${at:0:9}, $url)"
  done
done < <(sort -rn <<<"$runs")
[ -n "$sha" ] || shut "no full run of it has ended green"
[ "$attempts" -le 2 ] || shut "its newest green full run is green only on attempt $attempts ($url): what fails twice is no flake"
[ -z "$first" ] || echo "main-open: red once, and not yet again: $first"

git fetch -q --no-tags origin "+refs/heads/main:refs/remotes/origin/main" || shut "main could not be fetched"
git merge-base --is-ancestor "$sha" refs/remotes/origin/main 2>/dev/null || shut "its newest green full run was of $sha, which is not on it"
untested="$(git log --first-parent --reverse --format='%ct %h' "$sha..refs/remotes/origin/main")" || shut "its commits could not be read"
if [ -n "$untested" ]; then
  read -r at first <<<"$untested"
  age=$((${MAIN_OPEN_NOW:-$(date +%s)} - at))
  [ "$age" -le "$MAX_AGE" ] || shut "$first is $((age / 60)) minutes old and no full run has been green on it or after it (the newest green one was of ${sha:0:9}, $url)"
fi
echo "main-open: main is open: full run $id is green on ${sha:0:9}, $(grep -c . <<<"$untested" || true) merged since"
