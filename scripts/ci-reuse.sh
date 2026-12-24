#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether a full-tier suite's green result in the merge queue stands for
# main's run of the very commit the queue put on main.
#
#   scripts/ci-reuse.sh <suite> <sha>     # REPO=<owner/name>, GH_TOKEN for gh
#   scripts/ci-reuse.sh --candidate <suite> <sha>
#                                         # for a release candidate (ci-full-green.sh)
#   scripts/ci-reuse.sh --staging <suite> <sha>
#                                         # for staging alone (ci-queue-proof.sh):
#                                         # a candidate's rule, for a push that
#                                         # changes CI itself too
#
# Prints proven=true|false and reason= for $GITHUB_OUTPUT. Fails closed:
# anything it cannot prove, an API error included, is proven=false and main
# runs the suite. The evidence is what GitHub records, never what a run says
# of itself.
#
# Each check is one line ending in `# check:<name>`: the harness tests take
# each out in turn and show its forged case then passing.

set -uo pipefail

CANDIDATE=0 STAGING=0
case "${1:-}" in
  --candidate) CANDIDATE=1; shift ;;
  --staging) CANDIDATE=1 STAGING=1; shift ;;
esac
SUITE="${1:-}"
SHA="${2:-}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
GH="${GH:-gh}"

# The suite's jobs in a gate.yml run; a called workflow's as `<caller> / <job>`.
# Each by its own name, every shard: a Gate run has no job that sums a suite up.
# The harness tests hold the names to the workflows'.
jobs_of() {
  case "$1" in
    runtime)
      printf 'runtime (chromium %s/8)\n' 1 2 3 4 5 6 7 8
      printf 'runtime-full / runtime-e2e (webkit %s/6)\n' 1 2 3 4 5 6
      printf 'runtime-full / runtime-e2e (firefox %s/4)\n' 1 2 3 4 ;;
    go) printf 'go-full / %s\n' 'go' 'go -race (control plane, protocol)' 'go -race (engine, installer)' 'go -race (terminal holder, screen)' 'go (harness tests)' ;;
    bundle) printf 'bundle / bundle (part %s)\n' 1 2 3 4 5 ;;
    installer) printf 'installer / %s\n' 'installer (debian12, ubuntu2204, alma9)' 'release pipeline' ;;
    macos) printf '%s\n' 'macos / darwin unit tests (macos-15 arm64)' ;;
    macos_installer)
      printf 'macos-installer / %s\n' 'test releases with the darwin tarball (ubuntu)' 'install, both LaunchAgents, uninstall (macos-15 arm64)' \
        "curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)" ;;
    # Main reuses it only when the queue ran every lane, Firefox and WebKit
    # included. A release candidate takes the lanes every planned run has;
    # where the plan asked for the engines too, check:suite-jobs and gate hold
    # them.
    e2e)
      printf 'e2e / e2e (%s)\n' 'chromium:1/6' 'chromium:2/6' 'chromium:3/6' 'chromium:4/6' 'chromium:5/6' 'chromium:6/6' \
        'probe:1/4' 'probe:2/4' 'probe:3/4 probe:4/4' 'lock:1/3' 'lock:2/3' 'lock:3/3' 'samesite:1/3' 'samesite:2/3 allowance' 'samesite:3/3' 'cut'
      [ "${CANDIDATE:-0}" = 1 ] ||
        printf 'e2e / e2e (%s)\n' 'firefox:1/3 webkit:1/3' 'firefox:2/3 webkit:2/3' 'firefox:3/3 webkit:3/3' ;;
    # Never reused on main: only a release candidate takes the queue's run.
    dashboard) [ "${CANDIDATE:-0}" = 1 ] && printf '%s\n' dashboard ;;
    license-headers) [ "${CANDIDATE:-0}" = 1 ] && printf '%s\n' license-headers ;;
    *) return 1 ;;
  esac
}

if ! jobs_of "$SUITE" >/dev/null || ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-reuse.sh [--candidate|--staging] <runtime|go|bundle|installer|macos|macos_installer|e2e> <40-hex sha>" >&2
  echo "       (--candidate and --staging also take dashboard and license-headers)" >&2
  exit 2
fi

no() {
  echo "proven=false"
  echo "reason=$*"
  exit 0
}
ERR="$(mktemp)"
trap 'rm -f "$ERR"' EXIT
api() { "$GH" api "$@" 2>"$ERR"; }
apierr() { tr '\n' ' ' <"$ERR" | cut -c1-200; }
hex40() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }

c="$(api "repos/$REPO/git/commits/$SHA")" || no "no commit $SHA: $(apierr)"
tree="$(jq -r '.tree.sha // empty' <<<"$c" 2>/dev/null)"
hex40 "$tree" || no "no tree for $SHA"

# 1. Exactly one push of this commit to main, by the merge queue: a merge
# outside the queue or a direct push is never reused.
a="$(api --paginate "repos/$REPO/activity?ref=refs/heads/main&activity_type=merge_queue_merge&per_page=100")" ||
  no "no activity list for main: $(apierr)"
mapfile -t pushes < <(jq -r --arg sha "$SHA" '.[]? | select(.after == $sha) | [.activity_type, .ref, .before] | join(" ")' <<<"$a" 2>/dev/null)
[ "${#pushes[@]}" = 1 ] || no "$SHA came to main in ${#pushes[@]} merge queue pushes, not one (merged outside the queue?)"  # check:one-push
read -r kind pref before <<<"${pushes[0]:-}"
[ "$kind" = merge_queue_merge ] || no "$SHA came to main by ${kind:-nothing}, not the merge queue"  # check:queue-push
[ "$pref" = refs/heads/main ] || no "the push of $SHA was to ${pref:-no ref}, not main"  # check:main
hex40 "$before" || no "the queue's push of $SHA has no commit before it"  # check:before

# 2. The whole group the push brought, not only the last pull request's
# merge; a change to CI itself gets a full run on main, which staging alone
# does not wait for.
d="$(api "repos/$REPO/compare/$before...$SHA")" || no "no diff for $before...$SHA: $(apierr)"
[ "$(jq -r '.status' <<<"$d" 2>/dev/null)" = ahead ] || no "$SHA is not ahead of $before, main before the queue's push"  # check:ahead
# A renamed file under its old name too: a move out of scripts/ changes it.
mapfile -t files < <(jq -r '.files[]? | .filename, (.previous_filename // empty)' <<<"$d" 2>/dev/null)
[ "${#files[@]}" -gt 0 ] && [ "${#files[@]}" -lt 300 ] || no "the push's diff lists ${#files[@]} files (none, or perhaps cut short)"  # check:file-count
[ "$STAGING" = 1 ] ||
! grep -qE '^(\.github|scripts)/' <<<"$(printf '%s\n' "${files[@]}")" || no "the push changes CI itself (.github/ or scripts/): main runs everything"  # check:not-ci

# 3. The newest gate.yml run on this very commit, of any event: a later red
# run, or one by hand, beats the queue's. Its workflows must be bound to the
# queue branch at this sha.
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

# 4. Its verdict, the suite's jobs, and the plan job's record of the tree.
[ "$(jq -r '.conclusion' <<<"$o")" = success ] || no "gate.yml run $run, the newest on $SHA, ended $(jq -r '.conclusion' <<<"$o")"  # check:success
j="$(api --paginate "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100")" || no "no job list for run $run: $(apierr)"
got="$(jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv' <<<"$j" 2>/dev/null)" || no "an unreadable job list for run $run"
green() { awk -F'\t' -v j="$1" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got"; }
green gate || no "run $run: its gate job is not green"  # check:gate
mapfile -t want < <(jobs_of "$SUITE")
# A change to CI needs every browser, and may itself have dropped one.
if [ "$STAGING $SUITE" = "1 e2e" ] && grep -qE '^(\.github|scripts)/' <<<"$(printf '%s\n' "${files[@]}")"; then
  mapfile -t want < <(CANDIDATE=0 jobs_of e2e)
fi
for w in "${want[@]}"; do green "$w" || no "run $run: \"$w\" is not green (the plan did not ask for $SUITE, or it failed)"; done  # check:suite
for w in "${want[@]}"; do [[ "$w" != *" / "* ]] || ! awk -F'\t' -v p="${w%% / *} / " 'index($1, p) == 1 && $2 != "success" && $2 != "skipped" {f = 1} END {exit !f}' <<<"$got" || no "run $run: a job of ${w%% / *} ended neither green nor skipped"; done  # check:suite-jobs
# A called workflow's own reuse job skips its jobs on a proof from elsewhere:
# in the queue it never runs, and a run where it did tested nothing itself.
for w in "${want[@]}"; do [[ "$w" != *" / "* ]] || ! awk -F'\t' -v p="${w%% / *} / reuse" 'index($1, p) == 1 && $2 != "skipped" {f = 1} END {exit !f}' <<<"$got" || no "run $run: ${w%% / *} took its result from a reuse job, not a run of its own"; done  # check:not-reused
t="$(api --paginate "repos/$REPO/actions/runs/$run/artifacts?per_page=100")" || no "no artifact list for run $run: $(apierr)"
mapfile -t trees < <(jq -r '.artifacts[].name' <<<"$t" 2>/dev/null | grep '^gate-tested-tree-')
[ "${#trees[@]}" = 1 ] && [ "${trees[0]}" = "gate-tested-tree-$tree" ] || no "run $run recorded ${trees[*]:-no tested tree}, not gate-tested-tree-$tree alone"  # check:artifact
echo "proven=true"
echo "reason=the merge queue's gate.yml run $run tested $SHA itself, tree $tree; $SUITE green"
echo "run=$run"
echo "tree=$tree"
echo "before=$before"
