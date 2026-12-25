#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether staging may take this commit of main at once: the merge queue's
# gate.yml run of this very commit ended green on its first attempt, so it
# builds, and each change in it passed what its paths ask for before it merged
# (scripts/queue-entries.sh). It does not say that every suite passed: that is
# full.yml's to say, and a release, a candidate and production wait for it.
# publish-main.yml runs it (deploy/bin/lem-green, lem_green_queue).
#
#   scripts/ci-queue-proof.sh <sha>   # REPO=<owner/name>, GH_TOKEN for gh
#
# Prints proven=true|false for $GITHUB_OUTPUT, and a reason= line. Fails
# closed: any error is proven=false; it exits 0 then too, so that the run's own
# conclusion never stands for it.

set -uo pipefail
# shellcheck source=lib/gh-retry.sh
. "$(dirname "$0")/lib/gh-retry.sh"

SHA="${1:-}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-queue-proof.sh <40-hex sha>" >&2
  exit 2
fi
no() { echo "reason=$*"; echo proven=false; exit 0; }

run="$(gh_retry gh api "repos/$REPO/actions/workflows/gate.yml/runs?event=merge_group&head_sha=$SHA&per_page=100" --jq '.workflow_runs[]
  | [.id, .event, .head_sha, .head_repository.full_name, .status, (.conclusion // "-"), .run_attempt, .head_branch] | @tsv')" || no "the queue's runs could not be read"
run="$(sort -rn <<<"$run" | sed -n 1p)"
IFS=$'\t' read -r id event sha from status concl attempt branch <<<"$run"
[ -n "$id" ] || no "the merge queue has no run of it"
[ "$event" = merge_group ] && [ "$sha" = "$SHA" ] && [ "$from" = "$REPO" ] && [[ "$branch" == gh-readonly-queue/main/* ]] || no "run $id is not the queue's run of it into main"
[ "$status $concl" = "completed success" ] || no "the queue's run $id is $status, $concl"
[ "$attempt" = 1 ] || no "the queue's run $id is green on attempt $attempt, not its first"
gate="$(gh_retry gh api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=all&per_page=100" --jq '.jobs[] | select(.name == "gate") | .conclusion')" || no "the jobs of run $id could not be read"
[ "$gate" = success ] || no "the queue's run $id has no green \`gate\`"
echo "reason=the queue's run $id is green"
echo proven=true
