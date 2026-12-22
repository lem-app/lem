#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Put pull requests in main's merge queue, each once `gate` is green on its
# head commit. `gh pr merge` cannot: it needs the repository's auto-merge
# setting, which is off.
#
#   scripts/queue.sh N [N...]          # refuses unless gate has passed
#   scripts/queue.sh --wait N [N...]   # waits for gate first, then until each
#                                      # is merged or has left the queue
#   --with-ci-paths                    # queue beside entries of the other kind
#   LEM_QUEUE_WAIT_MAX=7200            # the whole run's wait, in seconds
#
# A change to CI (.github/ or scripts/, ci-reuse.sh's test) in a queue group
# makes main run everything again and a release candidate wait for it, so such
# a pull request is not queued beside one that changes no CI path, nor the
# reverse. Nor is one queued alone whose Gate left the browser shards to a batch
# (gate.yml's plan): it would meet them in the queue for the first time, where a
# test that passes on its retry is not red. It lands as a batch of one or more,
# scripts/rollup.sh N@COMMIT, whose own Gate runs them. Several numbers are queued in the order that costs least when one
# fails, since every entry behind a failed one is built again: the two kinds
# apart, then docs, tests, code, reviewed areas (ci-paths.sh --classify), as
# given otherwise. One that leaves the queue is reported with its run, job,
# failing test lines and a hint of where the failure lies, and is not queued
# again: a red run is for a person to read. The one exception had no run at all.
# GitHub drops an entry within seconds as `invalid_merge_commit` when it cannot
# make its merge; seen when the head holds commits of another pull request that
# was queued or had just merged, and gone with nothing changed once GitHub had
# worked out the pull request anew. That one is queued once more, at the very
# commit it was queued at, when GitHub calls it mergeable and with every check of
# a first time. Of seven such second tries two were dropped the same way again,
# so a second time is reported with what to do.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

USAGE="usage: scripts/queue.sh [--wait] [--with-ci-paths] <pull request number>..."
wait="" with_ci=""
nums=()
for a in "$@"; do
  case "$a" in
    --wait) wait=1 ;;
    --with-ci-paths) with_ci=1 ;;
    '' | *[!0-9]*) echo "$USAGE" >&2; exit 2 ;;
    *) nums+=("$a") ;;
  esac
done
[ "${#nums[@]}" -gt 0 ] || { echo "$USAGE" >&2; exit 2; }
WAIT_MAX="${LEM_QUEUE_WAIT_MAX:-7200}"
POLL="${LEM_QUEUE_POLL:-60}"
# Never longer than a poll: a test that polls at once backs off at once too.
BACKOFF="${LEM_QUEUE_BACKOFF:-$((POLL < 5 ? POLL : 5))}"
[ -z "$wait" ] || echo "queue: waiting at most $((WAIT_MAX / 60)) min in all (LEM_QUEUE_WAIT_MAX=$WAIT_MAX s)"
time_left() { [ "$SECONDS" -lt "$WAIT_MAX" ]; }

# Runs a gh command, again after a growing pause when GitHub answers with a
# passing fault (a 5xx, a timeout, a dropped connection); any other error,
# or the fourth fault, is the command's own failure, its text on stderr.
api() {
  local try=1
  while :; do
    if "$@" >"$SCRATCH/api.out" 2>"$SCRATCH/err"; then
      cat "$SCRATCH/api.out"
      return 0
    fi
    if [ "$try" -ge 4 ] || ! grep -qiE 'HTTP 5[0-9][0-9]|timeout|timed out|connection (reset|refused)|EOF|TLS handshake|temporar' "$SCRATCH/err"; then
      cat "$SCRATCH/err" >&2
      return 1
    fi
    sleep $((BACKOFF * try))
    try=$((try + 1))
  done
}

# From the pull request's own run only: a green manual dispatch says nothing
# about the head. And only from the newest run of the head that was not
# cancelled: a run cancelled for a newer one still ends its `gate` job as
# failed, and that row is all the checks show until the newer run reaches its
# own. No such run, a run of the head still going, or no row of that run yet,
# is a verdict still to come.
gate() {
  local out runs live
  run=""
  out="$(api gh pr checks "$n" --json name,bucket,event,link \
    -q '.[] | select(.name == "gate" and .event == "pull_request")
      | .bucket + " " + ((.link // "") | sub(".*/actions/runs/"; "") | sub("/.*"; ""))' 2>"$SCRATCH/cerr")" || {
    if grep -q "no checks reported" "$SCRATCH/cerr"; then out=""; else cat "$SCRATCH/cerr" >&2; exit 1; fi
  }
  runs="$(api gh run list --workflow gate.yml --event pull_request --commit "$head" --limit 100 \
    --json databaseId,status,conclusion -q '.[] | "\(.databaseId) \(.status) \(.conclusion)"')" || exit 1
  verdict=pending
  ! awk 'NF && $2 != "completed" {f = 1} END {exit !f}' <<<"$runs" || return 0
  live="$(awk 'NF && $3 != "cancelled" && $1 + 0 > m {m = $1 + 0; id = $1} END {print id}' <<<"$runs")"
  [ -n "$live" ] || return 0
  run="$live"
  out="$(awk -v r="$live" '$2 == r {print $1}' <<<"$out")"
  if grep -qvxE 'pass|pending|cancel' <<<"${out:-pending}"; then
    verdict=fail
  elif ! grep -qvx pass <<<"${out:-pending}"; then
    verdict=pass
  fi
}

# Sets head and id once the gate of the head is green; returns 1 otherwise, and
# 3 for "not yet" where the caller asks again itself (ONCE).
wait_gate() {
  local pr state
  while :; do
    pr="$(api gh pr view "$n" --json state,headRefOid,id -q '.state + " " + .headRefOid + " " + .id')" || exit 1
    read -r state head id <<<"$pr"
    [ "$state" = OPEN ] || { echo "queue: #$n is $state" >&2; return 1; }
    # What is queued again is what was queued: a commit pushed since may have
    # been read by nobody.
    [ "${sent[$n]:-$head}" = "$head" ] || { echo "queue: #$n was pushed to since it was queued at ${sent[$n]:0:8}: its head is ${head:0:8}. Queue it by hand if that is what should land" >&2; return 1; }
    gate
    case "$verdict" in
      pass) return 0 ;;
      pending)
        [ -z "${ONCE:-}" ] || return 3
        [ -n "$wait" ] || { echo "queue: #$n: gate has not finished (--wait waits for it)" >&2; return 1; }
        time_left || { echo "queue: #$n: gate still not finished, giving up" >&2; return 1; }
        sleep "$POLL"
        ;;
      *) echo "queue: #$n: gate failed" >&2; return 1 ;;
    esac
  done
}

# A pull request's paths, a renamed file's old name too: a move out of
# scripts/ changes CI.
files_of() { # N, into $SCRATCH/files.N
  [ -f "$SCRATCH/files.$1" ] && return 0
  api gh api "repos/{owner}/{repo}/pulls/$1/files" --paginate \
    -q '.[] | .filename, (.previous_filename // empty)' >"$SCRATCH/files.$1.part" ||
    { echo "queue: #$1: its files could not be read" >&2; exit 1; }
  mv "$SCRATCH/files.$1.part" "$SCRATCH/files.$1"
}

RANK_docs=0 RANK_tests=1 RANK_code=2 RANK_reviewed=3 RANK_ci=4
# KIND (ci or other) and RANK (its riskiest class) of pull request N.
kind_of() { # N
  local c v
  files_of "$1"
  bash "$REPO_ROOT/scripts/ci-paths.sh" --classify "$SCRATCH/files.$1" >"$SCRATCH/c" ||
    { echo "queue: scripts/ci-paths.sh --classify failed" >&2; exit 1; }
  RANK=0
  while read -r c _; do
    v="RANK_$c"
    [ "${!v}" -le "$RANK" ] || RANK="${!v}"
  done <"$SCRATCH/c"
  if [ "$RANK" = 4 ]; then KIND=ci; else KIND=other; fi
}

# QUEUE: the numbers of the pull requests in main's queue.
read_queue() {
  api gh api graphql -F owner='{owner}' -F name='{repo}' \
    -f query='query($owner:String!,$name:String!){repository(owner:$owner,name:$name){mergeQueue(branch:"main"){entries(first:100){nodes{pullRequest{number}}}}}}' \
    -q '.data.repository.mergeQueue.entries.nodes[].pullRequest.number' >"$SCRATCH/queue" ||
    { echo "queue: main's merge queue could not be read" >&2; exit 1; }
  mapfile -t QUEUE <"$SCRATCH/queue"
}

# OTHERS: the entries of another kind than KIND, as "#N #M".
others_in_queue() { # N KIND
  local e want="$2"
  OTHERS=""
  read_queue
  for e in "${QUEUE[@]+"${QUEUE[@]}"}"; do
    [ -n "$e" ] && [ "$e" != "$1" ] || continue
    kind_of "$e"
    [ "$KIND" = "$want" ] || OTHERS+="${OTHERS:+ }#$e"
  done
}

flake_warning() {
  local r
  r="$(api gh run list --workflow flake-watch.yml --status completed --limit 1 --json conclusion,url \
    -q '.[] | .conclusion + " " + .url' 2>/dev/null)" || return 0
  case "$r" in
    failure\ *) echo "queue: warning: the newest flake-watch run is red, so a failure in the queue may be a known flake: ${r#* }" ;;
  esac
}

# Run, job, failing test lines, and a hint of where the failure lies.
report_exit() { # N
  local run id jobs log tests plan where=unrelated t f j u k
  echo "queue: #$1 left the queue without merging; it is not queued again."
  [ -z "${REASON:-}" ] || echo "  GitHub's reason: $REASON"
  run="$(api gh run list --workflow gate.yml --event merge_group --limit 100 --json databaseId,headBranch,url \
    -q "[.[] | select(.headBranch | startswith(\"gh-readonly-queue/main/pr-$1-\"))][0] | \"\\(.databaseId) \\(.url)\"" 2>/dev/null)" || run=""
  if [ -z "$run" ] || [ "$run" = "null null" ]; then
    echo "  no queue run of it was found$([ -n "${REASON:-}" ] || echo ": it likely left for another reason (a new push, removed by hand, a conflict)")"
    return
  fi
  id="${run%% *}"
  echo "  run: ${run#* }"
  jobs="$(api gh run view "$id" --json jobs -q '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | .name + "\t" + .url' 2>/dev/null)" || jobs=""
  if [ -z "$jobs" ]; then
    echo "  no failed job$([ -n "${REASON:-}" ] || echo ": it likely left for another reason (a new push, removed by hand, a conflict)")"
    return
  fi
  while IFS=$'\t' read -r j u; do [ -z "$j" ] || echo "  job: $j $u"; done <<<"$jobs"
  log="$(api gh run view "$id" --log-failed 2>/dev/null)" || log=""
  tests="$(grep -E -e '--- FAIL: |^FAIL[[:space:]]|✘|[0-9]+\) \[[a-z]+\] › ' <<<"$(sed 's/^[^\t]*\t[^\t]*\t[^ ]* //; s/^[[:space:]]*//' <<<"$log")" | sort -u | head -20)" || true
  while IFS= read -r t; do [ -z "$t" ] || echo "  test: $t"; done <<<"$tests"
  files_of "$1"
  # Its own: a failing spec among its files, or a failing Go package (named
  # by its import path) holding one of them.
  for t in $(grep -oE '[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+' <<<"$tests" | sort -u); do
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      if [[ "$f" == *"$t" || "$t" == *"/$(dirname "$f")" || "$t" == "$(dirname "$f")" ]]; then where=diff; fi
    done <"$SCRATCH/files.$1"
  done
  if [ "$where" != diff ]; then
    plan="$(CI_TIER=queue bash "$REPO_ROOT/scripts/ci-paths.sh" --files "$SCRATCH/files.$1" 2>/dev/null)" || plan=""
    while IFS=$'\t' read -r j _; do
      [ -n "$j" ] || continue
      k="$(sed -E 's/[ (/].*//; s/-/_/g' <<<"$j")"
      if grep -qxE "($k|full)=true" <<<"$plan"; then where=reach; fi
    done <<<"$jobs"
  fi
  case "$where" in
    diff) echo "  hint: likely in the pull request's own diff" ;;
    reach) echo "  hint: likely in what its paths run (scripts/ci-paths.sh), not in its diff" ;;
    *) echo "  hint: likely unrelated to it (a flake, or another entry of the group): queue it again by hand once you know" ;;
  esac
}

pr_state() { # N: "STATE QUEUE-ENTRY-STATE", or nothing when GitHub cannot say
  api gh api graphql -F owner='{owner}' -F name='{repo}' -F n="$1" \
    -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){state mergeQueueEntry{state}}}}' \
    -q '.data.repository.pullRequest | .state + " " + (.mergeQueueEntry.state // "none")' 2>/dev/null || true
}

# REASON: why GitHub last took pull request N out of the queue, and NO_RUN=1
# when Gate never ran for that entry. Empty when GitHub cannot say.
left_why() { # N
  local out added
  REASON="" NO_RUN=""
  out="$(api gh api graphql -F owner='{owner}' -F name='{repo}' -F n="$1" \
    -f query='query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){timelineItems(last:2,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on AddedToMergeQueueEvent{added:createdAt} ... on RemovedFromMergeQueueEvent{reason}}}}}}' \
    -q '.data.repository.pullRequest.timelineItems.nodes | .[1].reason + " " + .[0].added' 2>/dev/null)" || return 0
  # Also what an entry in another order, or none, comes to.
  [[ "$out" =~ ^([a-z_]+)\ ([0-9TZ:-]+)$ ]] || return 0
  REASON="${BASH_REMATCH[1]}" added="${BASH_REMATCH[2]}"
  out="$(api gh run list --workflow gate.yml --event merge_group --limit 100 --json headBranch,createdAt \
    -q "[.[] | select((.headBranch | startswith(\"gh-readonly-queue/main/pr-$1-\")) and .createdAt >= \"$added\")] | length" 2>/dev/null)" || return 0
  [ "$out" != 0 ] || NO_RUN=1
}

# One look at a pull request to be queued once more: 0 queued, 3 not yet, 1 not
# to be, the reason said. Run in a shell of its own, so that a read that fails
# ends this pull request's second try and not the watch of the others.
again() { # N
  local m
  # Reading mergeable is what makes GitHub work it out.
  m="$(api gh pr view "$1" --json mergeable -q .mergeable)" || return 1
  case "$m" in
    MERGEABLE) ONCE=1 enqueue "$1" ;;
    CONFLICTING) echo "queue: #$1 conflicts with main" >&2; return 1 ;;
    *) return 3 ;;
  esac
}

# Until each is merged or has left the queue. A read that fails keeps
# watching; one out of the queue is read once more before it is reported.
watch() { # N...
  local left=("$@") st n2 rest rc=0 r
  local -A second=() # by number: waiting to be queued again, queued again, or done
  while [ "${#left[@]}" -gt 0 ]; do
    rest=()
    for n2 in "${left[@]}"; do
      st="$(pr_state "$n2")"
      if [ -z "$st" ]; then
        rest+=("$n2")
        continue
      elif [ "${second[$n2]:-}" = waiting ]; then
        # Merged, closed or queued by hand meanwhile: watched like any other.
        if [ "$st" = "OPEN none" ]; then
          r=0
          (again "$n2") || r=$?
          case "$r" in
            0) second[$n2]=queued rest+=("$n2"); continue ;;
            3) rest+=("$n2"); continue ;;
          esac
          st="$(pr_state "$n2")"
        fi
        second[$n2]="done"
      elif [[ "$st" == "OPEN none" || "$st" == CLOSED\ * ]]; then
        sleep "$POLL"
        st="$(pr_state "$n2")"
      fi
      case "$st" in
        MERGED\ *) echo "queue: #$n2 merged" ;;
        "OPEN none" | CLOSED\ *)
          left_why "$n2"
          if [ "$st" = "OPEN none" ] && [ "$REASON" = invalid_merge_commit ] && [ -n "$NO_RUN" ] && [ -z "${second[$n2]:-}" ]; then
            second[$n2]=waiting
            echo "queue: #$n2 was taken out before any run: GitHub could not make its merge commit. It is queued once more when GitHub calls it mergeable"
            rest+=("$n2")
            continue
          fi
          report_exit "$n2"; rc=1
          if [ "${second[$n2]:-}" = queued ] && [ "$REASON" = invalid_merge_commit ] && [ -n "$NO_RUN" ]; then
            echo "  dropped the same way twice. Those queued again some minutes later went in unchanged: do that by hand"
          fi
          ;;
        *) rest+=("$n2") ;;
      esac
    done
    left=("${rest[@]+"${rest[@]}"}")
    [ "${#left[@]}" -gt 0 ] || break
    if ! time_left; then
      rest=()
      for n2 in "${left[@]}"; do
        if [ "${second[$n2]:-}" = waiting ]; then echo "queue: #$n2: the wait is over and it is not queued again: GitHub does not call it mergeable yet, its gate is not green, or the queue holds the other kind" >&2
        else rest+=("$n2"); fi
      done
      [ "${#rest[@]}" = 0 ] || echo "queue: the wait is over, still in the queue and no longer watched: ${rest[*]}" >&2
      return 1
    fi
    sleep "$POLL"
  done
  return "$rc"
}

# Whether the green run of #n was the whole of its pull request's tier, by what
# that run's own plan says: planned anew here, the two could disagree. A run
# that does not say has not shown it.
whole_gate() {
  local c
  c="$(api gh api "repos/{owner}/{repo}/actions/runs/$run/jobs?per_page=100" \
    -q '.jobs[] | select(.name == "plan") | .steps[] | select(.name == "The browser shards are left to a batch") | .conclusion')" || return 1
  case "$c" in
    skipped) return 0 ;;
    success) echo "queue: #$n is not queued alone: this change needs the browser shards, and its gate left them to a batch" >&2 ;;
    *) echo "queue: #$n is not queued alone: its Gate run $run does not say whether it left the browser shards to a batch" >&2 ;;
  esac
  echo "  land it with: scripts/rollup.sh $n@$head   (others can be named beside it)" >&2
  echo "  a dependency bot's pull request too: read that commit first, and name the new one if the bot has rebased it" >&2
  return 1
}

# Queues pull request N once its gate is green and nothing of the other kind is
# in the queue; returns 1, having said why, when it does not.
enqueue() { # N
  local branch="" pos
  n="$1"
  while :; do
    wait_gate || return "$?"
    # Before any wait for the queue: a refusal is not worth one.
    [ -n "$branch" ] || branch="$(api gh pr view "$n" --json headRefName -q .headRefName)" || return 1
    [[ "$branch" == land/rollup-* ]] || whole_gate || return 1
    [ -z "$with_ci" ] || break
    others_in_queue "$n" "${kind[$n]}"
    [ -n "$OTHERS" ] || break
    [ -z "${ONCE:-}" ] || return 3
    if [ -n "$wait" ] && time_left; then
      # The gate is read again after the wait: a push meanwhile is a new head.
      sleep "$POLL"
      continue
    fi
    if [ "${kind[$n]}" = ci ]; then
      echo "queue: #$n changes CI (.github/ or scripts/) and the queue holds $OTHERS, which do not: a group with a change to CI makes main run everything again and a release candidate wait for it. --wait queues it once they have left; --with-ci-paths queues it now." >&2
    else
      echo "queue: #$n changes no CI path and the queue holds $OTHERS, which change CI (.github/ or scripts/): a group with a change to CI makes main run everything again and a release candidate wait for it. --wait queues it once they have left; --with-ci-paths queues it now." >&2
    fi
    return 1
  done
  # A batch (scripts/rollup.sh) lands only as that script built it, and while
  # every member is as it was merged into it: one closed or pushed to since may
  # have been withdrawn.
  if [[ "$branch" == land/rollup-* ]]; then
    bash "$REPO_ROOT/scripts/rollup.sh" --check "$n" "$head" || return 1
  fi
  # The head the verdict was read for: a push since then is refused.
  pos="$(gh api graphql -f id="$id" -f oid="$head" -q .data.enqueuePullRequest.mergeQueueEntry.position \
    -f query='mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{position}}}')" || return 1
  echo "queue: #$n queued at position $pos"
  sent[$n]="$head"
}

flake_warning

# The order: the kind the queue holds now first (none: no CI first), then the
# other; within each, by rank, then as given.
declare -A kind=() rank=() sent=()
for n in "${nums[@]}"; do
  kind_of "$n"
  kind[$n]="$KIND" rank[$n]="$RANK"
done
first=other
if [ "${#nums[@]}" -gt 1 ]; then
  read_queue
  if [ -n "${QUEUE[0]:-}" ]; then kind_of "${QUEUE[0]}"; first="$KIND"; fi
fi
order=()
for k in "$first" $([ "$first" = ci ] && echo other || echo ci); do
  for r in 0 1 2 3 4; do
    for n in "${nums[@]}"; do
      [ "${kind[$n]}" = "$k" ] && [ "${rank[$n]}" = "$r" ] && [[ " ${order[*]-} " != *" $n "* ]] && order+=("$n")
    done
  done
done
[ "${#order[@]}" = 1 ] || echo "queue: in this order: $(printf '#%s ' "${order[@]}")"

rc=0
queued=()
for n in "${order[@]}"; do
  if enqueue "$n"; then queued+=("$n"); else rc=1; fi
done

if [ -n "$wait" ] && [ "${#queued[@]}" -gt 0 ]; then
  watch "${queued[@]}" || rc=1
fi
exit "$rc"
