#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether main takes another change. It does not while the newest full.yml run
# of main is red or, started again, not green yet; nor once a commit of main is
# three hours old with no green full run at or after it: that finds a run that
# never started too. What GitHub does not say is a no. gate.yml asks for each
# queue entry, queue.sh before it queues one.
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
    echo "  A flake or a time limit: gh run rerun <run> --failed, once: what fails twice is no flake"
    echo "  No run at all: gh workflow run full.yml"
  } >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Main is shut::$*" >&2
  exit 1
}

# A run started again takes the place of what it ended as before: until its new
# attempt is green it is not. On its first attempt one that has not ended, or that
# a newer one replaced before any job ran, says nothing.
runs="$(gh_retry gh api "repos/$REPO/actions/workflows/full.yml/runs?branch=main&per_page=50" --jq '.workflow_runs[]
  | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'" and (.event == "push" or .event == "schedule" or .event == "workflow_dispatch"))
  | select(.run_attempt > 1 or .status == "completed")
  | [.id, .status, (if (.conclusion // "") == "" then "none" else .conclusion end), .run_attempt, .head_sha, .html_url] | @tsv')" ||
  shut "the runs of full.yml could not be read"
runs="$(sort -rn <<<"$runs")"
while IFS=$'\t' read -r id status concl attempt sha url; do
  [ "$concl" = cancelled ] || break
  ran="$(gh_retry jobs_ran "$REPO" "$id")" || shut "the jobs of its full run $id could not be read"
  [ -z "$ran" ] && [ "$attempt" = 1 ] || break
done <<<"$runs"
[[ "$id" =~ ^[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || shut "no full run of it has ended"
[ "$status" = completed ] || shut "its newest full run was started again and is $status on ${sha:0:9} ($url)"
if [ "$concl" = cancelled ]; then
  job="$(awk -F'\t' '$1 == "cancelled" {print $2; exit}' <<<"$ran")"
  shut "its newest full run ended cancelled on ${sha:0:9} ($url): ${job:-a job} was stopped, at its time limit or by hand"
fi
[ "$concl" = success ] || shut "its newest full run ended $concl on ${sha:0:9} ($url)"
[ "$attempt" -le 2 ] || shut "its newest full run is green only on attempt $attempt ($url): what fails twice is no flake"

git fetch -q --no-tags origin "+refs/heads/main:refs/remotes/origin/main" || shut "main could not be fetched"
git merge-base --is-ancestor "$sha" refs/remotes/origin/main 2>/dev/null || shut "its newest full run was of $sha, which is not on it"
untested="$(git log --first-parent --reverse --format='%ct %h' "$sha..refs/remotes/origin/main")" || shut "its commits could not be read"
if [ -n "$untested" ]; then
  read -r at first <<<"$untested"
  age=$((${MAIN_OPEN_NOW:-$(date +%s)} - at))
  [ "$age" -le "$MAX_AGE" ] || shut "$first is $((age / 60)) minutes old and no full run has been green on it or after it (the newest green one was of ${sha:0:9}, $url)"
fi
echo "main-open: main is open: full run $id is green on ${sha:0:9}, $(grep -c . <<<"$untested" || true) merged since"
