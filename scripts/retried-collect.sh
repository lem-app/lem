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
# Fetches the retried-tests records (retried-tests-* artifacts) of the runs
# where a pass only on retry is reported, not fatal (scripts/retried-pass.sh):
# the Gate's merge_group runs, and the browser suites' pushes to main.
# flake-watch.yml's report job; scripts/retried-report.sh lists them.
#
#   REPO=<owner/name> GH_TOKEN=... scripts/retried-collect.sh <dest>
#
# The window is the last 48 hours, twice the nightly interval: a run still
# going at one night's listing, a later attempt of a run, or a late cron
# start is inside the next night's window. Only completed runs are
# collected (one still going is the next night's), each run once (by id; a
# run's artifacts hold every attempt's, each named with its attempt).
# Writes <dest>/runs.txt (id and attempt, one run a line) and
# <dest>/runs/<id>/<artifact>/. Fails closed: any listing or download that
# fails, or an answer that is not what was asked for, exits non-zero.
# NOW (a date(1) time) moves the clock, for the harness tests.
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

dest="${1:?name the destination directory}"
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "retried-collect: REPO is '${REPO:-}', not owner/name" >&2; exit 2; }
now="$(date -u -d "${NOW:-now}" +%s)"
since="$(date -u -d "@$((now - 48 * 3600))" +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$dest/runs"

list_runs() { # workflow file, event, branch or empty: "id attempt" lines
  local out
  out="$(gh api --paginate "repos/$REPO/actions/workflows/$1/runs?event=$2&status=completed&created=%3E%3D$since&per_page=100${3:+&branch=$3}" \
    --jq ".workflow_runs[] | select(.event == \"$2\" and .status == \"completed\"${3:+ and .head_branch == \"$3\"}) | \"\\(.id) \\(.run_attempt)\"")" ||
    { echo "retried-collect: cannot list the $2 runs of $1" >&2; return 1; }
  [ -z "$out" ] || printf '%s\n' "$out"
}
listed="$(
  list_runs gate.yml merge_group ''
  list_runs runtime-e2e.yml push main
  list_runs e2e.yml push main
)"
if [ -n "$listed" ] && grep -vqE '^[0-9]+ [0-9]+$' <<<"$listed"; then
  echo "retried-collect: a run listing that is not ids and attempts" >&2
  exit 1
fi
# One line a run: its newest attempt.
: >"$dest/runs.txt"
[ -z "$listed" ] || sort -k1,1n -k2,2nr <<<"$listed" | awk '!seen[$1]++' >"$dest/runs.txt"

n=0
while read -r id _; do
  names="$(gh api --paginate "repos/$REPO/actions/runs/$id/artifacts?per_page=100" \
    --jq '.artifacts[] | select(.expired | not) | select(.name | startswith("retried-tests-")) | .name')" ||
    { echo "retried-collect: cannot list the artifacts of run $id" >&2; exit 1; }
  while IFS= read -r a; do
    [ -n "$a" ] || continue
    [[ "$a" =~ ^retried-tests-[A-Za-z0-9._-]+$ ]] || { echo "retried-collect: run $id: an artifact named '$a'" >&2; exit 1; }
    gh run download "$id" --repo "$REPO" --name "$a" --dir "$dest/runs/$id/$a" ||
      { echo "retried-collect: cannot download $a of run $id" >&2; exit 1; }
    n=$((n + 1))
  done <<<"$names"
done <"$dest/runs.txt"
echo "retried-collect: $(wc -l <"$dest/runs.txt") completed run(s) since $since, $n record(s)"
