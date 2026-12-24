#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# release-check.yml's full-green: the commit is on main and the full tier is
# green on it.
#
#   scripts/ci-full-green.sh <sha> [<tag>]   # REPO=<owner/name>, GH_TOKEN for gh
#   scripts/ci-full-green.sh --want          # the table below
#   scripts/ci-full-green.sh --full-want     # the jobs a run of full.yml must hold (ci-table.txt)
#   scripts/ci-full-green.sh --run <run>     # full.yml's own verdict on that run, which is its own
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
TABLE="${CI_TABLE:-$(dirname "$0")/ci-table.txt}"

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

full_want() { awk '$1 == "job" && $2 != "pull" {sub(/^job +[a-z]+ +[^ ]+ +/, ""); print}' "$TABLE"; }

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
[ "$(full_want | grep -cx 'full verdict')" = 1 ] || { echo "full-green: $TABLE does not name the jobs of full.yml" >&2; exit 1; }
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
# full_jobs WANTED: a run's jobs (name<TAB>conclusion) on stdin; says what is wrong.
# Skipped, a called suite's own verdict alone is let by: full.yml's takes its place.
full_jobs() {
  awk -F'\t' '
    NR == FNR {want[$0]; next}
    $1 in want {n[$1]++}
    $2 == "success" || $2 == "skipped" && $1 ~ /^[a-z0-9-]+ \/ [a-z0-9-]+ verdict$/ {next}
    {print "\"" $1 "\" is " $2}
    END {for (j in want) if (n[j] != 1) print "\"" j "\" is there " n[j] + 0 " times, not once"}' <(printf '%s\n' "$1") -
}
api() { "$GH" api "$@"; }

if [ "${1:-}" = --run ]; then
  [[ "${2:-}" =~ ^[0-9]+$ ]] && [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "usage: REPO=<owner/name> scripts/ci-full-green.sh --run <run>" >&2; exit 2; }
  # GitHub's list can be some seconds behind the jobs that have just ended.
  for wait in 5 10 20 40 0; do
    got="$(api --paginate "repos/$REPO/actions/runs/$2/jobs?filter=latest&per_page=100" | jq -r '.jobs[] | select(.name != "full verdict") | [.name, (.conclusion // "-")] | @tsv')" &&
      bad="$(full_jobs "$(full_want | grep -vx 'full verdict')" <<<"$got")" || bad="its jobs could not be read"
    [ -n "$bad" ] || { echo "full-green: run $2 holds every job of scripts/ci-table.txt, green"; exit 0; }
    sleep "${FULL_GREEN_WAIT:-$wait}"
  done
  echo "full-green: run $2: $(paste -sd';' - <<<"$bad")" >&2
  exit 1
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

st="$(api "repos/$REPO/compare/main...$SHA" | jq -r .status)" || { echo "full-green: no comparison with main" >&2; exit 1; }
case "$st" in identical | behind) ;; *) echo "full-green: $SHA is not on main ($st)" >&2; exit 1 ;; esac
runs="$(api --paginate "repos/$REPO/actions/runs?head_sha=$SHA&per_page=100" | jq -r '.workflow_runs[]
  | select(.event == "push" or .event == "schedule" or .event == "workflow_dispatch")
  | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .event, (.head_sha // "-"), (.run_attempt // "-" | tostring), (.head_branch // "-")] | @tsv')" || { echo "full-green: no run list" >&2; exit 1; }
printf '%s\n' "$runs"

full="$(awk -F'\t' -v s="$SHA" '$1 == ".github/workflows/full.yml" && $7 == s && $9 == "main"' <<<"$runs" | sort -t$'\t' -k5,5r -k2,2nr | sed -n 1p)"
if [ -n "$full" ]; then
  IFS=$'\t' read -r _ id status concl _ _ _ attempt _ <<<"$full"
  no() { echo "full-green: full.yml run $id, the newest on $SHA, $*" >&2; exit 1; }
  [ "$status" = completed ] || no "is $status: wait for it, then re-run this job"
  [ "$concl" = success ] || no "ended $concl"
  [ "$attempt" = 1 ] || no "is green on attempt $attempt, not its first: start a new run (gh workflow run full.yml) or tag the newest green commit"
  got="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=all&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" || no "has no job list"
  bad="$(full_jobs "$(full_want)" <<<"$got")" || no "has jobs that cannot be read"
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
