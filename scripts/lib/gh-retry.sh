# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# gh_retry COMMAND...: a call to GitHub from a runner fails now and then on a
# dropped connection, and the scripts that read GitHub fail closed, so one
# such failure would refuse a sound run. Three tries, five then ten seconds
# apart; the output of the try that succeeded alone goes to stdout. Fails
# after the third.
gh_retry() {
  local i out
  for i in 1 2 3; do
    if out="$("$@")"; then
      printf '%s\n' "$out"
      return 0
    fi
    [ "$i" = 3 ] || sleep $((i * 5))
  done
  return 1
}

# run_jobs REPO RUN FILTER [ARGUMENT...]: a run's jobs, by gh api with those
# arguments. RUN may be ID/attempts/N; FILTER is latest or all. GitHub answers
# 502, however often it is asked, for a page of 100 jobs of a run that has some
# 77, and `gh run view --json jobs` asks for such a page.
run_jobs() {
  "${GH:-gh}" api --paginate "repos/$1/actions/runs/$2/jobs?filter=$3&per_page=50" "${@:4}"
}

# jobs_ran REPO RUN: the conclusion and the name of each job of a run that got a
# runner. GitHub ends a run `cancelled` both where a newer one took its place
# while it waited, which leaves none, and where a job hit its time limit.
jobs_ran() {
  run_jobs "$1" "$2" latest --jq '.jobs[] | select((.steps | length) > 0) | [.conclusion // "-", .name] | @tsv'
}
