#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# release-check.yml's full-green: the commit is on main and the full tier is
# green on it.
#
#   scripts/ci-full-green.sh <sha>     # REPO=<owner/name>, GH_TOKEN for gh
#   scripts/ci-full-green.sh --want    # the table below
#
# Only runs from main's own triggers count, never a pull request's. A suite
# main skipped because the queue ran it counts only if ci-reuse.sh, run here,
# proves it again. The reuse job's name is mirrored on the hosts (lem-green):
# do not rename it. Exit 0: green; 1: not; 2: usage.

set -uo pipefail

GH="${GH:-gh}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
REUSE="${REUSE:-$(dirname "$0")/ci-reuse.sh}"

# <workflow file>|<its suite for ci-reuse.sh, or - (never reused)>|<jobs that must be green; ';' between>
want() {
  cat <<'WANT'
runtime-e2e.yml|runtime|runtime-e2e verdict
e2e.yml|-|e2e verdict
go.yml|go|go verdict
bundle.yml|bundle|bundle verdict
installer.yml|installer|installer verdict
macos.yml|macos|darwin unit tests (macos-15 arm64)
macos-installer.yml|macos_installer|macos-installer verdict
dashboard.yml|-|dashboard
ci.yml|-|license-headers
WANT
}

[ "${1:-}" = --want ] && { want; exit 0; }
SHA="${1:-}"
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo "usage: REPO=<owner/name> scripts/ci-full-green.sh <40-hex sha> | --want" >&2
  exit 2
fi

api() { "$GH" api "$@"; }

st="$(api "repos/$REPO/compare/main...$SHA" | jq -r .status)" || { echo "full-green: no comparison with main" >&2; exit 1; }
case "$st" in identical | behind) ;; *) echo "full-green: $SHA is not on main ($st)" >&2; exit 1 ;; esac
runs="$(api --paginate "repos/$REPO/actions/runs?head_sha=$SHA&per_page=100" | jq -r '.workflow_runs[]
  | select(.event == "push" or .event == "schedule" or .event == "workflow_dispatch")
  | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at] | @tsv')" || { echo "full-green: no run list" >&2; exit 1; }
printf '%s\n' "$runs"
missing=0
while IFS='|' read -r wf suite jobs; do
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
