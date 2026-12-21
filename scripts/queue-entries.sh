#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# In a merge queue run: every entry of the group (each first-parent merge
# commit from the base branch to HEAD) is a pull request whose newest
# pull_request Gate run was created after the pull request's last change of
# base. A pull request retargeted after its run passed carries a green gate
# for the merge into another branch: its pull request-only checks (the
# burn-in of new specs) never ran against this one, and the queue's tier
# does not run them. Refused, as are no such run and GitHub unreadable after
# three tries of a call (scripts/lib/gh-retry.sh).
#
#   GH_TOKEN=... REPO=<owner/name> BASE_REF=refs/heads/<branch> scripts/queue-entries.sh
#
# Run in the checkout of the queue's head, with refs/remotes/origin/<branch>
# fetched (gate.yml's plan step does). The evidence is GitHub's: a run's
# creation time and the pull request's BaseRefChangedEvent, which nothing in
# the pull request's files can write.

set -euo pipefail
# shellcheck source=lib/gh-retry.sh
. "$(dirname "$0")/lib/gh-retry.sh"

no() { echo "queue-entries: $*" >&2; [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Queue entry refused::$*" >&2; exit 1; }
[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "queue-entries: REPO is '${REPO:-}'" >&2; exit 2; }
[[ "${BASE_REF:-}" =~ ^refs/heads/[A-Za-z0-9._/-]+$ ]] || { echo "queue-entries: BASE_REF is '${BASE_REF:-}'" >&2; exit 2; }
branch="${BASE_REF#refs/heads/}"
base="$(git merge-base HEAD "refs/remotes/origin/$branch")" || no "no merge base with $branch"
entries="$(git rev-list --first-parent "$base..HEAD")"
[ -n "$entries" ] || no "no entry between $branch and HEAD"

QUERY='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){timelineItems(itemTypes:[BASE_REF_CHANGED_EVENT],last:1){nodes{... on BaseRefChangedEvent{createdAt}}}}}}'
for c in $entries; do
  read -r _ p1 p2 extra <<<"$(git rev-list --parents -n 1 "$c")"
  [ -n "${p2:-}" ] && [ -z "${extra:-}" ] || no "$c is not the merge commit of one pull request"
  n="$(git log -1 --format=%s "$c" | sed -nE 's/^Merge pull request #([0-9]+) from .+$/\1/p')"
  [[ "$n" =~ ^[0-9]+$ ]] || no "$c names no pull request"
  pr="$(gh_retry gh api "repos/$REPO/pulls/$n" --jq '[.head.sha, .base.ref] | @tsv')" || no "pull request $n could not be read"
  IFS=$'\t' read -r head prbase <<<"$pr"
  [ "$head" = "$p2" ] || no "pull request $n's head is $head, not the $p2 this entry merges"
  [ "$prbase" = "$branch" ] || no "pull request $n's base is $prbase, not $branch"
  run="$(gh_retry gh api "repos/$REPO/actions/workflows/gate.yml/runs?event=pull_request&head_sha=$p2&per_page=1" \
    --jq '.workflow_runs[0] // empty | [.id, .created_at] | @tsv')" || no "the Gate runs of pull request $n could not be read"
  [ -n "$run" ] || no "pull request $n has no pull request Gate run on $p2"
  IFS=$'\t' read -r id created <<<"$run"
  [[ "$created" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || no "run $id has no creation time"
  changed="$(gh_retry gh api graphql -f query="$QUERY" -f o="${REPO%/*}" -f r="${REPO#*/}" -F n="$n" \
    --jq '.data.repository.pullRequest.timelineItems.nodes[0].createdAt // "never"')" || no "pull request $n's base changes could not be read"
  [ "$changed" = never ] || [[ "$changed" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] || no "pull request $n's base change has no time"
  if [ "$changed" != never ] && ! [[ "$created" > "$changed" ]]; then
    no "pull request $n's base changed at $changed, after its Gate run $id ($created) began: that run tested another base. Push, or close and reopen the pull request, for a run on $branch, then queue it again."
  fi
  echo "queue-entries: pull request $n: Gate run $id ($created) is newer than its last change of base ($changed)"
done
