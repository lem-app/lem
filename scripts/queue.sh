#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Put a pull request in main's merge queue, once `gate` is green on its head
# commit. `gh pr merge` cannot: it needs the repository's auto-merge setting,
# which is off.
#
#   scripts/queue.sh N          # refuses unless gate has passed
#   scripts/queue.sh --wait N   # waits for gate first

set -euo pipefail

wait=""
[ "${1:-}" != --wait ] || { wait=1; shift; }
case "${1:-}" in
  '' | *[!0-9]*) echo "usage: scripts/queue.sh [--wait] <pull request number>" >&2; exit 2 ;;
esac
n="$1"

# A label added at opening starts a second gate run and cancels the first:
# the cancelled one beside a live one says nothing.
gate() {
  local b
  b="$(gh pr checks "$n" --json name,bucket -q '.[] | select(.name == "gate") | .bucket' || true)"
  case "$b" in
    *pass*) echo pass ;;
    *pending* | '') echo pending ;;
    *) echo fail ;;
  esac
}

while :; do
  state="$(gh pr view "$n" --json state -q .state)"
  [ "$state" = OPEN ] || { echo "queue: #$n is $state" >&2; exit 1; }
  case "$(gate)" in
    pass) break ;;
    pending)
      [ -n "$wait" ] || { echo "queue: #$n: gate has not finished (--wait waits for it)" >&2; exit 1; }
      sleep "${LEM_QUEUE_POLL:-60}"
      ;;
    *) echo "queue: #$n: gate failed" >&2; exit 1 ;;
  esac
done

id="$(gh pr view "$n" --json id -q .id)"
pos="$(gh api graphql -f id="$id" -q .data.enqueuePullRequest.mergeQueueEntry.position \
  -f query='mutation($id:ID!){enqueuePullRequest(input:{pullRequestId:$id}){mergeQueueEntry{position}}}')"
echo "queue: #$n queued at position $pos"
