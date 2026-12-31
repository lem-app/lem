#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# A fake gh: the pull request from QU_STATE and QU_HEAD; `pr checks` answers
# from the files $QU/checks.1, .2, ... (one per call, the last one repeating),
# each line "name bucket event [run]" (run 1 unless given), through the
# caller's own -q filter, and a file holding "ERR <text>" is a failure with
# that text; `run list` answers from QU_RUNS, lines "id status conclusion
# head" (run 1, finished, on the head, unless given), those of the commit
# asked for; the enqueue is refused unless it expects the head GitHub has
# (QU_HEAD_NOW). aaa and bbb stand for whole commits. The green Gate ran every
# job there is. Main has no full run, so it is shut to all but a pull request
# labelled as its fix, which each is here unless QU_SHUT is set.
QU=/tmp/qu
QU_A="$(printf 'a%.0s' {1..40})" QU_B="$(printf 'b%.0s' {1..40})"
S7="7@$QU_A"
mkdir -p "$QU/bin"
cat >"$QU/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$QU/calls"
q=""
for ((i = 1; i < $#; i++)); do [ "${!i}" != -q ] || { j=$((i + 1)); q="${!j}"; }; done
case "$1 $2" in
  "pr view") echo "${QU_STATE:-OPEN} false main $QU_A PR_node MERGEABLE" ;;
  "pr checks")
    i=$(($(cat "$QU/n" 2>/dev/null || echo 0) + 1))
    echo "$i" >"$QU/n"
    while [ "$i" -gt 1 ] && [ ! -f "$QU/checks.$i" ]; do i=$((i - 1)); done
    if grep -q '^ERR ' "$QU/checks.$i"; then sed 's/^ERR //' "$QU/checks.$i" >&2; exit 1; fi
    jq -Rn '[inputs | split(" ") | {name: .[0], bucket: .[1], event: .[2],
      link: "https://github.com/o/r/actions/runs/\(.[3] // "1")/job/9"}]' "$QU/checks.$i" | jq -r "$q"
    ;;
  "run list")
    [ -z "${QU_RUNS_FAIL:-}" ] || { echo "HTTP 502: Bad gateway" >&2; exit 1; }
    c=""
    for ((i = 1; i < $#; i++)); do [ "${!i}" != --commit ] || { j=$((i + 1)); c="${!j}"; }; done
    case " $* " in *" --workflow gate.yml --event pull_request "*) ;; *) exit 1 ;; esac
    printf '%b' "${QU_RUNS-1 completed success aaa\n}" | sed "s/ aaa\$/ $QU_A/" |
      jq -Rn --arg c "$c" '[inputs | split(" ") | select(.[3] == $c) |
        {databaseId: (.[0] | tonumber), status: .[1], conclusion: .[2]}]' | jq -r "$q"
    ;;
  "api graphql")
    # Never moved to another base; a watched pull request's state from QU_WATCH.
    case "$*" in *BASE_REF_CHANGED_EVENT*) echo never; exit 0 ;; *'pullRequest(number'*) echo "${QU_WATCH:-MERGED none}"; exit 0 ;; esac
    case "$*" in *'expectedHeadOid:$oid'*) ;; *) exit 1 ;; esac
    case " $* " in *" id=PR_node "*" oid=${QU_HEAD_NOW:-$QU_A} "*) echo 3 >"$QU/enqueued"; echo 3 ;; *) echo "GraphQL: head changed" >&2; exit 1 ;; esac
    ;;
  # A pull request's files from $QU/files.<number>.
  "api --paginate") sed 's/^/success /' <<<"$QU_JOBS" ;;
  "api repos/"*/labels) [ -n "${QU_SHUT:-}" ] || echo fixes-main; exit 0 ;;
  "api repos/"*) n="${2%/files}"; cat "$QU/files.${n##*/}" 2>/dev/null; exit 0 ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$QU/bin/gh"
QU_JOBS="$(bash scripts/ci-paths.sh --jobs --all; sed -nE "s/^job pull +[^ ]+ +//p" scripts/ci-table.txt)"
export QU QU_A QU_JOBS
qu() { # each successive checks call's rows, then queue.sh's arguments after --
  rm -f "$QU"/checks.* "$QU/n" "$QU/enqueued" "$QU/calls"
  local i=0
  while [ "$1" != -- ]; do i=$((i + 1)); printf '%b' "$1" >"$QU/checks.$i"; shift; done
  shift
  PATH="$QU/bin:$PATH" REPO=o/r LEM_QUEUE_POLL=0 LEM_QUEUE_WAIT_MAX="${QU_MAX:-60}" scripts/queue.sh "$@" >"$QU/out" 2>&1
}
queued() { [ -f "$QU/enqueued" ]; }
qu_refused() { ! qu "$@" && ! queued; }
qu_red() { qu_refused "$@" && grep -qx "queue: #7: gate failed" "$QU/out"; }
qu_unfinished() { QU_MAX=0 qu_refused "$@" && grep -q "#7: the wait is over and it is not queued: its gate has not finished" "$QU/out"; }
PR=pull_request
check "queue.sh: a green gate is queued, and seen merged" eval 'qu "plan fail $PR\ngate pass $PR\n" -- $S7 && queued && grep -qx "queue: #7 queued at position 3" "$QU/out" && grep -qx "queue: #7 merged" "$QU/out"'
check "queue.sh: a red main refuses it, whatever its gate, and says the way out" \
  eval 'QU_SHUT=1 qu_refused "gate pass $PR\n" -- $S7 && grep -q "main is shut: no full run of it has ended" "$QU/out" && grep -q "gh pr revert .*fixes-main" "$QU/out"'
sed '/scripts\/main-open.sh "\$n"/d' scripts/queue.sh >scripts/qu-mutant.sh
check "queue.sh plant: ... not without the rule" \
  eval '! cmp -s scripts/queue.sh scripts/qu-mutant.sh && ! QU_SHUT=1 qu_refused "gate pass $PR\n" -- $S7 || { rm -f "$QU/n" "$QU/enqueued"; QU_SHUT=1 REPO=o/r PATH="$QU/bin:$PATH" LEM_QUEUE_POLL=0 bash scripts/qu-mutant.sh $S7 >/dev/null 2>&1 && queued; }'
rm scripts/qu-mutant.sh
check "queue.sh: a failed gate is refused" qu_red "gate fail $PR\n" -- $S7
check "queue.sh: a skipped gate is refused" qu_red "gate skipping $PR\n" -- $S7
check "queue.sh: a cancelled gate is not queued" qu_unfinished "gate cancel $PR\n" -- $S7
check "queue.sh: a running gate is not queued" qu_unfinished "gate pending $PR\n" -- $S7
check "queue.sh: no gate row yet is not queued" qu_unfinished "plan pass $PR\n" -- $S7
check "queue.sh: a failed gate beside a green manual dispatch is refused" qu_red "gate fail $PR\ngate pass workflow_dispatch\n" -- $S7
check "queue.sh: a green manual dispatch alone is not queued" qu_unfinished "gate pass workflow_dispatch\n" -- $S7
check "queue.sh: another job named like the gate does not count" qu_unfinished "go (gate) pass $PR\n" -- $S7
check "queue.sh: a green gate beside a failed one is refused" qu_red "gate pass $PR\ngate fail $PR\n" -- $S7
check "queue.sh: queued once the gate turns green" eval 'qu "ERR no checks reported on the x branch" "plan pass $PR\n" "gate cancel $PR\n" "gate pending $PR\n" "gate pass $PR\n" -- $S7 && queued && [ "$(cat "$QU/n")" = 5 ]'
check "queue.sh: a gate that fails while it is waited for is refused" qu_red "gate pending $PR\n" "gate fail $PR\n" -- $S7
check "queue.sh: a gh error stops it" eval 'qu_refused "ERR HTTP 401: Bad credentials" -- $S7 && [ "$(cat "$QU/n")" = 1 ] && grep -q "Bad credentials" "$QU/out"'
check "queue.sh: a push after the head was read is refused" eval 'QU_HEAD_NOW=bbb qu_refused "gate pass $PR\n" -- $S7'
check "queue.sh: a merged pull request is refused" eval 'QU_STATE=MERGED qu_refused "gate pass $PR\n" -- $S7 && grep -q "#7 is MERGED" "$QU/out"'
check "queue.sh: a closed pull request is refused" eval 'QU_STATE=CLOSED qu_refused "gate pass $PR\n" -- $S7 && grep -q "#7 is CLOSED" "$QU/out"'
qu_usage() { qu -- "$@"; [ $? = 2 ] && [ ! -f "$QU/calls" ] && grep -q "usage: scripts/queue.sh N@COMMIT" "$QU/out"; }
check "queue.sh: nothing named is a usage error before any gh call" qu_usage
check "queue.sh: a pull request without its commit is" qu_usage 7
check "queue.sh: ... a commit cut short" qu_usage 7@aaaaaaaa
check "queue.sh: ... one named twice" qu_usage $S7 "7@$QU_B"
check "queue.sh: ... a branch name" qu_usage my-branch
