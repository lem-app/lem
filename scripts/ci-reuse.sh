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
# It fails closed: whatever it cannot prove, an API error included (its
# message kept in reason=), is proven=false, and main runs the suite. The
# evidence is what GitHub records, not what a run says of itself (review
# pr-289 S1.1); every part is needed:
#   1. <sha> is the merge commit (merge_commit_sha) of exactly one merged
#      pull request into main, whose head is a branch of this repository
#      (a fork's is never reused), and no other pull request, in any state
#      or base, was ever opened from that branch: a sibling cannot have run
#      a gate.yml of its own on the same head.
#   2. The merge changes nothing under .github/ or scripts/: CI's own
#      changes get a full run on main.
#   3. The runs of gate.yml on that head (event pull_request, the pull
#      request's head branch and repository), newest first. A run speaks
#      for this commit when GitHub's record binds it: every entry of its
#      referenced_workflows is at refs/pull/<pr>/merge with one sha, M; M's
#      tree is <sha>'s tree, its second parent the head and its first
#      parent on main. Then the run executed main's own gate.yml on main's
#      own files. Runs that are not bound (another base, an older merge)
#      are passed over; a run still going, bound or not, proves nothing yet.
#   4. The newest bound run decides (a later red run beats an earlier
#      green one): conclusion success, its `gate` job green, every
#      job of the suite green, and exactly one gate-tested-tree-<tree>
#      artifact (the plan job's record, a cross-check), naming this tree.
# Equal trees are equal files, so however the pull request was merged,
# nothing main holds went untested; main having moved since the run makes
# the trees differ. release-check.yml's full-green (scripts/ci-full-green.sh)
# runs this same check itself.
#
# Each check is one line ending in `# check:<name>`: the harness tests
# (scripts/test/harness-test.sh section 16) take each out in turn and show
# its forged case then passing.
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
ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT
# api [--paginate] PATH: the JSON (pages one after another); on failure,
# status 1 and the error in apierr.
api() { "$GH" api "$@" 2>"$ERR"; }
apierr() { tr '\n' ' ' <"$ERR" | cut -c1-200; }
hex40() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }

c="$(api "repos/$REPO/git/commits/$SHA")" || no "no commit $SHA: $(apierr)"
tree="$(jq -r '.tree.sha // empty' <<<"$c" 2>/dev/null)"
parent="$(jq -r '.parents[0].sha // empty' <<<"$c" 2>/dev/null)"
hex40 "$tree" && hex40 "$parent" || no "no tree or first parent for $SHA"

p="$(api "repos/$REPO/commits/$SHA/pulls")" || no "no pull request list for $SHA: $(apierr)"
pulls="$(jq -c --arg sha "$SHA" '[.[] | select(.merged_at != null and .merge_commit_sha == $sha and .base.ref == "main")]' <<<"$p" 2>/dev/null)" ||
  no "an unreadable pull request list for $SHA"
[ "$(jq length <<<"$pulls")" = 1 ] || no "$SHA is the merge of $(jq length <<<"$pulls") pull requests into main, not one"
pr="$(jq -r '.[0].number' <<<"$pulls")"
head="$(jq -r '.[0].head.sha' <<<"$pulls")"
ref="$(jq -r '.[0].head.ref' <<<"$pulls")"
from="$(jq -r '.[0].head.repo.full_name // empty' <<<"$pulls")"
[[ "$pr" =~ ^[0-9]+$ ]] && hex40 "$head" && [ -n "$ref" ] || no "pull request #$pr has no head"
[ "$from" = "$REPO" ] || no "pull request #$pr is from ${from:-a deleted repository}, not a branch of $REPO"  # check:same-repo

s="$(api --paginate "repos/$REPO/pulls?head=${REPO%%/*}:$ref&state=all&per_page=100")" || no "no pull requests from $ref: $(apierr)"
mapfile -t siblings < <(jq -r '.[].number' <<<"$s" 2>/dev/null)
[ "${#siblings[@]}" = 1 ] && [ "${siblings[0]}" = "$pr" ] || no "$ref is the head of pull requests ${siblings[*]:-none}, not #$pr alone"  # check:one-pr-from-head

d="$(api "repos/$REPO/compare/$parent...$SHA")" || no "no diff for $SHA: $(apierr)"
mapfile -t files < <(jq -r '.files[]?.filename' <<<"$d" 2>/dev/null)
[ "${#files[@]}" -gt 0 ] && [ "${#files[@]}" -lt 300 ] || no "the merge's diff lists ${#files[@]} files (none, or perhaps cut short)"
! printf '%s\n' "${files[@]}" | grep -qE '^(\.github|scripts)/' || no "the merge changes CI itself (.github/ or scripts/): main runs everything"  # check:not-ci

r="$(api --paginate "repos/$REPO/actions/workflows/gate.yml/runs?head_sha=$head&event=pull_request&per_page=100")" ||
  no "no gate.yml runs for #$pr: $(apierr)"
runs="$(jq -s -r --arg head "$head" --arg ref "$ref" --arg repo "$REPO" \
  '[.[].workflow_runs[]] | sort_by(.created_at) | reverse | .[]
   | select(.path == ".github/workflows/gate.yml" and .event == "pull_request" and .head_sha == $head
            and .head_branch == $ref and .head_repository.full_name == $repo)
   | [(.id | tostring), .status] | join(":")' <<<"$r" 2>/dev/null)" || no "an unreadable run list for #$pr"

mapfile -t want < <(jobs_of "$SUITE")
for rs in $runs; do
  run="${rs%%:*}"
  [[ "$run" =~ ^[0-9]+$ ]] || continue
  # A newer run on this head still going (its record perhaps not yet
  # written) may yet say otherwise: nothing is proven until it ends.
  [ "${rs#*:}" = completed ] || no "gate.yml run $run on #$pr's head is ${rs#*:}"  # check:running
  # Bound by GitHub's record to main's merge of this head (3.)?
  o="$(api "repos/$REPO/actions/runs/$run")" || no "no run $run: $(apierr)"
  mapfile -t refs < <(jq -r '.referenced_workflows[]? | .ref + " " + .sha' <<<"$o" 2>/dev/null | sort -u)
  [ "${#refs[@]}" = 1 ] || continue  # check:one-merge-commit
  m="${refs[0]#* }"
  [ "${refs[0]%% *}" = "refs/pull/$pr/merge" ] || continue  # check:this-pr
  hex40 "$m" || continue
  mc="$(api "repos/$REPO/git/commits/$m")" || no "no commit $m: $(apierr)"
  [ "$(jq -r '.tree.sha' <<<"$mc")" = "$tree" ] || continue  # check:merge-tree
  [ "$(jq -r '.parents | length' <<<"$mc")" = 2 ] && [ "$(jq -r '.parents[1].sha' <<<"$mc")" = "$head" ] || continue  # check:merge-head
  base="$(jq -r '.parents[0].sha' <<<"$mc")"
  hex40 "$base" || continue
  st="$(api "repos/$REPO/compare/$base...main")" || no "no comparison of $base with main: $(apierr)"
  case "$(jq -r '.status' <<<"$st")" in ahead | identical) ;; *) continue ;; esac  # check:base-on-main
  j="$(api --paginate "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100")" || no "no job list for run $run: $(apierr)"
  got="$(jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv' <<<"$j" 2>/dev/null)" || no "an unreadable job list for run $run"
  # The newest bound run decides (4.).
  [ "$(jq -r '.conclusion' <<<"$o")" = success ] || no "gate.yml run $run, the newest on this tree, ended $(jq -r '.conclusion' <<<"$o")"
  green() { awk -F'\t' -v j="$1" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got"; }
  green gate || no "run $run: its gate job is not green"
  for w in "${want[@]}"; do green "$w" || no "run $run: \"$w\" is not green (the plan did not ask for $SUITE, or it failed)"; done
  a="$(api --paginate "repos/$REPO/actions/runs/$run/artifacts?per_page=100")" || no "no artifact list for run $run: $(apierr)"
  mapfile -t trees < <(jq -r '.artifacts[].name' <<<"$a" 2>/dev/null | grep '^gate-tested-tree-')
  [ "${#trees[@]}" = 1 ] && [ "${trees[0]}" = "gate-tested-tree-$tree" ] || no "run $run recorded ${trees[*]:-no tested tree}, not gate-tested-tree-$tree alone"  # check:artifact
  echo "proven=true"
  echo "reason=gate.yml run $run on #$pr tested merge $m, tree $tree; $SUITE green"
  echo "pr=$pr"
  echo "run=$run"
  echo "tree=$tree"
  exit 0
done
no "no completed gate.yml run on #$pr's head tested $SHA's tree $tree on main"
