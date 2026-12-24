#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 60-
# Sourced by scripts/test/harness-test.sh; not run alone.

# queue.sh takes a pull request at the commit its review read, and no other. Each
# refusal is planted, and seen let in by a queue.sh without the rule (60's
# made-up GitHub).
qv() { qg_world; qg_set states.7 "MERGED none"; [ $# = 0 ] || qg_set "$@"; } # one that would merge, but for this file's lines
qv_no() { ! qg && ! grep -q queued "$QG/log" && qg_says "$1"; } # what it says
QV_WITHOUT=/tmp/qv-without.sh
qv_without() { # a sed expression that takes the rule out: then it goes in
  sed "$1" scripts/queue.sh >"$QV_WITHOUT"
  ! cmp -s scripts/queue.sh "$QV_WITHOUT" && find "$QG" -name '*.n' -delete && rm -f "$QG/log" &&
    QG_SH="$QV_WITHOUT" qg && grep -q queued "$QG/log"
}

qv head.7 "OPEN $QG_B"
check "reviewed: a head that moved is refused, with what to do" qv_no "#7's head is $QG_B, not the $QG_A its review read: have what was pushed since reviewed, and name that commit"
check "reviewed plant: ... not without the rule" qv_without 's/\[ "\$head" = "\$commit" \] || .*/commit="$head"/'
qv gate.7 fail
check "reviewed: a gate that is not green is refused" qv_no "#7: gate failed"
check "reviewed plant: ... not without the rule" qv_without 's/^    verdict=fail$/    verdict=pass/'
qv draft.7 true
check "reviewed: a draft is refused" qv_no "#7 is a draft"
check "reviewed plant: ... not without the rule" qv_without '/^  \[ "\$draft" = false \]/d'
qv mergeable.7 CONFLICTING
check "reviewed: one that conflicts with main is refused" qv_no "#7 conflicts with main"

qv base.7 feat/below; qg_set list.below '[{"number": 6}]'
check "reviewed: one of a stack is refused, with the one to land first and the command after it" eval '
  qv_no "#7 stands on feat/below (#6), not on main. Land that one first" && qg_says "gh pr close 7 && gh pr reopen 7" && qg_says "scripts/queue.sh 7@$QG_A"'
check "reviewed plant: ... not without the rule" qv_without 's/if \[ "\$base" != main \]/if false/'
qv moved.7 "$(qg_moved 2026-01-01T01:30:00Z)"
check "reviewed: one moved onto main after its Gate began is refused, with how to start another" eval '
  qv_no "#7 was moved onto main after its Gate began" && qg_says "gh pr close 7 && gh pr reopen 7"'
check "reviewed plant: ... not without the rule" qv_without 's/^    verdict=stale$/    verdict=pass/'
qv moved.7 "$(qg_moved 2026-01-01T00:30:00Z)"
check "reviewed: one moved before its Gate began is queued" qg_ok "7 MERGEABLE|7 queued a"

qg_world; qg_set states.7 "OPEN QUEUED" "OPEN none"; qg_left failed_checks >"$QG/timeline.7"
check "reviewed: one the queue found red is not queued again" qg_once "GitHub's reason: failed_checks"

# A green Gate that left out browser shards the change needs, as one of before
# the pull request's own Gate ran them did.
qv_ran() { # each job of the green run, as "conclusion name"
  printf '%s\n' "$@" | jq -Rn '{jobs: [inputs | capture("^(?<conclusion>[a-z]+) (?<name>.*)$")]}' >"$QG/ran"
}
QV_DASH=web/dashboard/src/components/MachineView.tsx QV_CP=internal/cp/auth/oidc.go
QV_PARTIAL="#7's green Gate left out browser shards its change needs"
qv files.7 "$QV_DASH"; qv_ran "success dashboard" "skipped runtime (chromium 1/8)" "skipped e2e (smoke)"
check "reviewed: a dashboard change whose green Gate ran no Chromium job is refused, with how to start another" eval '
  qv_no "$QV_PARTIAL" && qg_says "gh pr close 7 && gh pr reopen 7, and once its new Gate has started: scripts/queue.sh 7@$QG_A"'
check "reviewed plant: ... not without the rule" qv_without '/|| verdict=partial$/d'
qv files.7 "$QV_DASH"; qv_ran "success runtime (chromium 1/8)" "skipped e2e (smoke)"
check "reviewed: ... nor one without the smoke lane" qv_no "$QV_PARTIAL"
qv files.7 "$QV_DASH"; qv_ran "success runtime (chromium 1/8)" "success e2e (smoke)"
check "reviewed: ... one with both is queued" qg_ok "7 MERGEABLE|7 queued a"
qv files.7 "$QV_CP"; qv_ran "success runtime (chromium 1/8)" "success e2e (smoke)"
check "reviewed: a control plane change without its Chromium lanes is refused" qv_no "$QV_PARTIAL"
qv files.7 "$QV_CP"; qv_ran "success runtime (chromium 1/8)" "success e2e / e2e (chromium:1/6)"
check "reviewed: ... with them, as the full-ci label runs them, it is queued" qg_ok "7 MERGEABLE|7 queued a"
qv files.7 "$QV_DASH"
check "reviewed: a run whose jobs cannot be read is not queued" eval '! qg && ! grep -q queued "$QG/log"'
qv
check "reviewed: a change to documents alone needs no browser shard" qg_ok "7 MERGEABLE|7 queued a"

qv moved.7 ""
check "reviewed: an empty answer about its base is no word on it" qv_no "GitHub did not say when its base last changed"
check "reviewed plant: ... and would be taken for never moved" qv_without '/^  \[ "\$changed" = never \] ||/,+1d'
