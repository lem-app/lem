#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 17-
# needs: 31-
# needs: 56-
# needs: 57-
# needs: 60-
# Sourced by scripts/test/harness-test.sh; not run alone.

# A pull request whose Gate left the browser shards to a batch goes into the
# queue as one: queue.sh refuses it alone, by what that very run says of
# itself. (60's made-up GitHub, whose run answers from $QG/plan.1.)
bo_plan() { # how the marker's step ended, or none: the run's jobs
  jq -nc --arg c "$1" --arg s "$(sed -nE 's/^      - name: (The browser shards are left to a batch)$/\1/p' "$GY")" \
    '{jobs: [{name: "license-headers", steps: [{name: $s, conclusion: "skipped"}]},
      {name: "plan", steps: ([{name: "Checkout", conclusion: "success"}] + (if $c == "none" then [] else [{name: $s, conclusion: $c}] end))}]}'
}
bo_world() { # the marker's step
  qg_world
  qg_set states.7 "MERGED none"
  bo_plan "$1" >"$QG/plan.1"
}
bo_refused() { # what it says
  ! qg && [ ! -f "$QG/log" ] && qg_says "$1"
}
bo_world success
check "batch only: one whose browser shards are to come is refused, with what lands it" bo_refused "scripts/rollup.sh 7@$QG_A"
bo_world skipped
check "batch only: one with none to come is queued" qg_ok "7 queued a"
bo_world none
check "batch only: a run that does not say is refused" bo_refused "does not say"
bo_world skipped; qg_set plan.1 "ERR HTTP 401: Bad credentials"
check "batch only: a run that cannot be read is refused" bo_refused "Bad credentials"
bo_world skipped; qg_set plan.1 '{"jobs": []}'
check "batch only: a run without its plan is refused" bo_refused "does not say"

# The run read is the one whose green is used: beside a newer one that was
# cancelled, which says the other thing.
bo_two() { # the green run's step, the cancelled one's
  bo_world none
  qg_set gates.7 '3 completed cancelled\n2 completed success'; qg_set checks.7 'cancel 3\npass 2'
  bo_plan "$1" >"$QG/plan.2"; bo_plan "$2" >"$QG/plan.3"
}
bo_two success skipped
check "batch only: the green run left them to a batch, a newer cancelled one did not: refused" bo_refused "scripts/rollup.sh 7@$QG_A"
bo_two skipped success
check "batch only: ... and the other way round: queued" qg_ok "7 queued a"
# Refused at once, not after the wait for the other kind to leave the queue.
bo_world success; qg_set queue.main 99
check "batch only: a refusal does not wait for the queue first" eval 'QG_MAX=3 bo_refused "this change needs the browser shards" && ! qg_says "the queue holds"'

# A batch of one is the way in, and its Gate runs the shards: the plan's own
# step on it, and the marker, which asks for nothing else.
ru_world
RU_RED=1 ru "$(ru_at 2)" || true
pt_merge refs/pull/90/head one
check "batch only: a batch of one runs the browser shards in its Gate" \
  eval 'pt_is fast one feat/x && grep -qx runtime=true "$PT/out" && grep -qx browsers_later=false "$PT/out"'
bo_marker() { # gate.yml: the marker's step stands in the plan job, on the plan's word alone
  awk '/^  plan:$/ {p = 1; next} p && /^  [^ ]/ {exit} p' "$1" |
    grep -xF -A1 '      - name: The browser shards are left to a batch' | grep -xF "        if: steps.paths.outputs.browsers_later == 'true'" >/dev/null
}
check "batch only: the plan job tells it by its own step" bo_marker "$GY"
sed "s/^        if: steps.paths.outputs.browsers_later == 'true'\$/        if: false/" "$GY" >/tmp/bo-gate.yml
check "batch only guard: a marker that never runs is caught" not bo_marker /tmp/bo-gate.yml
