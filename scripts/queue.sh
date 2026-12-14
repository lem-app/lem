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

# gate's verdict on the head commit, from the pull request's own run only: a
# green run of another event (a manual dispatch) says nothing about it. No row
# yet, or a cancelled one, is a run still to come.
gate() {
  local out
  out="$(gh pr checks "$n" --json name,bucket,event \
    -q '.[] | select(.name == "gate" and .event == "pull_request") | .bucket' 2>&1)" || {
    case "$out" in
      *"no checks reported"*) out="" ;;
      *) echo "$out" >&2; exit 1 ;;
    esac
  }
  if grep -qvxE 'pass|pending|cancel' <<<"${out:-pending}"; then
    verdict=fail
  elif grep -qvx pass <<<"${out:-pending}"; then
    verdict=pending
  else
    verdict=pass
  fi
}

SECONDS=0
while :; do
  pr="$(gh pr view "$n" --json state,headRefOid,id -q '.state + " " + .headRefOid + " " + .id')"
  read -r state head id <<<"$pr"
  [ "$state" = OPEN ] || { echo "queue: #$n is $state" >&2; exit 1; }
  gate
  case "$verdict" in
    pass) break ;;
    pending)
      [ -n "$wait" ] || { echo "queue: #$n: gate has not finished (--wait waits for it)" >&2; exit 1; }
      [ "$SECONDS" -lt "${LEM_QUEUE_WAIT_MAX:-7200}" ] || { echo "queue: #$n: gate still not finished, giving up" >&2; exit 1; }
      sleep "${LEM_QUEUE_POLL:-60}"
      ;;
    *) echo "queue: #$n: gate failed" >&2; exit 1 ;;
  esac
done

# The head the verdict was read for: a push since then is refused.
pos="$(gh api graphql -f id="$id" -f oid="$head" -q .data.enqueuePullRequest.mergeQueueEntry.position \
  -f query='mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{position}}}')"
echo "queue: #$n queued at position $pos"
