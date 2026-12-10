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
# release-check.yml's full-green: the commit is on main and the full tier is
# green on it.
#
#   scripts/ci-full-green.sh <sha>     # REPO=<owner/name>, GH_TOKEN for gh
#   scripts/ci-full-green.sh --want    # the table below
#
# For each of main's workflows, its newest successful run on the commit
# from main's own triggers (a push, the schedule, workflow_dispatch; never a
# pull request's) must hold every job listed, green. A suite main skipped
# (reuse.yml: the pull request that merged the commit ran it green on the
# same tree) counts only when, in that run, the jobs it lacks are skipped,
# no attempt of any of them ran and failed (a re-run cannot turn a red into
# a skip), the workflow is one that may be reused, and scripts/ci-reuse.sh,
# run here, proves it again. Exit 0: green; 1: not; 2: usage.
# ---------------------------------------------------------------------------

set -uo pipefail

GH="${GH:-gh}"
REPO="${REPO:-${GITHUB_REPOSITORY:-}}"
REUSE="${REUSE:-$(dirname "$0")/ci-reuse.sh}"

# <workflow file>|<its suite for ci-reuse.sh, or - (never reused)>|<every job its run must hold, green; ';' between>
want() {
  cat <<'WANT'
runtime-e2e.yml|runtime|runtime-e2e (webkit 1/2);runtime-e2e (webkit 2/2);runtime-e2e (firefox 1/2);runtime-e2e (firefox 2/2);runtime-e2e (chromium 1/2);runtime-e2e (chromium 2/2)
e2e.yml|-|e2e (chromium:1/4);e2e (chromium:2/4);e2e (chromium:3/4);e2e (chromium:4/4);e2e (probe:1/4);e2e (probe:2/4);e2e (probe:3/4 probe:4/4);e2e (samesite:1/3);e2e (samesite:2/3 allowance);e2e (samesite:3/3);e2e (firefox:1/3 webkit:1/3);e2e (firefox:2/3 webkit:2/3);e2e (firefox:3/3 webkit:3/3)
go.yml|go|go;go (tmux 3.8);go (tmux 3.2a)
bundle.yml|bundle|bundle (part 1);bundle (part 2)
installer.yml|installer|installer (debian12);installer (ubuntu2204);installer (alma9);release pipeline
macos.yml|macos|darwin unit tests (macos-15 arm64)
macos-installer.yml|macos_installer|test releases with the darwin tarball (ubuntu);install, both LaunchAgents, uninstall (macos-15 arm64);curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)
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

# On main: main is the commit or ahead of it.
st="$(api "repos/$REPO/compare/main...$SHA" | jq -r .status)" || { echo "full-green: no comparison with main" >&2; exit 1; }
case "$st" in identical | behind) ;; *) echo "full-green: $SHA is not on main ($st)" >&2; exit 1 ;; esac
# The runs on the commit from main's own triggers, never a pull request's.
runs="$(api --paginate "repos/$REPO/actions/runs?head_sha=$SHA&per_page=100" | jq -r '.workflow_runs[]
  | select(.event == "push" or .event == "schedule" or .event == "workflow_dispatch")
  | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at] | @tsv')" || { echo "full-green: no run list" >&2; exit 1; }
printf '%s\n' "$runs"
missing=0
while IFS='|' read -r wf suite jobs; do
  # The newest run of that workflow on the commit that succeeded.
  id="$(awk -F'\t' -v w=".github/workflows/$wf" '$1 == w && $3 == "completed" && $4 == "success" {print $5 "\t" $2}' <<<"$runs" | sort -r | head -1 | cut -f2)"
  if [ -z "$id" ]; then
    echo "full-green: no green run of $wf on $SHA" >&2
    missing=1
    continue
  fi
  got="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=latest&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" ||
    { echo "full-green: no jobs of run $id" >&2; missing=1; continue; }
  IFS=';' read -ra wanted <<<"$jobs"
  short=()
  for j in "${wanted[@]}"; do
    awk -F'\t' -v j="$j" '$1 == j && $2 == "success" {f = 1} END {exit !f}' <<<"$got" || short+=("$j")
  done
  [ "${#short[@]}" = 0 ] && continue
  refuse() {
    for j in "${short[@]}"; do echo "full-green: $wf run $id has no green job \"$j\"" >&2; done
    echo "full-green: $wf: $*" >&2
    missing=1
  }
  [ "$suite" != - ] || { refuse "never reused: main must run it"; continue; }
  # Skipped, each of them (reuse.yml's skip), in the run's latest attempt...
  skipped=1
  for j in "${short[@]}"; do
    awk -F'\t' -v j="$j" '$1 == j && $2 == "skipped" {f = 1} END {exit !f}' <<<"$got" || skipped=0
  done
  [ "$skipped" = 1 ] || { refuse "not skipped but missing or failed"; continue; }
  # ...and in no attempt run and failed.
  all="$(api --paginate "repos/$REPO/actions/runs/$id/jobs?filter=all&per_page=100" | jq -r '.jobs[] | [.name, (.conclusion // "-")] | @tsv')" ||
    { refuse "no job history of run $id"; continue; }
  red=""
  for j in "${wanted[@]}"; do
    awk -F'\t' -v j="$j" '$1 == j && $2 != "success" && $2 != "skipped" {f = 1} END {exit !f}' <<<"$all" && red="$j"
  done
  [ -z "$red" ] || { refuse "an attempt of \"$red\" ran on main and did not pass: a re-run's skip does not undo it"; continue; }
  # Not run on main: green only if the pull request's run proves it for
  # this very tree, checked here, not taken from main's run.
  proof="$(REPO="$REPO" GH="$GH" bash "$REUSE" "$suite" "$SHA")" || proof="proven=false"
  printf '%s: %s\n' "$wf" "$proof" | tr '\n' ' '
  echo
  if grep -qx 'proven=true' <<<"$proof"; then
    echo "full-green: $wf: not run on main, proven on its pull request for this tree ($(sed -n 's/^reason=//p' <<<"$proof"))"
    continue
  fi
  refuse "skipped, and not proven on its pull request"
done < <(want)
exit "$missing"
