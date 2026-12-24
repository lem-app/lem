#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Fetches the retried-tests-* artifacts of the runs where a pass only on
# retry is reported, not fatal, for scripts/retried-report.sh.
#
#   REPO=<owner/name> GH_TOKEN=... scripts/retried-collect.sh <dest>
#
# The window is 48 hours (LEM_RETRIED_HOURS), twice the nightly interval, so a run still going, a
# later attempt or a late cron start falls in the next night's window. What the
# newest nightly or manual watch before this one already listed goes to
# <dest>/told.json, so the overlap is not reported as news twice. A cancelled
# watch may have told nobody. Fails closed. NOW (a date(1) time) moves the clock, for the harness tests.

set -euo pipefail
shopt -s inherit_errexit

dest="${1:?name the destination directory}"
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || { echo "retried-collect: REPO is '${REPO:-}', not owner/name" >&2; exit 2; }
now="$(date -u -d "${NOW:-now}" +%s)"
hours="${LEM_RETRIED_HOURS:-48}"
[[ "$hours" =~ ^[1-9][0-9]?$ ]] || { echo "retried-collect: LEM_RETRIED_HOURS is '$hours', not a number of hours" >&2; exit 2; }
since="$(date -u -d "@$((now - hours * 3600))" +%Y-%m-%dT%H:%M:%SZ)"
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
  for w in runtime-e2e e2e go bundle installer; do list_runs "$w.yml" push main; done
)"
if [ -n "$listed" ] && grep -vqE '^[0-9]+ [0-9]+$' <<<"$listed"; then
  echo "retried-collect: a run listing that is not ids and attempts" >&2
  exit 1
fi
# A run's artifacts hold every attempt's: one line a run.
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
# A watch that could not collect left a report without the list: the one before
# it counts. None in the window: nothing was told.
echo '[]' >"$dest/told.json"
watches="$(gh api --paginate "repos/$REPO/actions/workflows/flake-watch.yml/runs?branch=main&status=completed&created=%3E%3D$since&per_page=100" \
  --jq '.workflow_runs[] | select(.status == "completed" and .head_branch == "main" and .conclusion != "cancelled" and (.event == "schedule" or .event == "workflow_dispatch")) | .id')" ||
  { echo "retried-collect: cannot list the runs of flake-watch.yml" >&2; exit 1; }
if [ -n "$watches" ] && grep -vqE '^[0-9]+$' <<<"$watches"; then
  echo "retried-collect: a listing of flake-watch.yml's runs that is not ids" >&2
  exit 1
fi
while read -r id; do
  [ -n "$id" ] || continue
  has="$(gh api --paginate "repos/$REPO/actions/runs/$id/artifacts?per_page=100" \
    --jq '.artifacts[] | select(.expired | not) | select(.name == "flake-watch-report") | .name')" ||
    { echo "retried-collect: cannot list the artifacts of run $id" >&2; exit 1; }
  [ -n "$has" ] || continue
  gh run download "$id" --repo "$REPO" --name flake-watch-report --dir "$dest/watch/$id" ||
    { echo "retried-collect: cannot download the report of run $id" >&2; exit 1; }
  if [ -s "$dest/watch/$id/queue-retries.json" ]; then
    cp "$dest/watch/$id/queue-retries.json" "$dest/told.json"
    break
  fi
done < <(sort -rn <<<"$watches")
echo "retried-collect: $(wc -l <"$dest/runs.txt") completed run(s) since $since, $n record(s)"
