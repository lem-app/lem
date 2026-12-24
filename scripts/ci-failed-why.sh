#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Why a run failed, one line of JSON a failed job: {run, attempt, job, class, cause}.
# For what cannot be tried again inside its own job: a runner that was lost, an
# action of GitHub's own that failed, a job past its time limit.
#
#   REPO=<owner/name> scripts/ci-failed-why.sh <run id>
#
# Exits 0 when every job that failed is `infrastructure` or `time-limit`: the
# change may be queued once more, by a caller that keeps these lines and has
# not done so for it before. Exits 1 when any is `change`, or none failed; 2
# when GitHub cannot be read.
#
# A job's annotations can be written by what it runs, so their words count only
# beside GitHub's own record of the job: how it and its steps ended, and when.
# And only where its log has no failed test. The rest is the change's, and so
# may a time limit be: a test that hangs ends in one.

set -euo pipefail
shopt -s inherit_errexit

run="${1:-}"
[[ "${REPO:-}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] && [[ "$run" =~ ^[0-9]+$ ]] || { echo "usage: REPO=<owner/name> $0 <run id>" >&2; exit 2; }
api() { gh api "$@" || { echo "ci-failed-why: cannot read $2" >&2; exit 2; }; }

# The jobs that only sum up others fail with them and say nothing of their own.
jobs="$(api --paginate "repos/$REPO/actions/runs/$run/jobs?filter=latest&per_page=100" --jq '.jobs[]
  | select(.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled" or .conclusion == "startup_failure")
  | select(.name | test("^gate$| verdict$") | not) | {id, name, conclusion, attempt: .run_attempt,
      took: (((.completed_at // "") | fromdateiso8601? // 0) - ((.started_at // "") | fromdateiso8601? // 0)),
      unfinished: any(.steps[]?; .status == "in_progress"),
      failed: [.steps[]? | select(.conclusion == "failure") | .name]}')"

log="$(mktemp)"
trap 'rm -f "$log" "$log.err"' EXIT
n=0 again=0
while IFS= read -r job; do
  [ -n "$job" ] || continue
  id="$(jq .id <<<"$job")"
  said="$(api --paginate "repos/$REPO/check-runs/$id/annotations?per_page=100" --jq '.[] | select(.annotation_level == "failure") | "\(.title // ""): \(.message)"')"
  class=change cause=""
  ended="$(jq -r .conclusion <<<"$job")"
  limit="$(sed -nE 's/^: The job has exceeded the maximum execution time of ([0-9]+)m0s$/\1/p' <<<"$said" | sed -n 1p)"
  # The steps that failed are GitHub's own, and no command of ours.
  theirs() { jq -e --arg re "$1" '(.failed | length) > 0 and all(.failed[]; test($re))' <<<"$job" >/dev/null; }
  if [ "$ended" = cancelled ] && [ -n "$limit" ] && [ "$(jq .took <<<"$job")" -ge $((limit * 60)) ]; then
    class=time-limit cause="the job's time limit: the change may be the cause, as a test that hangs is"
  elif [ "$(jq .unfinished <<<"$job")" = true ] && grep -E '(runner lost communication with the server|runner has received a shutdown signal)' <<<"$said" >/dev/null; then
    class=infrastructure cause="the runner was lost"
  elif [ "$ended" = cancelled ]; then
    # Stopped because another failed: that one says why.
    continue
  elif theirs '^(Upload|Download) ' && grep -E '^: Failed to (CreateArtifact|FinalizeArtifact|ListArtifacts|GetSignedArtifactURL): .*(ETIMEDOUT|ECONNRESET|EAI_AGAIN|\(5[0-9][0-9]\))' <<<"$said" >/dev/null; then
    class=infrastructure cause="the artifact service"
  elif theirs '^Checkout( |$)' && grep -E "Failed to connect to github\.com|unable to access 'https://github\.com/.*(error: 5[0-9][0-9]|timed out)" <<<"$said" >/dev/null; then
    class=infrastructure cause="a fetch from github.com"
  fi
  if [ "$class" != change ]; then
    if gh api "repos/$REPO/actions/jobs/$id/logs" >"$log" 2>"$log.err"; then
      if sed -E 's/^[^ ]*Z //; s/\x1b\[[0-9;]*m//g' "$log" | grep -E '^ *(--- FAIL|FAIL|✘)|^PASSED ONLY ON RETRY|^WARNING: DATA RACE|(^|[^0-9])[1-9][0-9]* failed' >/dev/null; then
        class=change cause="a test failed in it too"
      fi
    elif grep -q 'HTTP 404' "$log.err" && [[ "$class" = time-limit || "$cause" = "the runner was lost" ]]; then
      # GitHub ended the job, and often keeps no log of one it ended.
      cause+=", and GitHub kept no log"
    else
      class=change cause="its log cannot be read"
    fi
  fi
  n=$((n + 1))
  [ "$class" = change ] || again=$((again + 1))
  jq -c --argjson run "$run" --arg class "$class" --arg cause "$cause" '{run: $run, attempt, job: .name, class: $class, cause: $cause}' <<<"$job"
done <<<"$jobs"
[ "$n" -gt 0 ] || { echo "ci-failed-why: run $run has no failed job that says why" >&2; exit 1; }
[ "$again" = "$n" ]
