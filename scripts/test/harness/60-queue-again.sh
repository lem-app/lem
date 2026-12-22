#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# An entry GitHub dropped for want of a merge commit, before any run, is queued
# once more by queue.sh --wait; one that left for any other reason is not. A
# made-up GitHub: each file of $QG holds one kind of answer, a line a read, the
# last one repeating, and queue.sh's own filters read the JSON ones.
QG=/tmp/qg
mkdir -p "$QG/bin"
cat >"$QG/bin/gh" <<'EOF'
#!/usr/bin/env bash
q=""
for ((i = 1; i < $#; i++)); do [ "${!i}" != -q ] || { j=$((i + 1)); q="${!j}"; }; done
next() { # FILE: its next line
  local n; n=$(($(cat "$QG/$1.n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$QG/$1.n"
  sed -n "${n}p;\$p" "$QG/$1" | head -1
}
case "$*" in
  "pr view"*mergeable*) next mergeable | tee -a "$QG/log" ;;
  "pr view"*headRefName*) next branch ;;
  "pr view"*) echo "OPEN $(printf 'a%.0s' {1..40}) PR_node" ;;
  "pr checks"*) echo "$(next gate) 1" ;;
  "run list"*"--event pull_request"*) echo "1 completed success" ;;
  "run list"*createdAt*) jq -r "$q" "$QG/runs" ;;
  "api graphql"*timelineItems*) jq -r "$q" <<<"$(next timeline)" ;;
  "api graphql"*mergeQueueEntry\{state*) next states ;;
  "api graphql"*enqueuePullRequest*) echo queued >>"$QG/log"; echo 1 ;;
  "api repos/"*) echo docs/a.md ;;
esac
EOF
chmod +x "$QG/bin/gh"
export QG
qg_left() { # reason: the timeline of an entry added at 01:46 that left for it
  jq -nc --arg r "$1" '{data: {repository: {pullRequest: {timelineItems: {nodes: [{added: "2026-01-01T01:46:02Z"}, {reason: $r}]}}}}}'
}
qg_run() { # when, the pull request: a queue run
  jq -nc --arg at "$1" --arg n "$2" '[{headBranch: "gh-readonly-queue/main/pr-\($n)-abc", createdAt: $at}]' >"$QG/runs"
}
qg_world() { # reason: out of the queue, then, queued again, merged
  rm -f "$QG"/*.n "$QG/log"
  printf '%s\n' "OPEN none" "OPEN none" "OPEN QUEUED" "MERGED none" >"$QG/states"
  echo MERGEABLE >"$QG/mergeable"; echo pass >"$QG/gate"; echo feat/x >"$QG/branch"; echo '[]' >"$QG/runs"
  qg_left "$1" >"$QG/timeline"
}
qg() { PATH="$QG/bin:$PATH" LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX="${LEM_QUEUE_WAIT_MAX:-60}" bash scripts/queue.sh --wait 7 >"$QG/out" 2>&1; }
qg_log() { paste -sd' ' "$QG/log"; }
qg_once() { # what it says: queued one time, reported, and red
  ! qg && [ "$(grep -c '^queued$' "$QG/log")" = 1 ] && grep -q "#7 left the queue without merging" "$QG/out" && grep -qF -- "$1" "$QG/out"
}

qg_world invalid_merge_commit
printf '%s\n' UNKNOWN UNKNOWN MERGEABLE >"$QG/mergeable"
check "queue again: dropped for want of a merge commit, it goes in once more when GitHub calls it mergeable" \
  eval 'qg && [ "$(qg_log)" = "queued UNKNOWN UNKNOWN MERGEABLE queued" ] && grep -qx "queue: #7 merged" "$QG/out"'
check "queue again: ... and says so" grep -q "#7 was taken out before any run: GitHub could not make its merge commit" "$QG/out"
qg_world invalid_merge_commit; echo "OPEN none" >"$QG/states"
check "queue again: a second time ends it, with the reason" \
  eval '! qg && [ "$(grep -c "^queued$" "$QG/log")" = 2 ] && grep -qx "  GitHub.s reason: invalid_merge_commit" "$QG/out"'
for r in failed_checks merge_conflict manual; do
  qg_world "$r"
  check "queue again: one that left for $r is not queued again" qg_once "GitHub's reason: $r"
done
qg_world invalid_merge_commit; qg_run 2026-01-01T01:46:10Z 7
check "queue again: nor one that had a run" qg_once "GitHub's reason: invalid_merge_commit"
qg_world invalid_merge_commit; qg_run 2026-01-01T00:10:00Z 7
check "queue again: a run of an earlier entry of it does not count" eval 'qg && [ "$(qg_log)" = "queued MERGEABLE queued" ]'
qg_world invalid_merge_commit; qg_run 2026-01-01T01:46:10Z 77
check "queue again: ... nor another pull request's" eval 'qg && [ "$(qg_log)" = "queued MERGEABLE queued" ]'
qg_world invalid_merge_commit; echo CONFLICTING >"$QG/mergeable"
check "queue again: one that conflicts is not queued again" qg_once "#7 conflicts with main"
qg_world invalid_merge_commit; echo UNKNOWN >"$QG/mergeable"
check "queue again: one GitHub never calls mergeable is not queued again" eval 'LEM_QUEUE_WAIT_MAX=3 qg_once "still cannot say whether it merges"'
qg_world invalid_merge_commit; printf '%s\n' pass fail >"$QG/gate"
check "queue again: one whose gate is red by then is not queued again" qg_once "#7: gate failed"
qg_world invalid_merge_commit; printf '%s\n' feat/x land/rollup-x >"$QG/branch"
check "queue again: a batch that is no longer as it was built is not queued again" qg_once "rollup: #7 could not be read"
qg_world invalid_merge_commit; echo "CLOSED none" >"$QG/states"
check "queue again: one closed meanwhile is not queued again" qg_once "GitHub's reason: invalid_merge_commit"
qg_world invalid_merge_commit; echo '{"data": null}' >"$QG/timeline"
check "queue again: with no reason to read it is not queued again" qg_once "it is not queued again"
