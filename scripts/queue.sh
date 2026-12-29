#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Land reviewed pull requests through main's merge queue: each goes in once `gate`
# is green on the commit its review read, and is watched until it is merged or
# has left the queue. `gh pr merge` cannot: it needs the repository's auto-merge
# setting, which is off.
#
#   scripts/queue.sh N@COMMIT [N@COMMIT...]
#   LEM_QUEUE_WAIT_MAX=7200                    # the whole run's wait, in seconds
#   LEM_QUEUE_RENEW_WAIT=120                   # for GitHub to answer a reopening, in seconds
#
# COMMIT is all 40 digits: fewer could be made to match another. That it was
# reviewed is for whoever runs this to know. Refused: a pull request that is not
# open, is a draft, has another head than COMMIT, conflicts with main, has a red
# gate, stands on another's branch, or would go into a main that is shut
# (scripts/main-open.sh, which says the way in for the fix). A stack lands from
# the bottom up: when the lower one has merged, GitHub moves the next onto main,
# which needs a Gate run of its own there.
#
# A green gate without the jobs the change needs (scripts/ci-table.txt) came from
# an older main's plan. The pull request is closed and reopened for a Gate on main as it
# is, which is then waited for; refused when that one leaves them out too. A
# Dependabot one is refused at once: closed, it loses its branch.
#
# Several are queued as each turns green, and those green at once in the order
# that costs least when one fails, since every entry behind a failed one is built
# again: docs, tests, code, reviewed areas, CI (ci-paths.sh --classify), as given
# otherwise. One that leaves the queue is reported with its run, job, failing
# test lines and a hint of where the failure lies, and is not queued again: a red
# run is for a person to read. The one exception had no run at all.
# GitHub drops an entry within seconds as `invalid_merge_commit` when it cannot
# make its merge; seen when the head holds commits of another pull request that
# was queued or had just merged, and gone with nothing changed once GitHub had
# worked out the pull request anew. That one is queued once more, when GitHub
# calls it mergeable and with every check of a first time. Of seven such second
# tries two were dropped the same way again, so a second time is reported with
# what to do.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
# shellcheck source=lib/base-change.sh
. "$REPO_ROOT/scripts/lib/base-change.sh"
# shellcheck source=lib/gh-retry.sh
. "$REPO_ROOT/scripts/lib/gh-retry.sh"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

usage() { echo "usage: scripts/queue.sh N@COMMIT [N@COMMIT...], each at the commit its review read, all 40 digits" >&2; exit 2; }
nums=()
declare -A want=()
for a in "$@"; do
  [[ "$a" =~ ^([1-9][0-9]*)@([0-9a-f]{40})$ ]] || { echo "queue: $a is not N@COMMIT" >&2; usage; }
  n="${BASH_REMATCH[1]}"
  [ -z "${want[$n]:-}" ] || { echo "queue: #$n is named twice" >&2; usage; }
  nums+=("$n") want[$n]="${BASH_REMATCH[2]}"
done
[ "${#nums[@]}" -gt 0 ] || usage
WAIT_MAX="${LEM_QUEUE_WAIT_MAX:-7200}"
POLL="${LEM_QUEUE_POLL:-60}"
# Never longer than a poll: a test that polls at once backs off at once too.
BACKOFF="${LEM_QUEUE_BACKOFF:-$((POLL < 5 ? POLL : 5))}"
RENEW_WAIT="${LEM_QUEUE_RENEW_WAIT:-120}"
echo "queue: waiting at most $((WAIT_MAX / 60)) min in all (LEM_QUEUE_WAIT_MAX=$WAIT_MAX s)"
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

runs_of() { # COMMIT: "id status conclusion created" of each of its own runs
  api gh run list --workflow gate.yml --event pull_request --commit "$1" --limit 100 \
    --json databaseId,status,conclusion,createdAt -q '.[] | "\(.databaseId) \(.status) \(.conclusion) \(.createdAt)"'
}

# From the pull request's own run only: a green manual dispatch says nothing
# about the head. And only from the newest run of the head that was not
# cancelled: a run cancelled for a newer one still ends its `gate` job as
# failed, and that row is all the checks show until the newer run reaches its
# own. No such run, a run of the head still going, or no row of that run yet,
# is a verdict still to come. A run from before the pull request last changed
# its base tested another one, and the queue would throw the entry out for it
# (queue-entries.sh).
gate() { # N COMMIT, sets verdict and live, the run it is of
  local n="$1" head="$2" out runs began changed
  out="$(api gh pr checks "$n" --json name,bucket,event,link \
    -q '.[] | select(.name == "gate" and .event == "pull_request")
      | .bucket + " " + ((.link // "") | sub(".*/actions/runs/"; "") | sub("/.*"; ""))' 2>"$SCRATCH/cerr")" || {
    if grep -q "no checks reported" "$SCRATCH/cerr"; then out=""; else cat "$SCRATCH/cerr" >&2; exit 1; fi
  }
  runs="$(runs_of "$head")" || exit 1
  verdict=pending live=""
  ! awk 'NF && $2 != "completed" {f = 1} END {exit !f}' <<<"$runs" || return 0
  read -r live began <<<"$(awk 'NF && $3 != "cancelled" && $1 + 0 > m {m = $1 + 0; id = $1 " " $4} END {print id}' <<<"$runs")"
  [ -n "$live" ] || return 0
  changed="$(api gh api graphql -F o='{owner}' -F r='{repo}' -F n="$n" -f query="$BASE_CHANGE_QUERY" -q "$BASE_CHANGE_TIME")" || exit 1
  [ "$changed" = never ] || [[ "$changed" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$ ]] ||
    { echo "queue: #$n: GitHub did not say when its base last changed" >&2; exit 1; }
  if [ "$changed" != never ] && ! [[ "$began" > "$changed" ]]; then
    verdict=stale
    return 0
  fi
  out="$(awk -v r="$live" '$2 == r {print $1}' <<<"$out")"
  if grep -qvxE 'pass|pending|cancel' <<<"${out:-pending}"; then
    verdict=fail
  elif ! grep -qvx pass <<<"${out:-pending}"; then
    verdict=pass
    whole "$n" "$live" || verdict=partial
  fi
}

# The queue runs no suite: what the pull request's own Gate left out would run
# only on main. queue-entries.sh refuses such an entry there; here it costs no
# queue run.
whole() { # N RUN [going], sets lacks: the jobs it left out, or, still going, skips
  local jobs ran
  files_of "$1"
  jobs="$(bash "$REPO_ROOT/scripts/ci-paths.sh" --jobs --files "$SCRATCH/files.$1")" || exit 1
  # Asked for where a changed spec is still in the tree, which this checkout,
  # not the merged one, cannot tell: scripts/queue-entries.sh does, in the queue.
  jobs="$(grep -vxF 'burn-in / burn-in plan' <<<"$jobs" || true)"
  ran="$(api run_jobs '{owner}/{repo}' "$2" latest -q '.jobs[] | .conclusion + " " + .name')" || exit 1
  if [ -n "${3:-}" ]; then
    # A suite skipped whole goes by its call's name alone.
    lacks="$(awk -F'\t' 'NR == FNR {if (sub(/^skipped /, "")) no[$0]; next} NF {c = $0; sub(/ \/ .*/, "", c); if ($0 in no || c in no) print}' <(printf '%s\n' "$ran") - <<<"$jobs")"
  else
    lacks="$(grep . <<<"$jobs" | grep -vxF -f <(sed -n 's/^success //p' <<<"$ran") || true)"
  fi
  lacks="$(paste -sd';' - <<<"$lacks")"
  [ -z "$lacks" ]
}

refuse() { echo "queue: $*" >&2; return 1; }
gate_anew() { # N COMMIT
  echo "gh pr close $1 && gh pr reopen $1, and once its new Gate has started: scripts/queue.sh $1@$2. Not a Dependabot one, whose branch goes when it is closed: merge main into that, and have it read"
}

in_time() { # COMMAND...: tried until it holds, for RENEW_WAIT
  local end=$((SECONDS + RENEW_WAIT))
  until "$@"; do
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep "$BACKOFF"
  done
}
main_head() { api gh api 'repos/{owner}/{repo}/commits/main' -q .sha; }
merged_into() { # TEST-MERGE: the commit of the base it was made on
  [ -n "$1" ] && api gh api "repos/{owner}/{repo}/commits/$1" -q '.parents[0].sha'
}
merge_on_main() { # N
  local merge on main
  merge="$(api gh api "repos/{owner}/{repo}/pulls/$1" -q '.merge_commit_sha // empty')" &&
    on="$(merged_into "$merge")" && main="$(main_head)" && [ "$on" = "$main" ]
}
newer_run() { # COMMIT RUN, sets run
  local runs
  runs="$(runs_of "$1")" || return 1
  run="$(awk -v m="$2" '$1 + 0 > m + 0 {m = $1; f = 1} END {if (f) print m}' <<<"$runs")"
  [ -n "$run" ]
}
reopen() { # N; a signal between the two would leave it closed
  (
    trap '' INT TERM HUP
    # The signal still ends the script, whose folder goes with it.
    SCRATCH="$(mktemp -d)" || exit
    trap 'rm -rf "$SCRATCH"' EXIT
    api gh pr close "$1" >/dev/null || refuse "#$1 could not be closed to start its Gate anew" || exit
    for try in 1 2 3 4; do
      if gh pr reopen "$1" >/dev/null 2>"$SCRATCH/err"; then exit 0; fi
      sleep $((BACKOFF * try))
    done
    cat "$SCRATCH/err" >&2
    refuse "#$1 is closed now and could not be reopened: gh pr reopen $1"
  )
}

# GitHub runs a reopened pull request's Gate, its plan too, on the test merge
# it already had, and only then makes one on main as it is. Reading the pull
# request makes none, and a re-run keeps the merge of its first run. So the run
# after a stale one is the one on main; now and then a reopening makes no merge,
# hence a third.
renew() { # N COMMIT, after gate: 3 once a Gate on main has begun
  local n="$1" commit="$2" author was="$live" run="" merge on="" main=""
  author="$(api gh pr view "$n" --json author -q .author.login)" || return 1
  [[ "$author" != *dependabot* ]] ||
    refuse "#$n's green Gate left out jobs its change needs ($lacks), and a Dependabot pull request's branch goes when it is closed for another: merge main into it, and have it read" || return
  echo "queue: #$n's green Gate, run $was, left out jobs its change needs ($lacks): closing and reopening it for one on main"
  for _ in 1 2 3; do
    main="$(main_head)" || return 1
    reopen "$n" || return 1
    in_time newer_run "$commit" "$was" ||
      refuse "#$n was closed and reopened, and no Gate began in $RENEW_WAIT s: look at its checks, and once one runs: scripts/queue.sh $n@$commit" || return
    merge="$(api gh api "repos/{owner}/{repo}/actions/runs/$run" -q '.referenced_workflows[0].sha // empty')" &&
      on="$(merged_into "$merge")" || refuse "#$n: what its new Gate, run $run, tests could not be read" || return
    if [ "$on" = "$main" ]; then
      echo "$run" >"$SCRATCH/renewed.$n"
      echo "queue: #$n's new Gate, run $run, is on main: waiting for it"
      return 3
    fi
    echo "queue: #$n's new Gate, run $run, is on ${on:0:9}, an older test merge of GitHub's: waiting for one on main"
    was="$run"
    in_time merge_on_main "$n" || true
  done
  refuse "#$n was closed and reopened three times, and its newest Gate, run $run, still tests the merge into ${on:0:9}, where main was ${main:0:9}. Once GitHub's test merge is on main: scripts/queue.sh $n@$commit"
}
still_partial() { # N RUN
  refuse "#$1's Gate was started anew on main, and run $2 leaves out jobs its change needs too ($lacks). Read what its static job planned, and why: gh run view $2"
}

# One look at a pull request that is to be queued: 0 queued, 3 not yet, 1 not to
# be, the reason said. Run in a shell of its own, so that a read that fails ends
# this one's try and not the watch of the others.
enqueue() { # N
  local n="$1" commit="${want[$1]}" live lacks renewed pr state draft base head id mergeable on pos
  # Reading mergeable is what makes GitHub work it out.
  pr="$(api gh pr view "$n" --json state,isDraft,baseRefName,headRefOid,id,mergeable \
    -q '[.state, (.isDraft | tostring), .baseRefName, .headRefOid, .id, .mergeable] | join(" ")')" || return 1
  read -r state draft base head id mergeable <<<"$pr"
  [ "$state" = OPEN ] || refuse "#$n is $state" || return
  [ "$draft" = false ] || refuse "#$n is a draft" || return
  [ "$head" = "$commit" ] || refuse "#$n's head is $head, not the $commit its review read: have what was pushed since reviewed, and name that commit" || return
  if [ "$base" != main ]; then
    on="$(api gh pr list --head "$base" --state open --json number -q '.[0].number // empty')" || return 1
    refuse "#$n stands on $base${on:+ (#$on)}, not on main. Land that one first; GitHub then moves #$n onto main. Start its Gate there: $(gate_anew "$n" "$commit")" || return
  fi
  [ "$mergeable" != CONFLICTING ] || refuse "#$n conflicts with main: merge main into it, and have that read" || return
  (cd "$REPO_ROOT" && bash scripts/main-open.sh "$n") || return 1
  gate "$n" "$commit"
  renewed="$(cat "$SCRATCH/renewed.$n" 2>/dev/null)" || renewed=""
  case "$verdict" in
    pass) ;;
    pending)
      [ -z "$renewed" ] || whole "$n" "$renewed" going || still_partial "$n" "$renewed" || return
      return 3
      ;;
    stale) refuse "#$n was moved onto main after its Gate began, so that run tested another base. Start one on main: $(gate_anew "$n" "$commit")" || return ;;
    partial)
      [ -n "$renewed" ] || { renew "$n" "$commit"; return; }
      # The listing can be behind, with the run before the new one as the newest.
      [ "$live" -ge "$renewed" ] || return 3
      still_partial "$n" "$live" || return
      ;;
    *) refuse "#$n: gate failed" || return ;;
  esac
  [ "$mergeable" = MERGEABLE ] || return 3
  # A push since the head was read is refused.
  pos="$(gh api graphql -f id="$id" -f oid="$commit" -q .data.enqueuePullRequest.mergeQueueEntry.position \
    -f query='mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{position}}}')" || return 1
  echo "queue: #$n queued at position $pos"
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
rank_of() { # N, sets RANK: its riskiest class
  local c v
  files_of "$1"
  bash "$REPO_ROOT/scripts/ci-paths.sh" --classify "$SCRATCH/files.$1" >"$SCRATCH/c" ||
    { echo "queue: scripts/ci-paths.sh --classify failed" >&2; exit 1; }
  RANK=0
  while read -r c _; do
    v="RANK_$c"
    [ "${!v}" -le "$RANK" ] || RANK="${!v}"
  done <"$SCRATCH/c"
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
  jobs="$(api run_jobs '{owner}/{repo}' "$id" latest -q '.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | .name + "\t" + .html_url' 2>/dev/null)" || jobs=""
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
    plan="$(bash "$REPO_ROOT/scripts/ci-paths.sh" --files "$SCRATCH/files.$1" 2>/dev/null)" || plan=""
    while IFS=$'\t' read -r j _; do
      [ -n "$j" ] || continue
      k="$(sed -E 's/[ (/].*//; s/-/_/g' <<<"$j")"
      if grep -qx "$k=true" <<<"$plan"; then where=reach; fi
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

# Queues each once it can be, and stays until it is merged or has left the
# queue. A read that fails keeps watching; one out of the queue is read once more
# before it is reported.
land() { # N...
  local left=("$@") st n2 rest rc=0 r
  local -A first=() second=() # by number: queued a first time; waiting to be queued again, queued again, or done
  while [ "${#left[@]}" -gt 0 ]; do
    rest=()
    for n2 in "${left[@]}"; do
      if [ -z "${first[$n2]:-}" ]; then
        r=0
        (enqueue "$n2") || r=$?
        case "$r" in
          0) first[$n2]=queued rest+=("$n2") ;;
          3) rest+=("$n2") ;;
          *) rc=1 ;;
        esac
        continue
      fi
      st="$(pr_state "$n2")"
      if [ -z "$st" ]; then
        rest+=("$n2")
        continue
      elif [ "${second[$n2]:-}" = waiting ]; then
        # Merged, closed or queued by hand meanwhile: watched like any other.
        if [ "$st" = "OPEN none" ]; then
          r=0
          (enqueue "$n2") || r=$?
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
        if [ -z "${first[$n2]:-}" ] || [ "${second[$n2]:-}" = waiting ]; then echo "queue: #$n2: the wait is over and it is not queued: its gate has not finished, or GitHub does not call it mergeable yet" >&2
        else rest+=("$n2"); fi
      done
      [ "${#rest[@]}" = 0 ] || echo "queue: the wait is over, still in the queue and no longer watched: ${rest[*]}" >&2
      return 1
    fi
    sleep "$POLL"
  done
  return "$rc"
}

flake_warning

declare -A rank=()
for n in "${nums[@]}"; do
  rank_of "$n"
  rank[$n]="$RANK"
done
order=()
for r in 0 1 2 3 4; do
  for n in "${nums[@]}"; do
    [ "${rank[$n]}" != "$r" ] || order+=("$n")
  done
done
[ "${#order[@]}" = 1 ] || echo "queue: in this order: $(printf '#%s ' "${order[@]}")"

land "${order[@]}"
