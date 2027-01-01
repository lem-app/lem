#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a change runs before it merges, by scripts/ci-table.txt: for gate.yml's
# plan, scripts/gate.sh and the queue's scripts. Fails closed: a path no class
# matches, or a table that cannot be read whole, is no plan.
#
#   scripts/ci-paths.sh                 # this checkout vs origin/main, untracked included
#   scripts/ci-paths.sh <base> <head>
#   scripts/ci-paths.sh --files <file>  # one path a line
#   scripts/ci-paths.sh --all           # every suite of a pull request, whatever changed
#   scripts/ci-paths.sh --jobs ...      # the names of the jobs, for any of the above
#   scripts/ci-paths.sh --draft ...     # what a draft runs of it, for any of the above
#   scripts/ci-paths.sh --classify <file>  # "<word> <path>" for each path, one a line
#
# Prints name=value lines for $GITHUB_OUTPUT, plan_ok=true last: `classes` and
# `suites`, `build` (false where nothing is to be built), `quick` (true for a
# draft's part of the plan), and for each workflow the jobs asked of it as a JSON
# list, a matrix's by what tells them apart.
#
# --classify sorts paths by what a failure there costs, for queue.sh: docs,
# tests, code, reviewed (what an independent review reads first) or ci.

set -euo pipefail
shopt -s inherit_errexit
# In UTF-8 no pattern's `.` takes a byte that is not of it.
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
TABLE="${CI_TABLE:-scripts/ci-table.txt}"
CALLERS="dashboard lock-net go runtime e2e bundle installer macos macos-installer burn-in"
BURN_IN_SPEC='^web/tests-runtime/tests/specs/.+\.spec\.ts$' # scripts/burn-in.sh's SPEC_RE

bad() { echo "ci-paths: $*" >&2; exit 2; }
job_suite=() job_name=() class_name=() class_kind=() class_suites=() class_re=()
known=" " browsers="" quick=""
while read -r kind a b c d; do
  case "$kind" in
    '' | '#'*) ;;
    job)
      [[ "$a" =~ ^(both|main|pull)$ && -n "$c" ]] || bad "$TABLE: not a job: $a $b $c $d"
      [ "$a" != main ] || continue
      known+="$b "
      job_suite+=("$b") job_name+=("$c${d:+ $d}") ;;
    reads)
      [ -n "$b" ] || bad "$TABLE: $a reads nothing"
      for s in ${a//,/ }; do [[ "$known" == *" $s "* ]] || bad "$TABLE: what $s reads is given, which is no suite of a pull request"; done ;;
    browsers-before-merge)
      [[ -z "$browsers" && "$a" =~ ^(yes|no)$ && -z "$b" ]] || bad "$TABLE: browsers-before-merge is yes or no, once: $a $b"
      browsers="$a" ;;
    draft)
      [[ -z "$quick" && -n "$a" && -z "$b" ]] || bad "$TABLE: draft names its suites, once: $a $b"
      quick=" ${a//,/ } " ;;
    class)
      [ -n "$browsers" ] || bad "$TABLE: no browsers-before-merge before its classes"
      [[ "$b" =~ ^(open|review|security)$ && -n "$d" ]] || bad "$TABLE: not a class: $a $b $c $d"
      rc=0
      [[ "" =~ $d ]] || rc=$?
      [ "$rc" -le 1 ] || bad "$TABLE: class $a: not a pattern: $d"
      case "$c" in
        -) c="" ;;
        every) c="$(tr ' ' '\n' <<<"$known" | sort -u | grep -vxE 'static|burn-in|' | paste -sd,)" ;;
        *)
          if [ "$browsers" = no ]; then
            c=",$c," c="${c//,page-ffwk,/,}" c="${c//,ffwk,/,}"
            c="${c#,}" c="${c%,}"
          fi
          c="${c//ffwk!/ffwk}" ;;
      esac
      for s in ${c//,/ }; do [[ "$known" == *" $s "* ]] || bad "$TABLE: class $a asks for $s, which is no suite of a pull request"; done
      class_name+=("$a") class_kind+=("$b") class_suites+=("${c//,/ }") class_re+=("$d") ;;
    *) bad "$TABLE: a line that is of no kind it knows: $kind $a" ;;
  esac
done <"$TABLE"
[ "${#job_name[@]}" -gt 0 ] && [ "${#class_name[@]}" -gt 0 ] || bad "$TABLE holds no job or no class"
[ -n "$quick" ] || bad "$TABLE does not say what a draft runs"
for s in $quick; do [[ "$known" == *" $s "* ]] || bad "$TABLE: a draft runs $s, which is no suite of a pull request"; done

class_of() { # PATH, sets K
  for K in "${!class_re[@]}"; do [[ $1 =~ ${class_re[K]} ]] && return 0; done
  echo "ci-paths: no class in $TABLE matches $1. Add its path to the class whose suites test it, or a class of its own: \`security\` where its tests guard who may see or do what" >&2
  return 1
}

# One a line, and as they are, where git would put some names in quotes: no
# pattern knows those. A line break in a name would make two of it. A rename is
# both of its paths, so that nothing leaves a class unseen.
changed() { git diff -z --name-only --no-renames "$@" | tr '\n\0' '?\n'; } # <base> [<head>]

jobs=0 all=0 draft=false
while :; do
  case "${1:-}" in
    --jobs) jobs=1 ;;
    --draft) draft=true ;;
    *) break ;;
  esac
  shift
done
case "${1:-}" in
  --classify | --files) [ $# = 2 ] || bad "$1 <file>"; files="$(cat "$2")" ;;
  --all) [ $# = 1 ] || bad "--all takes nothing more"; all=1 files="" ;;
  -*) bad "unknown option $1" ;;
  "")
    base="$(git merge-base origin/main HEAD)"
    files="$(
      changed "$base"
      git ls-files -z --others --exclude-standard | tr '\n\0' '?\n'
    )" ;;
  *) [ $# = 2 ] || bad "<base> <head>"; files="$(changed "$1" "$2")" ;;
esac

if [ "${1:-}" = --classify ]; then
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    class_of "$f" || exit 1
    case "${class_name[K]}:${class_kind[K]}:${class_suites[K]}" in
      ci:* | ci-*:* | pipeline:*) w=ci ;;
      *:security:* | *:review:*) w=reviewed ;;
      quarantine:* | *test* | spec:* | page-harness:*) w=tests ;;
      docs*:* | *:) w=docs ;;
      *) w=code ;;
    esac
    printf '%s %s\n' "$w" "$f"
  done <<<"$files"
  exit 0
fi

classes=" " suites=" " spec=0 unclassed=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  class_of "$f" || { unclassed=1; continue; }
  [[ "$classes" == *" ${class_name[K]} "* ]] || classes+="${class_name[K]} "
  for s in ${class_suites[K]}; do [[ "$suites" == *" $s "* ]] || suites+="$s "; done
  if [[ $f =~ $BURN_IN_SPEC ]] && [ -f "$f" ]; then spec=1; fi
done <<<"$files"
[ "$unclassed" = 0 ] || exit 1
if [ "$all" = 1 ]; then suites=" $(printf '%s\n' "${job_suite[@]}" | sort -u | grep -vxE 'static|burn-in' | paste -sd' ') "; fi
# A spec that is gone has nothing to repeat.
[ "$spec" = 1 ] || suites="${suites/ burn-in / }"
if [ "$draft" = true ]; then suites=" $(for s in $suites; do [[ "$quick" != *" $s "* ]] || printf '%s ' "$s"; done)"; fi
# The Chromium lanes hold every spec the smoke lane does.
[[ "$suites" != *" e2e "* ]] || suites="${suites/ smoke / }"

names="$(for i in "${!job_name[@]}"; do
  [[ "$suites" != *" ${job_suite[i]} "* ]] || printf '%s\n' "${job_name[i]}"
done)"
if [ "$jobs" = 1 ]; then
  [ -z "$names" ] || printf '%s\n' "$names"
  exit 0
fi
classes="${classes# }" suites="${suites# }"
echo "classes=${classes% }"
echo "suites=${suites% }"
echo "quick=$draft"
echo "build=$([ -n "$names" ] && echo true || echo false)"
for c in $CALLERS; do
  list="$(sed -n "s#^$c / ##p" <<<"$names" | case "$c" in runtime | e2e) sed -E 's/^[a-z0-9-]+ \((.*)\)$/\1/' ;; *) cat ;; esac | jq -Rnc '[inputs | select(. != "")]')"
  echo "${c//-/_}=$list"
done
echo plan_ok=true
