#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The jobs of a pull request's plan whose result an earlier run already holds:
# nothing they read has changed since, byte for byte. gate.yml's plan step asks,
# and such a job ends green without running its tests again.
#
#   REPO=<owner/name> PR=<number> HEAD_REF=<its branch> scripts/ci-stands.sh   # GH_TOKEN for gh
#   scripts/ci-stands.sh --only <job>       # a runner's checkout, left with what that job reads
#   scripts/ci-stands.sh --untouched <base> # the suites that read nothing this checkout changes
#
# What a suite reads is its `reads` line in scripts/ci-table.txt, and the files
# below that every suite does. On a pull request each such job runs with the rest
# of the tree taken away (--only), so a read nobody declared fails there.
#
# The first form runs in a checkout of the pull request's merge commit. It prints
# stands=<a JSON list of the jobs' names>; why, on stderr. Fails open to running
# all of them: what cannot be read stands for nothing.
#
# The earlier runs are this pull request's own: on main a pass only on retry is
# green, and here it is not. Which commit each tested is GitHub's record, never a
# run's word. The newest run that tested a job on the same inputs decides, a red
# attempt of it too. The queue, main's run and a release never ask.

set -uo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/gh-retry.sh
. scripts/lib/gh-retry.sh

RUNS=6
TABLE=scripts/ci-table.txt
EVERY=(.github scripts docker deploy/pins.env)

context() { # DOCKERFILE: what its .dockerignore lets in, less what that takes out again
  awk '{sub(/[ \t\r]+$/, "")} /^(#|$)/ {next} !n++ && $0 != "*" {exit} /^!/ {sub(/^!\/?/, ""); sub(/\/$/, ""); print; some = 1} END {exit !some}' "$1.dockerignore" && printf '%s\n' "$1" "$1.dockerignore"
}
inputs() { # SUITE, sets INPUTS: the paths and globs it reads
  local what of read line
  what="$(awk -v s="$1" '$1 == "reads" && index("," $2 ",", "," s ",") {for (i = 3; i <= NF; i++) print $i}' "$TABLE")"
  [ -n "$what" ] || { echo "ci-stands: $TABLE does not say what $1 reads" >&2; return 1; }
  INPUTS=("${EVERY[@]}")
  while IFS= read -r of; do
    case "${of##*/}" in
      Dockerfile | *.Dockerfile)
        read="$(context "$of")" || { echo "ci-stands: $of.dockerignore does not begin with * and name what the image reads" >&2; return 1; }
        while IFS= read -r line; do INPUTS+=("$line"); done <<<"$read" ;;
      *) INPUTS+=("$of") ;;
    esac
  done <<<"$what"
}
pathspecs() { # MAGIC PATH..., sets SPECS: each, and all below it
  local p
  SPECS=()
  for p in "${@:2}"; do SPECS+=(":($1)$p" ":($1)$p/**"); done
}
suites() { awk '$1 == "reads" {gsub(",", "\n", $2); print $2}' "$TABLE"; }

case "${1:-}" in
  --only)
    [ "${GITHUB_ACTIONS:-}" = true ] || { echo "ci-stands: --only deletes files of the checkout it is in, and is for a runner's" >&2; exit 2; }
    suite="$(awk -v n="${2:-}" '$1 == "job" {s = $3; sub(/^job +[^ ]+ +[^ ]+ +/, ""); if ($0 == n) print s}' "$TABLE")"
    [ -n "$suite" ] || { echo "ci-stands: $TABLE has no job ${2:-}" >&2; exit 2; }
    inputs "$suite" || exit 1
    for p in "${INPUTS[@]}"; do
      pathspecs glob "$p"
      [ -n "$(git ls-files -- "${SPECS[@]}")" ] || { echo "ci-stands: $suite is to read $p, which is not there: take it out of its .dockerignore or of $TABLE" >&2; exit 1; }
    done
    pathspecs exclude,glob "${INPUTS[@]}"
    gone="$(mktemp)"
    git ls-files -z -- . "${SPECS[@]}" >"$gone" && xargs -0 -r rm -f -- <"$gone" || exit 1
    echo "ci-stands: took away $(tr -cd '\0' <"$gone" | wc -c) files that $suite does not declare. One missing below is for its \`reads\` line in $TABLE"
    rm -f "$gone"
    exit ;;
  --untouched)
    for suite in $(suites); do
      inputs "$suite" || exit 1
      pathspecs glob "${INPUTS[@]}"
      new="$(git ls-files --others --exclude-standard -- "${SPECS[@]}")" || exit 1
      [ -n "$new" ] || ! git diff --quiet "${2:?a base}" -- "${SPECS[@]}" || echo "$suite"
    done
    exit ;;
esac

none() { echo "ci-stands: $*: every job runs" >&2; echo 'stands=[]'; exit 0; }
[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "${PR:-}" =~ ^[1-9][0-9]*$ && -n "${HEAD_REF:-}" ]] || none "no REPO, PR or HEAD_REF"
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
api() { gh_retry gh api "$@" 2>/dev/null; }
head="$(git rev-parse HEAD)" && git rev-parse -q --verify "HEAD^2" >/dev/null || none "HEAD is not a pull request's merge commit"

unchanged_jobs() { # COMMIT: each job that reads the same in it as here
  local suite
  for suite in $(suites); do
    inputs "$suite" || continue
    pathspecs glob "${INPUTS[@]}"
    ! git diff-tree -r --quiet "$1" "$head" -- "${SPECS[@]}" || sed -nE "s/^job +(both|pull) +$suite +//p" "$TABLE"
  done
}

mine="$(api --method GET "repos/$REPO/actions/workflows/gate.yml/runs" -f event=pull_request -f branch="$HEAD_REF" -F per_page=20 \
  --jq '.workflow_runs[] | select(.id != '"${GITHUB_RUN_ID:-0}"') | .id' | awk -v n="$RUNS" 'NR <= n')" || none "the earlier runs could not be read"

: >"$W/decided"
# take RUN COMMIT: what that run says of each job not yet decided.
take() {
  local jobs name concl
  git cat-file -e "$2^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$2" 2>/dev/null || return 0
  unchanged_jobs "$2" >"$W/unchanged"
  # Of every attempt, a failure before a success: a job that passed only when it was run again is no pass.
  jobs="$(gh_retry run_jobs "$REPO" "$1" all --jq '.jobs[] | select(.conclusion == "success" or .conclusion == "failure") | [.conclusion, .name] | @tsv' 2>/dev/null)" || return 0
  while IFS=$'\t' read -r concl name; do
    [ -n "$name" ] && grep -xF -- "$name" "$W/unchanged" >/dev/null && ! cut -f2 "$W/decided" | grep -xF -- "$name" >/dev/null || continue
    printf '%s\t%s\t%s\n' "$concl" "$name" "$1" >>"$W/decided"
  done < <(sort <<<"$jobs")
}
for run in $mine; do
  at="$(api "repos/$REPO/actions/runs/$run" --jq 'select(.path == ".github/workflows/gate.yml") | [.referenced_workflows[] | .ref + " " + .sha] | unique | .[]')" || continue
  # One line, of this pull request's merge: every job of the run was of that commit.
  [[ "$at" =~ ^refs/pull/$PR/merge\ ([0-9a-f]{40})$ ]] || continue
  take "$run" "${BASH_REMATCH[1]}"
done

awk -F'\t' '$1 == "success" {print $2 "\t" $3}' "$W/decided" >"$W/stands"
sed 's/\t/: tested on the same inputs by run /; s/^/ci-stands: /' "$W/stands" >&2
echo "stands=$(cut -f1 "$W/stands" | jq -Rnc '[inputs]')"
