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
# Whether a full-tier suite's result in the merge queue stands for main's
# run of the commit the queue put on main: the very commit, already tested
# green.
#
#   scripts/ci-reuse.sh <suite> <sha>     # REPO=<owner/name>, GH_TOKEN for gh
#
# <suite> is one of: runtime go bundle installer macos macos_installer.
# Prints proven=true|false and reason=<why> ($GITHUB_OUTPUT's format); with
# proven=true also run=, tree= and before=. A verdict exits 0, a usage
# error 2.
#
# It fails closed: whatever it cannot prove, an API error included (its
# message kept in reason=), is proven=false, and main runs the suite. The
# evidence is what GitHub records, not what a run says of itself; every
# part is needed:
#   1. GitHub's activity record of main holds exactly one push of <sha> by
#      the merge queue (merge_queue_merge), from `before`; <sha> is ahead of
#      it. A push of main by any other means (a merge outside the queue, a
#      direct push) is never reused.
#   2. That push changes nothing under .github/ or scripts/: the diff from
#      `before` to <sha>, every pull request of the group, not only the
#      last one's merge. CI's own changes get a full run on main.
#   3. The newest run of gate.yml on <sha> itself, of any event, decides (a
#      later red run beats an earlier green one, a later run by hand beats
#      the queue's; one still going proves nothing yet): its
#      event merge_group, its head a queue branch of main in this
#      repository, and GitHub's record binding every workflow it ran
#      (referenced_workflows) to that branch at <sha>. The queue fast-
#      forwards main to the very commit it tested, so the sha, not only the
#      tree, is the one main holds.
#   4. That run completed with success, its `gate` job green, every job of
#      the suite green, and exactly one gate-tested-tree-<tree> artifact
#      (the plan job's record, a cross-check), naming <sha>'s tree.
# release-check.yml's full-green (scripts/ci-full-green.sh) runs this same
# check itself.
#
# Each check is one line ending in `# check:<name>`: the harness tests
# (scripts/test/harness/16-ci-reuse.sh) take each out in turn and show
# its forged case then passing.
# ---------------------------------------------------------------------------

set -uo pipefail

SUITE="${1:-}"
SHA="${2:-}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
GH="${GH:-gh}"

# The suite's jobs in a gate.yml run in the queue (gate.yml's jobs, and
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
hex40 "$tree" || no "no tree for $SHA"

# 1. The queue's push of this commit to main.
a="$(api --paginate "repos/$REPO/activity?ref=refs/heads/main&activity_type=merge_queue_merge&per_page=100")" ||
  no "no activity list for main: $(apierr)"
mapfile -t pushes < <(jq -r --arg sha "$SHA" '.[]? | select(.after == $sha) | [.activity_type, .ref, .before] | join(" ")' <<<"$a" 2>/dev/null)
[ "${#pushes[@]}" = 1 ] || no "$SHA came to main in ${#pushes[@]} merge queue pushes, not one (merged outside the queue?)"  # check:one-push
read -r kind pref before <<<"${pushes[0]:-}"
[ "$kind" = merge_queue_merge ] || no "$SHA came to main by ${kind:-nothing}, not the merge queue"  # check:queue-push
[ "$pref" = refs/heads/main ] || no "the push of $SHA was to ${pref:-no ref}, not main"  # check:main
hex40 "$before" || no "the queue's push of $SHA has no commit before it"  # check:before

# 2. Everything that push brought to main.
d="$(api "repos/$REPO/compare/$before...$SHA")" || no "no diff for $before...$SHA: $(apierr)"
[ "$(jq -r '.status' <<<"$d" 2>/dev/null)" = ahead ] || no "$SHA is not ahead of $before, main before the queue's push"  # check:ahead
mapfile -t files < <(jq -r '.files[]?.filename' <<<"$d" 2>/dev/null)
[ "${#files[@]}" -gt 0 ] && [ "${#files[@]}" -lt 300 ] || no "the push's diff lists ${#files[@]} files (none, or perhaps cut short)"  # check:file-count
! printf '%s\n' "${files[@]}" | grep -qE '^(\.github|scripts)/' || no "the push changes CI itself (.github/ or scripts/): main runs everything"  # check:not-ci

# 3. The newest gate.yml run on this very commit.
# Every event's runs: a newer run of any kind on this commit (a re-run by
# hand that failed, say) beats the queue's.
r="$(api --paginate "repos/$REPO/actions/workflows/gate.yml/runs?head_sha=$SHA&per_page=100")" ||
  no "no gate.yml runs on $SHA: $(apierr)"
newest="$(jq -s -c --arg sha "$SHA" \
  '[.[].workflow_runs[] | select(.path == ".github/workflows/gate.yml" and .head_sha == $sha)] | sort_by(.created_at) | last // empty' <<<"$r" 2>/dev/null)" ||
  no "an unreadable run list for $SHA"
[ -n "$newest" ] || no "no gate.yml run on $SHA"
run="$(jq -r '.id' <<<"$newest")"
branch="$(jq -r '.head_branch // empty' <<<"$newest")"
[[ "$run" =~ ^[0-9]+$ ]] || no "a gate.yml run on $SHA with no id"
[ "$(jq -r '.event' <<<"$newest")" = merge_group ] || no "gate.yml run $run, the newest on $SHA, is a $(jq -r '.event' <<<"$newest") run, not the queue's"  # check:merge-group
[[ "$branch" == gh-readonly-queue/main/* ]] || no "gate.yml run $run is on ${branch:-no branch}, not a queue branch of main"  # check:queue-branch
[ "$(jq -r '.head_repository.full_name // empty' <<<"$newest")" = "$REPO" ] || no "gate.yml run $run is not on a branch of $REPO"  # check:same-repo
[ "$(jq -r '.status' <<<"$newest")" = completed ] || no "gate.yml run $run on $SHA is $(jq -r '.status' <<<"$newest")"  # check:running
o="$(api "repos/$REPO/actions/runs/$run")" || no "no run $run: $(apierr)"
mapfile -t refs < <(jq -r '.referenced_workflows[]? | .ref + " " + .sha' <<<"$o" 2>/dev/null | sort -u)
[ "${#refs[@]}" = 1 ] || no "run $run's workflows come from ${#refs[@]} refs or commits, not one"  # check:one-commit
[ "${refs[0]#* }" = "$SHA" ] || no "run $run's workflows are at ${refs[0]#* }, not $SHA"  # check:workflows-at-sha
[ "${refs[0]%% *}" = "refs/heads/$branch" ] || no "run $run's workflows are from ${refs[0]%% *}, not its queue branch"  # check:workflows-ref

# 4. Its verdict, the suite's jobs, its record of the tree.
[ "$(jq -r '.conclusion' <<<"$o")" = success ] || no "gate.yml run $run, the newest on $SHA, ended $(jq -r '.conclusion' <<<"$o")"  # check:success
j="$(api --paginate "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100")" || no "no job list for run $run: $(apierr)"
got="$(jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv' <<<"$j" 2>/dev/null)" || no "an unreadable job list for run $run"
green() { awk -F'\t' -v j="$1" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got"; }
green gate || no "run $run: its gate job is not green"  # check:gate
mapfile -t want < <(jobs_of "$SUITE")
for w in "${want[@]}"; do green "$w" || no "run $run: \"$w\" is not green (the plan did not ask for $SUITE, or it failed)"; done  # check:suite
t="$(api --paginate "repos/$REPO/actions/runs/$run/artifacts?per_page=100")" || no "no artifact list for run $run: $(apierr)"
mapfile -t trees < <(jq -r '.artifacts[].name' <<<"$t" 2>/dev/null | grep '^gate-tested-tree-')
[ "${#trees[@]}" = 1 ] && [ "${trees[0]}" = "gate-tested-tree-$tree" ] || no "run $run recorded ${trees[*]:-no tested tree}, not gate-tested-tree-$tree alone"  # check:artifact
echo "proven=true"
echo "reason=the merge queue's gate.yml run $run tested $SHA itself, tree $tree; $SUITE green"
echo "run=$run"
echo "tree=$tree"
echo "before=$before"
