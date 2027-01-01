#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The jobs of a pull request's plan whose result an earlier run already holds:
# nothing they read has changed since. gate.yml's plan step asks, and such a job
# ends green without running its tests again.
#
#   REPO=<owner/name> PR=<number> HEAD_REF=<its branch> scripts/ci-stands.sh   # GH_TOKEN for gh
#
# Run in a checkout of the pull request's merge commit, with its history. Prints
# stands=<a JSON list of the jobs' names>; why, on stderr. Fails open to running
# all of them: what cannot be read stands for nothing.
#
# The earlier runs are this pull request's own and main's full ones. Which commit
# each tested is GitHub's record, never a run's word, and the two trees are
# compared here. A job stands when no path that differs is of a class that asks
# for its suite (scripts/ci-table.txt), nor one the suite reads besides (below);
# any change of the workflows, scripts or images clears them all, so a run whose
# own steps were altered stands for nothing. The newest run that tested a job on
# the same inputs decides, a red one too. main's run and a release never ask.
#
# A Go file that differs in comments alone, but for those the toolchain reads,
# reaches `go / go` only: some tests read the sources as text, and they are there.

set -uo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/gh-retry.sh
. scripts/lib/gh-retry.sh

RUNS=6

none() { echo "ci-stands: $*: every job runs" >&2; echo 'stands=[]'; exit 0; }
[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "${PR:-}" =~ ^[1-9][0-9]*$ && -n "${HEAD_REF:-}" ]] || none "no REPO, PR or HEAD_REF"

go_code() { # COMMIT PATH: the file less its comments and the blank lines between
  git show "$1:$2" | perl -0777 -pe '
    exit 1 if /^import\s+"C"|^\s+"C"$/m;
    s{(`[^`]*`|"(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27)|(//(?:\S|[ \t]*(?:\+build|(?i:(?:unordered )?output:)|Code generated ))[^\n]*)|//[^\n]*|/\*(.*?)\*/}
     {defined $1 ? $1 =~ s/\n/\0/gr : defined $2 ? $2 : defined $3 ? ($3 =~ /\n/ ? "\n" : " ") : ""}gse;
    s/[ \t]+\n/\n/g; s/\n+/\n/g'
}
same_code() { # COMMIT COMMIT PATH
  local a b
  a="$(go_code "$1" "$3" 2>/dev/null | sha256sum && exit "${PIPESTATUS[0]}")" && b="$(go_code "$2" "$3" 2>/dev/null | sha256sum && exit "${PIPESTATUS[0]}")" && [ "$a" = "$b" ]
}

# changed_jobs COMMIT COMMIT: each job of the table that a difference between the two reaches.
changed_jobs() {
  local f files=() comments=0
  while IFS= read -r -d '' f; do
    case "$f" in .github/* | scripts/* | docker/* | *$'\n'*) return 1 ;; esac
    if [[ "$f" == *.go ]] && same_code "$1" "$2" "$f"; then comments=1; continue; fi
    files+=("$f")
  done < <(git diff -z --name-only --no-renames "$1" "$2" || printf 'scripts/unread\0')
  [ "$comments" = 0 ] || echo "go / go"
  [ "${#files[@]}" -gt 0 ] || return 0
  printf '%s\n' "${files[@]}" >"$W/files"
  scripts/ci-paths.sh --jobs --files "$W/files" >"$W/reached" || return 1
  cat "$W/reached"
  # A suite's own specs and harness, which the table leaves to another suite, and
  # the engines it leaves to main.
  if grep -q '^web/tests-' "$W/files" || grep -q '^runtime / ' "$W/reached"; then sed -n 's/^job both page[^ ]* *//p' scripts/ci-table.txt; fi
  if grep -q '^e2e/' "$W/files" || grep -q '^e2e / ' "$W/reached"; then sed -nE 's/^job both +[^ ]+ +(e2e \/ )/\1/p' scripts/ci-table.txt; fi
  if grep -q '^e2e/' "$W/files"; then sed -nE 's/^job both +bundle +//p' scripts/ci-table.txt; fi
}

W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
api() { gh_retry gh api "$@" 2>/dev/null; }
head="$(git rev-parse HEAD)" && git rev-parse -q --verify "HEAD^2" >/dev/null || none "HEAD is not a pull request's merge commit"

mine="$(api --method GET "repos/$REPO/actions/workflows/gate.yml/runs" -f event=pull_request -f branch="$HEAD_REF" -F per_page=20 \
  --jq '.workflow_runs[] | select(.id != '"${GITHUB_RUN_ID:-0}"') | .id' | awk -v n="$RUNS" 'NR <= n')" || none "the earlier runs could not be read"
mains="$(api "repos/$REPO/actions/workflows/full.yml/runs?branch=main&per_page=10" --jq '.workflow_runs[]
  | select(.head_branch == "main" and .head_repository.full_name == "'"$REPO"'" and (.event == "push" or .event == "schedule")) | "\(.id) \(.head_sha)"' | awk 'NR <= 3')" || mains=""

: >"$W/decided"
# take RUN COMMIT: what that run says of each job not yet decided.
take() {
  local jobs name concl
  git cat-file -e "$2^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$2" 2>/dev/null || return 0
  changed_jobs "$2" "$head" >"$W/changed" 2>/dev/null || return 0
  jobs="$(gh_retry run_jobs "$REPO" "$1" latest --jq '.jobs[] | select(.conclusion == "success" or .conclusion == "failure") | [.conclusion, .name] | @tsv' 2>/dev/null)" || return 0
  while IFS=$'\t' read -r concl name; do
    [ -n "$name" ] && ! grep -qxF -- "$name" "$W/changed" && ! cut -f2 "$W/decided" | grep -xF -- "$name" >/dev/null || continue
    printf '%s\t%s\t%s\n' "$concl" "$name" "$1" >>"$W/decided"
  done <<<"$jobs"
}
for run in $mine; do
  at="$(api "repos/$REPO/actions/runs/$run" --jq 'select(.path == ".github/workflows/gate.yml") | [.referenced_workflows[] | .ref + " " + .sha] | unique | .[]')" || continue
  # One line, of this pull request's merge: every job of the run was of that commit.
  [[ "$at" =~ ^refs/pull/$PR/merge\ ([0-9a-f]{40})$ ]] || continue
  take "$run" "${BASH_REMATCH[1]}"
done
while read -r run sha; do
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$sha" "$head^1" 2>/dev/null || continue
  take "$run" "$sha"
done <<<"$mains"

# Only the jobs whose workflow asks. The smoke lane is not one: a plan with all
# of the Chromium lanes leaves it out, so what reaches it is not told apart.
awk -F'\t' '$1 == "success" {print $2 "\t" $3}' "$W/decided" |
  grep -E '^(go|runtime|e2e|bundle|installer) / ' | grep -vF 'e2e / e2e (smoke)' >"$W/stands" || true
sed 's/\t/: tested on the same inputs by run /; s/^/ci-stands: /' "$W/stands" >&2
echo "stands=$(cut -f1 "$W/stands" | jq -Rnc '[inputs]')"
