#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# An entry GitHub dropped for want of a merge commit, before any run, is queued
# once more by queue.sh --wait, at the same commit; one that left for any other
# reason is not. A made-up GitHub: each file of $QG holds one kind of answer, by
# pull request, a line a read, the last one repeating; `ERR text` is a failure.
# queue.sh's own filters read the JSON ones.
QG=/tmp/qg
QG_A="$(printf 'a%.0s' {1..40})" QG_B="$(printf 'b%.0s' {1..40})"
mkdir -p "$QG/bin"
cat >"$QG/bin/gh" <<'EOF'
#!/usr/bin/env bash
q="" n="$3" oid=""
for ((i = 1; i <= $#; i++)); do
  j=$((i + 1))
  case "${!i}" in -q) q="${!j}" ;; n=*) n="${!i#n=}" ;; id=*) n="${!i#id=}" ;; oid=*) oid="${!i#oid=}" ;; esac
done
next() { # FILE DEFAULT: its next line for this pull request
  local f="$QG/$1.$n" c v="$2"
  if [ -f "$f" ]; then
    c=$(($(cat "$f.n" 2>/dev/null || echo 0) + 1)); echo "$c" >"$f.n"
    v="$(sed -n "${c}p;\$p" "$f" | head -1)"
  fi
  [[ "$v" != "ERR "* ]] || { echo "${v#ERR }" >&2; exit 1; }
  printf '%s\n' "$v"
}
case "$*" in
  "pr view"*mergeable*) v="$(next mergeable MERGEABLE)" || exit 1; echo "$n $v" >>"$QG/log"; echo "$v" ;;
  "pr view"*"--json headRefName"*) next branch feat/x ;;
  "pr view"*) v="$(next head "OPEN $QG_A")" || exit 1; echo "$v $n" ;;
  "pr checks"*) printf '%b\n' "$(next checks "$(next gate pass) 1")" ;;
  "run list"*"--event pull_request"*) n=7; printf '%b\n' "$(next gates "1 completed success")" ;;
  "run list"*createdAt*) n=7; v="$(next runs '[]')" || exit 1; jq -r "$q" <<<"$v" ;;
  "api graphql"*timelineItems*) v="$(next timeline "$QG_INVALID")" || exit 1; jq -r "$q" <<<"$v" ;;
  "api graphql"*'mergeQueue(branch'*) n=main; next queue "" ;;
  "api graphql"*mergeQueueEntry\{state*) next states "MERGED none" ;;
  "api graphql"*enqueuePullRequest*) next enqueue 1 >"$QG/x" || exit 1; echo "$n queued ${oid:0:1}" >>"$QG/log"; cat "$QG/x" ;;
  "api repos/"*/actions/runs/*/jobs*) n="${2#*/actions/runs/}"; n="${n%%/*}"; v="$(next plan "$QG_WHOLE")" || exit 1; jq -r "$q" <<<"$v" ;;
  "api repos/"*) case "$2" in */99/files) echo .github/x.yml ;; *) echo docs/a.md ;; esac ;;
esac
EOF
chmod +x "$QG/bin/gh"
qg_left() { # reason: the timeline of an entry added at 01:46 that left for it
  jq -nc --arg r "$1" '{data: {repository: {pullRequest: {timelineItems: {nodes: [{added: "2026-01-01T01:46:02Z"}, {reason: $r}]}}}}}'
}
QG_INVALID="$(qg_left invalid_merge_commit)"
# The jobs of a Gate run that left nothing to a batch.
QG_WHOLE='{"jobs": [{"name": "plan", "steps": [{"name": "The browser shards are left to a batch", "conclusion": "skipped"}]}]}'
export QG QG_A QG_INVALID QG_WHOLE
qg_run() { # when, the pull request: a queue run
  jq -nc --arg at "$1" --arg n "$2" '[{headBranch: "gh-readonly-queue/main/pr-\($n)-abc", createdAt: $at}]'
}
qg_set() { printf '%s\n' "${@:2}" >"$QG/$1"; } # file, its lines
qg_world() { # #7 is dropped, and, queued again, merged; its first two reads are one look
  find "$QG" -maxdepth 1 -type f -delete
  qg_set states.7 "OPEN none" "OPEN none" "OPEN none" "OPEN QUEUED" "MERGED none"
}
# Ended from outside too: a loop with no end is a failed test, not a harness
# that hangs.
qg() { PATH="$QG/bin:$PATH" LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX="${QG_MAX:-60}" timeout 20 bash scripts/queue.sh --wait "${@:-7}" >"$QG/out" 2>&1; }
qg_log() { paste -sd'|' "$QG/log"; }
qg_says() { grep -qF -- "$1" "$QG/out"; }
qg_ok() { qg && [ "$(qg_log)" = "$1" ] && qg_says "queue: #7 merged" && ! qg_says "left the queue"; } # what was asked, in order
qg_once() { # what it says: queued one time, reported, and red
  local rc=0
  qg || rc=$?
  [ "$rc" = 1 ] && [ "$(grep -c '^7 queued' "$QG/log")" = 1 ] && qg_says "#7 left the queue without merging" && qg_says "$1" && ! qg_says "do that by hand"
}

qg_world; qg_set mergeable.7 UNKNOWN MERGEABLE; qg_set states.7 "OPEN none" "OPEN none" "OPEN none" "OPEN none" "OPEN QUEUED" "MERGED none"
check "queue again: dropped for want of a merge commit, it goes in once more when GitHub calls it mergeable" qg_ok "7 queued a|7 UNKNOWN|7 MERGEABLE|7 queued a"
check "queue again: ... and says so" qg_says "#7 was taken out before any run: GitHub could not make its merge commit"
qg_world; qg_set states.7 "OPEN none"
qg_twice() { ! qg && [ "$(grep -c '^7 queued' "$QG/log")" = 2 ] && qg_says "GitHub's reason: invalid_merge_commit" && qg_says "do that by hand" && ! qg_says "likely left for another reason"; }
check "queue again: a second time ends it, with the reason and what to do" qg_twice
for r in failed_checks merge_conflict manual; do
  qg_world; qg_left "$r" >"$QG/timeline.7"
  check "queue again: one that left for $r is not queued again" qg_once "GitHub's reason: $r"
done
qg_world; qg_run 2026-01-01T01:46:10Z 7 >"$QG/runs.7"
check "queue again: nor one that had a run" qg_once "GitHub's reason: invalid_merge_commit"
qg_world; qg_set runs.7 "ERR HTTP 401: Bad credentials"
check "queue again: nor one whose runs cannot be read" qg_once "GitHub's reason: invalid_merge_commit"
qg_world; qg_run 2026-01-01T00:10:00Z 7 >"$QG/runs.7"
check "queue again: a run of an earlier entry of it does not count" qg_ok "7 queued a|7 MERGEABLE|7 queued a"
qg_world; qg_run 2026-01-01T01:46:10Z 77 >"$QG/runs.7"
check "queue again: ... nor another pull request's" qg_ok "7 queued a|7 MERGEABLE|7 queued a"
QG_T=0
for t in '{"data": null}' '{"data": {"repository": {"pullRequest": {"timelineItems": {"nodes": [{"reason": "invalid_merge_commit"}]}}}}}' \
  '{"data": {"repository": {"pullRequest": {"timelineItems": {"nodes": [{"reason": "invalid_merge_commit"}, {"added": "2026-01-01T01:46:02Z"}]}}}}}' \
  "$(qg_left 'invalid_merge_commit x')"; do
  qg_world; qg_set timeline.7 "$t"
  check "queue again: a timeline that does not end in an entry and its removal is no reason to ($((++QG_T)))" qg_once "it is not queued again"
done

# At the commit it was queued at, and through what a first time goes through.
qg_world; qg_set states.7 "OPEN none"; qg_set head.7 "OPEN $QG_A" "OPEN $QG_B"
check "queue again: one pushed to since is not queued again, whatever its gate" qg_once "was pushed to since it was queued at aaaaaaaa: its head is bbbbbbbb"
qg_world; qg_set states.7 "OPEN none"; qg_set mergeable.7 CONFLICTING
check "queue again: one that conflicts is not queued again" qg_once "#7 conflicts with main"
qg_world; qg_set states.7 "OPEN none"; qg_set gate.7 pass fail
check "queue again: one whose gate is red by then is not queued again" qg_once "#7: gate failed"
qg_world; qg_set states.7 "OPEN none"; qg_set branch.7 feat/x land/rollup-x
check "queue again: a batch that is no longer as it was built is not queued again" qg_once "rollup: #7 could not be read"
qg_world; qg_set queue.main "" 99 ""; qg_set states.7 "OPEN none" "OPEN none" "OPEN none" "OPEN none" "OPEN QUEUED" "MERGED none"
check "queue again: it waits while the queue holds changes to CI" qg_ok "7 queued a|7 MERGEABLE|7 MERGEABLE|7 queued a"
qg_world; qg_set states.7 "OPEN none"; qg_set mergeable.7 "ERR HTTP 401: Bad credentials"
check "queue again: mergeable that cannot be read is told as GitHub said it" qg_once "Bad credentials"

# What happened to it meanwhile.
qg_world; qg_set states.7 "OPEN none" "OPEN none" "MERGED none"
check "queue again: merged meanwhile, it is reported so" qg_ok "7 queued a"
qg_world; qg_set states.7 "OPEN none" "OPEN none" "OPEN none" "MERGED none"; qg_set head.7 "OPEN $QG_A" "MERGED $QG_A"
check "queue again: ... in the moment between two reads too" qg_ok "7 queued a|7 MERGEABLE"
qg_world; qg_set states.7 "OPEN none" "OPEN none" "CLOSED none"
check "queue again: one closed meanwhile is not queued again" qg_once "GitHub's reason: invalid_merge_commit"
qg_world; qg_set states.7 "OPEN none" "OPEN none" "OPEN none" "CLOSED none"; qg_set head.7 "OPEN $QG_A" "CLOSED $QG_A"
check "queue again: ... in the moment between two reads too: closed" qg_once "#7 is CLOSED"
qg_world; qg_set states.7 "OPEN none" "OPEN none" "OPEN QUEUED" "MERGED none"
check "queue again: one queued by hand meanwhile is watched on" qg_ok "7 queued a"
qg_world; qg_set enqueue.7 1 "ERR GraphQL: already in the queue"
check "queue again: ... in the moment between two reads too: queued" qg_ok "7 queued a|7 MERGEABLE"
qg_world; qg_set states.7 "OPEN none" "OPEN none" "" "OPEN none" "OPEN QUEUED" "MERGED none"
check "queue again: a state that could not be read once does not use up the second try" qg_ok "7 queued a|7 MERGEABLE|7 queued a"

# Others are watched while one waits, and whatever becomes of it.
qg_world; qg_set states.7 "OPEN none"; qg_set mergeable.7 UNKNOWN
qg_set states.8 "OPEN QUEUED" "OPEN none"; qg_left failed_checks >"$QG/timeline.8"
qg_both() { ! QG_MAX=4 qg 7 8 && qg_says "#8 left the queue" && qg_says "GitHub's reason: failed_checks" && qg_says "$1" && ! qg_says "no longer watched"; }
check "queue again: another is watched and reported while one waits to be mergeable, for as long as the wait" qg_both "#7: the wait is over and it is not queued again"
qg_world; qg_set states.7 "OPEN none"; qg_set gate.7 pass pending
qg_set states.8 "OPEN QUEUED" "OPEN none"; qg_left failed_checks >"$QG/timeline.8"
check "queue again: ... and while one waits for its gate" qg_both "#7: the wait is over and it is not queued again"
qg_world; qg_set head.7 "OPEN $QG_A" "ERR HTTP 401: Bad credentials"
qg_set states.7 "OPEN none"; qg_set states.8 "OPEN QUEUED" "OPEN QUEUED" "OPEN QUEUED" "OPEN none"; qg_left failed_checks >"$QG/timeline.8"
check "queue again: a read that fails in one's second try ends that one's alone" qg_both "#7 left the queue"
