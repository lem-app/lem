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
# (QU_HEAD_NOW).
QU=/tmp/qu
mkdir -p "$QU/bin"
cat >"$QU/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$QU/calls"
q=""
for ((i = 1; i < $#; i++)); do [ "${!i}" != -q ] || { j=$((i + 1)); q="${!j}"; }; done
case "$1 $2" in
  "pr view") echo "${QU_STATE:-OPEN} ${QU_HEAD:-aaa} PR_node" ;;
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
    printf '%b' "${QU_RUNS-1 completed success ${QU_HEAD:-aaa}\n}" |
      jq -Rn --arg c "$c" '[inputs | split(" ") | select(.[3] == $c) |
        {databaseId: (.[0] | tonumber), status: .[1], conclusion: .[2]}]' | jq -r "$q"
    ;;
  "api graphql")
    # The queue's entries from $QU/queue; a watched pull request's state from QU_WATCH.
    case "$*" in *'mergeQueue(branch'*) cat "$QU/queue" 2>/dev/null; exit 0 ;; *'pullRequest(number'*) echo "${QU_WATCH:-MERGED none}"; exit 0 ;; esac
    case "$*" in *'expectedHeadOid:$oid'*) ;; *) exit 1 ;; esac
    case " $* " in *" id=PR_node "*" oid=${QU_HEAD_NOW:-${QU_HEAD:-aaa}} "*) echo 3 >"$QU/enqueued"; echo 3 ;; *) echo "GraphQL: head changed" >&2; exit 1 ;; esac
    ;;
  # The Gate run left nothing to a batch.
  "api repos/"*/actions/runs/*/jobs*) echo skipped ;;
  # A pull request's files from $QU/files.<number>.
  "api repos/"*) n="${2%/files}"; cat "$QU/files.${n##*/}" 2>/dev/null; exit 0 ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$QU/bin/gh"
export QU
qu() { # each successive checks call's rows, then queue.sh's arguments after --
  rm -f "$QU"/checks.* "$QU/n" "$QU/enqueued" "$QU/calls"
  local i=0
  while [ "$1" != -- ]; do i=$((i + 1)); printf '%b' "$1" >"$QU/checks.$i"; shift; done
  shift
  PATH="$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh "$@" >"$QU/out" 2>&1
}
queued() { [ -f "$QU/enqueued" ]; }
qu_refused() { ! qu "$@" && ! queued; }
PR=pull_request
check "queue.sh: a green gate is queued" eval 'qu "plan fail $PR\ngate pass $PR\n" -- 7 && queued && grep -qx "queue: #7 queued at position 3" "$QU/out"'
check "queue.sh: a failed gate is refused" qu_refused "gate fail $PR\n" -- 7
check "queue.sh: a skipped gate is refused" qu_refused "gate skipping $PR\n" -- 7
check "queue.sh: a cancelled gate is refused without --wait" qu_refused "gate cancel $PR\n" -- 7
check "queue.sh: a running gate is refused without --wait" qu_refused "gate pending $PR\n" -- 7
check "queue.sh: no gate row yet is refused without --wait" qu_refused "plan pass $PR\n" -- 7
check "queue.sh: a failed gate beside a green manual dispatch is refused" qu_refused "gate fail $PR\ngate pass workflow_dispatch\n" -- 7
check "queue.sh: a green manual dispatch alone is refused" qu_refused "gate pass workflow_dispatch\n" -- 7
check "queue.sh: another job named like the gate does not count" qu_refused "go (gate) pass $PR\n" -- 7
check "queue.sh: a green gate beside a failed one is refused" qu_refused "gate pass $PR\ngate fail $PR\n" -- 7
check "queue.sh --wait: queued once the gate turns green" eval 'qu "ERR no checks reported on the x branch" "plan pass $PR\n" "gate cancel $PR\n" "gate pending $PR\n" "gate pass $PR\n" -- --wait 7 && queued && [ "$(cat "$QU/n")" = 5 ]'
check "queue.sh --wait: a gate that fails is refused" qu_refused "gate pending $PR\n" "gate fail $PR\n" -- --wait 7
check "queue.sh --wait: a gh error stops it" eval 'qu_refused "ERR HTTP 401: Bad credentials" -- --wait 7 && [ "$(cat "$QU/n")" = 1 ] && grep -q "Bad credentials" "$QU/out"'
check "queue.sh --wait: gives up on a gate that never finishes" eval 'LEM_QUEUE_WAIT_MAX=0 qu_refused "gate pending $PR\n" -- --wait 7 && grep -q "giving up" "$QU/out"'
check "queue.sh: a push after the verdict was read is refused" eval 'QU_HEAD_NOW=bbb qu_refused "gate pass $PR\n" -- 7'
check "queue.sh: a merged pull request is refused" eval 'QU_STATE=MERGED qu_refused "gate pass $PR\n" -- 7'
check "queue.sh: a closed pull request is refused" eval 'QU_STATE=CLOSED qu_refused "gate pass $PR\n" -- 7'
qu_usage() { qu -- "$@"; [ $? = 2 ] && [ ! -f "$QU/calls" ]; }
check "queue.sh: no number is a usage error before any gh call" qu_usage
check "queue.sh: a branch name is a usage error before any gh call" qu_usage my-branch
