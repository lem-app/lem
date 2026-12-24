#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 31-
# Sourced by scripts/test/harness-test.sh; not run alone.

# The verdict is the gate's of the newest run of the head that was not
# cancelled. A run cancelled for a newer one still ends its `gate` job as
# failed, and that row is all the checks show until the newer run reaches its
# own. Uses 31-queue.sh's fake gh: QU_RUNS lines are "id status conclusion head".
check "queue.sh: a cancelled run's failed gate beside a run still going is not a failure" \
  eval 'QU_RUNS="5 completed cancelled aaa\n6 in_progress - aaa\n" qu_unfinished "gate fail $PR 5\n" -- $S7'
check "queue.sh: a cancelled run's failed gate beside a run still queued is not a failure" \
  eval 'QU_RUNS="5 completed cancelled aaa\n6 queued - aaa\n" qu_unfinished "gate fail $PR 5\n" -- $S7'
check "queue.sh: a cancelled run's failed gate is waited through, and the live run's green one queues" \
  eval 'QU_RUNS="5 completed cancelled aaa\n6 completed success aaa\n" qu "gate fail $PR 5\n" "gate fail $PR 5\ngate pass $PR 6\n" -- $S7 && queued'
check "queue.sh: a cancelled run's failed gate beside the live run's green one is queued" \
  eval 'QU_RUNS="5 completed cancelled aaa\n6 completed success aaa\n" qu "gate fail $PR 5\ngate pass $PR 6\n" -- $S7 && queued'
check "queue.sh: the newest run's failed gate is a failure" \
  eval 'QU_RUNS="5 completed cancelled aaa\n6 completed failure aaa\n" qu_refused "gate fail $PR 6\n" -- $S7 && grep -q "gate failed" "$QU/out"'
check "queue.sh: the newest run's failed gate ends its wait at once" \
  eval 'QU_RUNS="6 completed failure aaa\n" qu_refused "gate fail $PR 6\n" -- $S7 && grep -q "gate failed" "$QU/out" && [ "$(cat "$QU/n")" = 1 ]'
check "queue.sh: a failed gate of an older head is not a failure of this one" \
  eval 'QU_RUNS="4 completed failure old\n" qu_unfinished "gate fail $PR 4\n" -- $S7'
check "queue.sh: a green gate of an older head does not queue this one" \
  eval 'QU_RUNS="4 completed success old\n" qu_unfinished "gate pass $PR 4\n" -- $S7'
check "queue.sh: no row and no run yet is unfinished" eval 'QU_RUNS="" qu_unfinished "ERR no checks reported on the x branch" -- $S7'
check "queue.sh: only a cancelled run is unfinished" eval 'QU_RUNS="5 completed cancelled aaa\n" qu_unfinished "gate fail $PR 5\n" -- $S7'
check "queue.sh: a green gate is not queued while a run of the head is going" \
  eval 'QU_RUNS="5 completed success aaa\n6 in_progress - aaa\n" qu_unfinished "gate pass $PR 5\n" -- $S7'
check "queue.sh: an older finished run's gate does not stand for the newest run's" \
  eval 'QU_RUNS="5 completed success aaa\n6 completed failure aaa\n" qu_unfinished "gate pass $PR 5\n" -- $S7'
check "queue.sh: gives up when no run of the head ever comes" \
  eval 'QU_RUNS="" qu_unfinished "gate fail $PR 4\n" -- $S7'
check "queue.sh: a failing run listing stops it" \
  eval 'QU_RUNS_FAIL=1 qu_refused "gate pass $PR\n" -- $S7 && [ "$(cat "$QU/n")" = 1 ]'
