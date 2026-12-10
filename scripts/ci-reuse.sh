#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Whether a full-tier suite's result on a pull request stands for main's run
# of the commit that merged it: the same files, already tested green.
#
#   scripts/ci-reuse.sh <suite> <sha>     # REPO=<owner/name>, GH_TOKEN for gh
#
# <suite> is one of: runtime go bundle installer macos macos_installer.
# Prints proven=true|false and reason=<why> ($GITHUB_OUTPUT's format); with
# proven=true also pr=, run= and tree=. A verdict exits 0, a usage error 2.
#
# It fails closed: whatever it cannot prove, an API error included, is
# proven=false, and main runs the suite. Every part of the proof is needed:
#   1. <sha> is the merge commit (merge_commit_sha) of exactly one merged
#      pull request into main, whose head is a branch of this repository.
#      A fork's pull request is never reused: its run's files came from
#      outside, and such runs are rare enough to run again.
#   2. A run of gate.yml on that pull request, event pull_request, on its
#      last head (head_sha, head branch and head repository the pull
#      request's), completed, conclusion success, its `gate` job green.
#      A cancelled or failed run proves nothing.
#   3. That run's plan job uploaded the artifact gate-tested-tree-<tree>,
#      <tree> being the tree of the merge commit the run checked out
#      (refs/pull/N/merge, the same in every job of the run), and <tree> is
#      <sha>'s tree. Equal trees are equal files, so whatever main moved or
#      however the pull request was merged, nothing main holds went
#      untested; main having moved since the run makes the trees differ.
#   4. In that run, every job of the suite (named as gate.yml calls it)
#      green. A pull request that ran the gate only has them skipped.
# release-check.yml's full-green runs this same check itself for a commit
# whose main run skipped a suite on its strength.
# ---------------------------------------------------------------------------

set -uo pipefail

SUITE="${1:-}"
SHA="${2:-}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
GH="${GH:-gh}"

# The suite's jobs in a gate.yml run on a pull request (gate.yml's jobs, and
# the called workflows' as `<caller> / <job>`), one a line.
jobs_of() {
  case "$1" in
    runtime)
      printf '%s\n' 'runtime (chromium 1/4)' 'runtime (chromium 2/4)' 'runtime (chromium 3/4)' 'runtime (chromium 4/4)' \
        'runtime-full / runtime-e2e (webkit 1/2)' 'runtime-full / runtime-e2e (webkit 2/2)' \
        'runtime-full / runtime-e2e (firefox 1/2)' 'runtime-full / runtime-e2e (firefox 2/2)' ;;
    go) printf '%s\n' 'go-full / go' 'go-full / go (tmux 3.8)' 'go-full / go (tmux 3.2a)' ;;
    bundle) printf '%s\n' 'bundle / bundle (part 1)' 'bundle / bundle (part 2)' ;;
    installer)
      printf '%s\n' 'installer / installer (debian12)' 'installer / installer (ubuntu2204)' \
        'installer / installer (alma9)' 'installer / release pipeline' ;;
    macos) printf '%s\n' 'macos / darwin unit tests (macos-15 arm64)' ;;
    macos_installer)
      printf '%s\n' 'macos-installer / test releases with the darwin tarball (ubuntu)' \
        'macos-installer / install, both LaunchAgents, uninstall (macos-15 arm64)' \
        "macos-installer / curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)" ;;
    *) return 1 ;;
  esac
}

if ! jobs_of "$SUITE" >/dev/null || ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-reuse.sh <runtime|go|bundle|installer|macos|macos_installer> <40-hex sha>" >&2
  exit 2
fi

no() {
  echo "proven=false"
  echo "reason=$*"
  exit 0
}
api() { "$GH" api "$1" 2>/dev/null; }
hex40() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }

tree="$(api "repos/$REPO/git/commits/$SHA" | jq -r '.tree.sha // empty' 2>/dev/null)"
hex40 "$tree" || no "no tree for $SHA"

pulls="$(api "repos/$REPO/commits/$SHA/pulls" | jq -c --arg sha "$SHA" \
  '[.[] | select(.merged_at != null and .merge_commit_sha == $sha and .base.ref == "main")]' 2>/dev/null)" ||
  no "no pull request list for $SHA"
[ "$(jq length <<<"$pulls")" = 1 ] || no "$SHA is the merge of $(jq length <<<"$pulls" 2>/dev/null || echo no) pull requests into main, not one"
pr="$(jq -r '.[0].number' <<<"$pulls")"
head="$(jq -r '.[0].head.sha' <<<"$pulls")"
ref="$(jq -r '.[0].head.ref' <<<"$pulls")"
from="$(jq -r '.[0].head.repo.full_name // empty' <<<"$pulls")"
[ "$from" = "$REPO" ] || no "pull request #$pr is from ${from:-a deleted repository}, not a branch of $REPO"
hex40 "$head" || no "pull request #$pr has no head"

runs="$(api "repos/$REPO/actions/workflows/gate.yml/runs?head_sha=$head&event=pull_request&per_page=100" | jq -r \
  --arg head "$head" --arg ref "$ref" --arg repo "$REPO" \
  '.workflow_runs | sort_by(.created_at) | reverse | .[]
   | select(.path == ".github/workflows/gate.yml" and .event == "pull_request" and .head_sha == $head
            and .head_branch == $ref and .head_repository.full_name == $repo
            and .status == "completed" and .conclusion == "success")
   | .id' 2>/dev/null)" || no "no gate.yml runs for #$pr"
[ -n "$runs" ] || no "no green gate.yml run on #$pr's head $head"

mapfile -t want < <(jobs_of "$SUITE")
why=""
for run in $runs; do
  [[ "$run" =~ ^[0-9]+$ ]] || continue
  arts="$(api "repos/$REPO/actions/runs/$run/artifacts?per_page=100" | jq -r '.artifacts[].name' 2>/dev/null)" ||
    { why="run $run: no artifact list"; continue; }
  if ! grep -qxF "gate-tested-tree-$tree" <<<"$arts"; then
    t="$(grep -m1 -oE '^gate-tested-tree-[0-9a-f]{40}$' <<<"$arts" | cut -d- -f4)"
    why="run $run tested tree ${t:-unrecorded}, $SHA has $tree"
    continue
  fi
  got="$(api "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100" |
    jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv' 2>/dev/null)" || { why="run $run: no job list"; continue; }
  green() { awk -F'\t' -v j="$1" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got"; }
  green gate || { why="run $run: its gate job is not green"; continue; }
  miss=""
  for j in "${want[@]}"; do green "$j" || { miss="$j"; break; }; done
  [ -z "$miss" ] || { why="run $run: \"$miss\" is not green (the plan did not ask for $SUITE, or it failed)"; continue; }
  echo "proven=true"
  echo "reason=gate.yml run $run on #$pr tested tree $tree, $SUITE green"
  echo "pr=$pr"
  echo "run=$run"
  echo "tree=$tree"
  exit 0
done
no "${why:-no run proves it}"
