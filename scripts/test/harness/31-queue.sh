#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 31: scripts/queue.sh.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# A fake gh: the pull request's state from QU_STATE, the gate check's buckets
# from the files $QU/checks.1, .2, ... (one per call, the last one repeating),
# and every enqueue recorded in $QU/enqueued.
QU=/tmp/qu
mkdir -p "$QU/bin"
cat >"$QU/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >>"$QU/calls"
case "$1 $2" in
  "pr view") case "$*" in *"--json state"*) echo "${QU_STATE:-OPEN}" ;; *) echo PR_node ;; esac ;;
  "pr checks")
    i=$(($(cat "$QU/n" 2>/dev/null || echo 0) + 1))
    echo "$i" >"$QU/n"
    while [ "$i" -gt 1 ] && [ ! -f "$QU/checks.$i" ]; do i=$((i - 1)); done
    cat "$QU/checks.$i" 2>/dev/null
    [ "${QU_CHECKS_RC:-0}" = 0 ] || exit "$QU_CHECKS_RC"
    ;;
  "api graphql") case "$*" in *enqueuePullRequest*"id=PR_node"* | *"id=PR_node"*enqueuePullRequest*) echo 3 >"$QU/enqueued"; echo 3 ;; *) exit 1 ;; esac ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$QU/bin/gh"
export QU
qu() { # the buckets of each successive checks call, then queue.sh's arguments after --
  rm -f "$QU"/checks.* "$QU/n" "$QU/enqueued" "$QU/calls"
  local i=0
  while [ "$1" != -- ]; do i=$((i + 1)); printf '%b' "$1" >"$QU/checks.$i"; shift; done
  shift
  PATH="$QU/bin:$PATH" LEM_QUEUE_POLL=0 scripts/queue.sh "$@" >"$QU/out" 2>&1
}
queued() { [ -f "$QU/enqueued" ]; }
qu_refused() { ! qu "$@" && ! queued; }
check "queue.sh: a green gate is queued" eval 'qu "pass\n" -- 7 && queued && grep -qx "queue: #7 queued at position 3" "$QU/out"'
check "queue.sh: a cancelled gate run beside a green one is queued" eval 'qu "cancel\npass\n" -- 7 && queued'
check "queue.sh: a failed gate is refused" qu_refused 'fail\n' -- 7
check "queue.sh: a cancelled gate alone is refused" qu_refused 'cancel\n' -- 7
check "queue.sh: a skipped gate is refused" qu_refused 'skipping\n' -- 7
check "queue.sh: a running gate is refused without --wait" qu_refused 'pending\n' -- 7
check "queue.sh: no gate check yet is refused without --wait" qu_refused '' -- 7
check "queue.sh: a failed run beside a running one is not queued" qu_refused 'fail\npending\n' -- 7
check "queue.sh --wait: queued once the gate turns green" eval 'qu "" "pending\n" "cancel\npending\n" "cancel\npass\n" -- --wait 7 && queued && [ "$(cat "$QU/n")" = 4 ]'
check "queue.sh --wait: a gate that fails is refused" qu_refused 'pending\n' 'fail\n' -- --wait 7
check "queue.sh: gh's pending exit status with a green gate is queued" eval 'QU_CHECKS_RC=8 qu "pass\n" -- 7 && queued'
check "queue.sh: a merged pull request is refused" eval 'QU_STATE=MERGED qu_refused "pass\n" -- 7'
check "queue.sh: a closed pull request is refused" eval 'QU_STATE=CLOSED qu_refused "pass\n" -- 7'
qu_usage() { qu -- "$@"; [ $? = 2 ] && [ ! -f "$QU/calls" ]; }
check "queue.sh: no number is a usage error before any gh call" qu_usage
check "queue.sh: a branch name is a usage error before any gh call" qu_usage my-branch
