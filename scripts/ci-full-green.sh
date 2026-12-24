#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# release-check.yml's full-green: the commit is on main and the full tier is
# green on it.
#
#   scripts/ci-full-green.sh <sha> [<tag>]   # REPO=<owner/name>, GH_TOKEN for gh
#   scripts/ci-full-green.sh --want          # the table below
#   scripts/ci-full-green.sh --full-want     # the jobs a run of full.yml must hold
#   scripts/ci-full-green.sh --candidate-suites
#
# Only runs from main's own triggers count, never a pull request's. A suite
# main skipped because the queue ran it counts only if ci-reuse.sh, run here,
# proves it again. The reuse job's name is mirrored on the hosts (lem-green):
# do not rename it. Exit 0: green; 1: not; 2: usage.
#
# A release candidate (a tag of exactly the form vX.Y.Z-rc.N) need not wait
# for main's runs: a suite counts once ci-reuse.sh --candidate proves the
# merge queue's run of this very commit ran it green. Main still runs it, and
# a main run of it that has already failed sends the suite back to main's
# rule. Any other tag, or none, gets main's rule for every suite.
#
# A commit with a run of full.yml, main's one run of every suite, is judged by
# the newest such run alone, a candidate's too: it ended green on its first
# attempt, with every job of full_want green and none other than green.

set -uo pipefail

GH="${GH:-gh}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
REUSE="${REUSE:-$(dirname "$0")/ci-reuse.sh}"

# <workflow file>|<its suite for ci-reuse.sh, or - (never reused)>|<jobs that must be green; ';' between>
want() {
  cat <<'WANT'
runtime-e2e.yml|runtime|runtime-e2e verdict
e2e.yml|e2e|e2e verdict
go.yml|go|go verdict
bundle.yml|bundle|bundle verdict
installer.yml|installer|installer verdict
macos.yml|macos|darwin unit tests (macos-15 arm64)
macos-installer.yml|macos_installer|macos-installer verdict
dashboard.yml|-|dashboard
ci.yml|-|license-headers
WANT
}

full_want() {
  cat <<'WANT'
static / license-headers
dashboard / dashboard
go / go
go / go -race (control plane, protocol)
go / go -race (engine, installer)
go / go -race (terminal holder, screen)
go / go (harness tests)
runtime / runtime-e2e (chromium 1/5)
runtime / runtime-e2e (chromium 2/5)
runtime / runtime-e2e (chromium 3/5)
runtime / runtime-e2e (chromium 4/5)
runtime / runtime-e2e (chromium 5/5)
runtime / runtime-e2e (firefox 1/4)
runtime / runtime-e2e (firefox 2/4)
runtime / runtime-e2e (firefox 3/4)
runtime / runtime-e2e (firefox 4/4)
runtime / runtime-e2e (webkit 1/6)
runtime / runtime-e2e (webkit 2/6)
runtime / runtime-e2e (webkit 3/6)
runtime / runtime-e2e (webkit 4/6)
runtime / runtime-e2e (webkit 5/6)
runtime / runtime-e2e (webkit 6/6)
e2e / e2e (chromium:1/3)
e2e / e2e (chromium:2/3)
e2e / e2e (chromium:3/3)
e2e / e2e (probe:1/4)
e2e / e2e (probe:2/4)
e2e / e2e (probe:3/4 probe:4/4)
e2e / e2e (samesite:1/3)
e2e / e2e (samesite:2/3 allowance)
e2e / e2e (samesite:3/3)
e2e / e2e (cut)
e2e / e2e (lock:1/2)
e2e / e2e (lock:2/2)
e2e / e2e (firefox:1/3 webkit:1/3)
e2e / e2e (firefox:2/3 webkit:2/3)
e2e / e2e (firefox:3/3 webkit:3/3)
e2e / e2e full size (chromium)
e2e / e2e full size (firefox webkit)
e2e / e2e full size (probe samesite)
bundle / bundle (part 1)
bundle / bundle (part 2)
bundle / bundle (part 3)
bundle / bundle (part 4)
bundle / bundle (part 5)
installer / installer (debian12, ubuntu2204, alma9)
installer / release pipeline
macos / darwin unit tests (macos-15 arm64)
macos-installer / test releases with the darwin tarball (ubuntu)
macos-installer / install, both LaunchAgents, uninstall (macos-15 arm64)
macos-installer / curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)
full verdict
WANT
}

# The queue's suite for each workflow, for a candidate.
candidate_suite() {
  case "$1" in
    runtime-e2e.yml) echo runtime ;;
    e2e.yml) echo e2e ;;
    go.yml) echo go ;;
    bundle.yml) echo bundle ;;
    installer.yml) echo installer ;;
    macos.yml) echo macos ;;
    macos-installer.yml) echo macos_installer ;;
    dashboard.yml) echo dashboard ;;
    ci.yml) echo license-headers ;;
    *) return 1 ;;
  esac
}

[ "${1:-}" = --want ] && { want; exit 0; }
[ "${1:-}" = --full-want ] && { full_want; exit 0; }
# Each workflow and the queue's suite that proves it for a candidate
# (scripts/ci-queue-proof.sh asks the queue for the same suites for staging).
if [ "${1:-}" = --candidate-suites ]; then
  want | while IFS='|' read -r wf _; do
    cs="$(candidate_suite "$wf")" || { echo "full-green: $wf has no suite in candidate_suite: add it there" >&2; exit 1; }
    echo "$wf|$cs"
  done
  exit
fi
SHA="${1:-}"
TAG="${2:-}"
candidate=0
# release-publish.sh's candidate form, whole: anything else is a stable tag.
[[ "$TAG" =~ ^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})-rc\.[1-9][0-9]{0,8}$ ]] && candidate=1
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-full-green.sh <40-hex sha> [<tag>] | --want | --full-want" >&2
  exit 2
fi

api() { "$GH" api "$@"; }

st="$(api "repos/$REPO/compare/main...$SHA" | jq -r .status)" || { echo "full-green: no comparison with main" >&2; exit 1; }
case "$st" in identical | behind) ;; *) echo "full-green: $SHA is not on main ($st)" >&2; exit 1 ;; esac
runs="$(api --paginate "repos/$REPO/actions/runs?head_sha=$SHA&per_page=100" | jq -r '.workflow_runs[]
  | select(.event == "push" or .event == "schedule" or .event == "workflow_dispatch")
  | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .event, (.head_sha // "-"), (.run_attempt // "-" | tostring), (.head_branch // "-")] | @tsv')" || { echo "full-green: no run list" >&2; exit 1; }
printf '%s\n' "$runs"

# full_jobs: a run's jobs (name<TAB>conclusion) on stdin; says what is wrong.
# Skipped, a call's reuse job and its own verdict alone are let by: full.yml
# never asks the one, and its verdict takes the place of the other.
full_jobs() {
  awk -F'\t' '
    NR == FNR {want[$0]; next}
    $1 in want {n[$1]++}
    $2 == "success" || $2 == "skipped" && $1 ~ /^[a-z0-9-]+ \/ (reuse|[a-z0-9-]+ verdict)$/ {next}
    {print "\"" $1 "\" is " $2}
    END {for (j in want) if (n[j] != 1) print "\"" j "\" is there " n[j] + 0 " times, not once"}' <(full_want) -
}
full="$(awk -F'\t' -v s="$SHA" '$1 == ".github/workflows/full.yml" && $7 == s && $9 == "main"' <<<"$runs" | sort -t$'\t' -k5,5r -k2,2nr | sed -n 1p)"
if [ -n "$full" ]; then
  IFS=$'\t' read -r _ id status concl _ _ _ attempt _ <<<"$full"
  no() { echo "full-green: full.yml run $id, the newest on $SHA, $*" >&2; exit 1; }
  [ "$status" = completed ] || no "is $status: wait for it, then re-run this job"
  [ "$concl" = success ] || no "ended $concl"
  [ "$attempt" = 1 ] || no "is green on attempt $attempt, not its first: start a new run (gh workflow run full.yml)"
  got="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=all&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" || no "has no job list"
  bad="$(full_jobs <<<"$got")" || no "has jobs that cannot be read"
  [ -z "$bad" ] || no "does not hold every job green: $(paste -sd';' - <<<"$bad")"
  echo "full-green: full.yml run $id is green on $SHA, every job of it"
  exit 0
fi

missing=0
[ "$candidate" = 0 ] || echo "full-green: $TAG is a release candidate: a suite the merge queue ran green on $SHA counts"
# A merge whose message says to skip CI starts none of main's runs, while
# the queue's run of it stands: a candidate needs main's runs started.
if [ "$candidate" = 1 ] && [ -z "$runs" ]; then
  echo "full-green: main has no run of $SHA at all: a candidate needs main's runs started" >&2
  exit 1
fi
# running_red WORKFLOW: a main run of it still going with a job that has
# already ended other than green or skipped (or whose jobs cannot be read).
running_red() {
  local id bad
  for id in $(awk -F'\t' -v w=".github/workflows/$1" '$1 == w && $3 != "completed" {print $2}' <<<"$runs"); do
    bad="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100" |
      jq -rs 'if length > 0 and all(.[]; (.jobs | type) == "array")
        then [.[].jobs[] | select(.conclusion != null and .conclusion != "success" and .conclusion != "skipped") | .name + " (" + .conclusion + ")"] | first // empty
        else "no jobs list" end')" ||
      { echo "$id (its jobs cannot be read)"; return; }
    # An answer with no page, or a page with no jobs list, says nothing.
    [ "$bad" != "no jobs list" ] || { echo "$id (no jobs list in the answer)"; return; }
    [ -z "$bad" ] || { echo "$id, still going: $bad"; return; }
  done
}
while IFS='|' read -r wf suite jobs; do
  if [ "$candidate" = 1 ] && cs="$(candidate_suite "$wf")"; then
    if ! awk -F'\t' -v w=".github/workflows/$wf" '$1 == w && $6 == "push" {f = 1} END {exit !f}' <<<"$runs"; then
      echo "full-green: $wf: main's push started no run of it on $SHA: a candidate needs main's runs started" >&2
      missing=1
      continue
    fi
    red="$(awk -F'\t' -v w=".github/workflows/$wf" '$1 == w && $3 == "completed" && $4 != "success" {print $2 " (" $4 ")"; exit}' <<<"$runs")"
    [ -n "$red" ] || red="$(running_red "$wf")"  # red-while-running
    proof="$(REPO="$REPO" GH="$GH" bash "$REUSE" --candidate "$cs" "$SHA")" || proof="proven=false"
    if [ -n "$red" ]; then
      echo "full-green: $wf: main's run $red did not pass: main's rule decides"
    elif grep -qx 'proven=true' <<<"$proof"; then
      echo "full-green: $wf: proven in the merge queue for this candidate ($(sed -n 's/^reason=//p' <<<"$proof")); main's run not awaited"
      continue
    else
      echo "full-green: $wf: not proven in the merge queue ($(sed -n 's/^reason=//p' <<<"$proof")): main's rule decides"
    fi
  fi
  id="$(awk -F'\t' -v w=".github/workflows/$wf" '$1 == w && $3 == "completed" && $4 == "success" {print $5 "\t" $2}' <<<"$runs" | sort -r | head -1 | cut -f2)"
  if [ -z "$id" ]; then
    echo "full-green: no green run of $wf on $SHA" >&2
    missing=1
    continue
  fi
  got="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" ||
    { echo "full-green: no jobs of run $id" >&2; missing=1; continue; }
  all="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=all&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" ||
    { echo "full-green: no job history of run $id" >&2; missing=1; continue; }
  # A matrix skipped whole keeps its unexpanded name (it holds `${{`).
  unx="$(printf '%s\n%s\n' "$got" "$all" | awk -F'\t' 'index($1, "${{") && $2 != "skipped" {print $1; exit}')"
  if [ -n "$unx" ]; then
    echo "full-green: $wf run $id has \"$unx\" ended other than skipped" >&2
    missing=1
    continue
  fi
  bad="$(awk -F'\t' 'NF && $2 != "success" && $2 != "skipped" {print $1 " (" $2 ")"; exit}' <<<"$got")"
  if [ -n "$bad" ]; then
    echo "full-green: $wf run $id has \"$bad\" neither green nor skipped" >&2
    missing=1
    continue
  fi
  rj="reuse / tested on its pull request? ($suite)"
  IFS=';' read -ra wanted <<<"$jobs"
  short=()
  for j in "${wanted[@]}"; do
    awk -F'\t' -v j="$j" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got" || short+=("$j")
  done
  mapfile -t skips < <(awk -F'\t' -v r="$rj" '$2 == "skipped" && $1 != r && $1 != "reuse" {print $1}' <<<"$got")
  [ "${#short[@]}" = 0 ] && [ "${#skips[@]}" = 0 ] && continue
  refuse() {
    for j in "${short[@]}" "${skips[@]}"; do echo "full-green: $wf run $id has no green job \"$j\"" >&2; done
    echo "full-green: $wf: $*" >&2
    missing=1
  }
  [ "$suite" != - ] || { refuse "never reused: main must run it"; continue; }
  # The queue never runs e2e's full sizes: no proof of it stands for them.
  full="$(printf '%s\n' "${skips[@]}" | grep -m1 '^e2e full size ' || true)"
  [ -z "$full" ] || { refuse "\"$full\" skipped: the full sizes are main's to run"; continue; }
  # Each listed job it lacks skipped (a verdict never counts skipped)...
  skipped=1
  for j in "${short[@]}"; do
    [[ "$j" != *" verdict" ]] && awk -F'\t' -v j="$j" '$1 == j && $2 == "skipped" {f = 1} END {exit !f}' <<<"$got" && continue
    skipped=0
  done
  [ "$skipped" = 1 ] || { refuse "not skipped but missing or failed"; continue; }
  # ...on its reuse job's verdict...
  awk -F'\t' -v j="$rj" '$1 == j {n++; if ($2 != "success") f = 1} END {exit f || !n}' <<<"$got" ||
    { refuse "its job \"$rj\" did not succeed"; continue; }
  # ...and in no attempt run and failed: a re-run cannot turn a red into a skip.
  red="$(awk -F'\t' 'NF && $2 != "success" && $2 != "skipped" {print $1; exit}' <<<"$all")"
  [ -z "$red" ] || { refuse "an attempt of \"$red\" ran on main and did not pass: a re-run's skip does not undo it"; continue; }
  # Checked here, not taken from main's run.
  proof="$(REPO="$REPO" GH="$GH" bash "$REUSE" "$suite" "$SHA")" || proof="proven=false"
  printf '%s: %s\n' "$wf" "$proof" | tr '\n' ' '
  echo
  if grep -qx 'proven=true' <<<"$proof"; then
    echo "full-green: $wf: not run on main, proven in the merge queue for this commit ($(sed -n 's/^reason=//p' <<<"$proof"))"
    continue
  fi
  refuse "skipped, and not proven in the merge queue"
done < <(want)
exit "$missing"
