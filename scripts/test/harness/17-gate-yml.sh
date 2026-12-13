#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
# ---------------------------------------------------------------------------
# Harness tests, section 17: gate-yml.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 17. gate.yml: every pull_request event runs the whole gate
# An edit or a label once ran a short path whose verdict was named apart,
# and the newest run on the head then held no `gate`. Now no event
# has a path of its own: the guard fails on a job condition that is not the
# plan's, the event's action read anywhere, an `if:` on plan, a verdict
# under another name or skippable, a short exit in it, an event type
# dropped, or a concurrency group that is not one per pull request.
GY=.github/workflows/gate.yml
gate_yml_ok() {
  local y="$1" g
  grep -qx '    types: \[opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review\]' "$y" || return 1
  [ "$(grep -c '^    types:' "$y")" = 1 ] || return 1
  # One group per pull request; each queue run one of its own, so none
  # cancels another or a pull request's.
  grep -qxF "  group: \${{ github.event_name == 'merge_group' && format('gate-queue-{0}', github.run_id) || format('gate-{0}', github.event.pull_request.number || github.ref) }}" "$y" || return 1
  grep -qx '  merge_group:' "$y" || return 1
  [ "$(grep -c '^  group:' "$y")" = 1 ] && grep -qx '  cancel-in-progress: true' "$y" || return 1
  ! grep -qE 'github\.event\.(action|label|changes|sender)|event\.action' "$y" || return 1
  # Every job's condition: the plan's word, or the verdict's always().
  ! grep -E '^    if:' "$y" | grep -vxE "    if: needs\.plan\.outputs\.[a-z0-9_]+ == 'true'|    if: always\(\)" | grep -q . || return 1
  [ "$(grep -cx '    if: always()' "$y")" = 1 ] || return 1
  sed -n '/^  plan:$/,/^    steps:$/p' "$y" | grep -q '^    if:' && return 1
  g="$(sed -n '/^  gate:$/,$p' "$y")"
  [ "$(sed -n 2,3p <<<"$g")" = "$(printf '    name: gate\n    if: always()')" ] || return 1
  ! grep -qE '^ {6,}if:|exit 0' <<<"$g"
}
check "gate.yml: every event runs the whole gate, one verdict named gate, one group per pull request" gate_yml_ok "$GY"
GP=/tmp/gy
mkdir -p "$GP"
plant() { sed "$2" "$GY" >"$GP/$1.yml"; cmp -s "$GY" "$GP/$1.yml" && return 1; ! gate_yml_ok "$GP/$1.yml"; }
check "gate.yml guard: a label's short path on plan fails" plant plan_if "/^  plan:\$/a\\    if: github.event.action != 'labeled'"
check "gate.yml guard: a job condition read from the event fails" plant job_if "s/^    if: needs.plan.outputs.go == 'true'/    if: needs.plan.outputs.go == 'true' \&\& github.event_name != 'x'/"
check "gate.yml guard: the verdict named apart on an edit fails" plant name "s/^    name: gate\$/    name: \${{ github.event.action == 'edited' \&\& 'gate (edit)' || 'gate' }}/"
check "gate.yml guard: the verdict renamed fails" plant rename 's/^    name: gate$/    name: verdict/'
check "gate.yml guard: a skippable verdict (!cancelled(), a skipped check passes) fails" plant skip 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "gate.yml guard: a verdict step with a condition fails" plant step_if '/^      - name: Every job the plan asked for passed/a\        if: github.event_name == '"'"'push'"'"''
check "gate.yml guard: a short exit in the verdict fails" plant exit0 '/^          fail=0$/a\          [ -z "$SKIP" ] || exit 0'
check "gate.yml guard: an event type dropped fails" plant types 's/edited, labeled, unlabeled, /labeled, /'
check "gate.yml guard: a pull request's concurrency group per run fails" plant group "s/format('gate-{0}', github.event.pull_request.number || github.ref)/format('gate-{0}-{1}', github.event.pull_request.number || github.ref, github.run_id)/"
check "gate.yml guard: queue runs sharing one group (cancelling each other) fails" plant queue_group "s/format('gate-queue-{0}', github.run_id)/'gate-queue'/"
check "gate.yml guard: queue runs in a pull request's group fails" plant queue_pr_group "s/github.event_name == 'merge_group' \&\& format('gate-queue-{0}', github.run_id) || //"
check "gate.yml guard: the merge_group trigger dropped fails" plant no_queue '/^  merge_group:$/d'
check "gate.yml guard: runs that do not cancel each other fail" plant cancel 's/^  cancel-in-progress: true$/  cancel-in-progress: false/'


# ---- gate.yml's plan step, run as written: the tier for each event ----
# The step's script, taken from gate.yml, in a repository whose history is a
# queue group of two: the first pull request changes the engine, the last
# only a doc. The queue plans on the group's whole diff.
GQ=/tmp/gq-git
gq() { /usr/bin/git -C "$GQ" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$GQ/cmd/lem" "$GQ/docs" "$GQ/scripts"
gq init -q
echo base >"$GQ/docs/a.md"
gq add -A && gq commit -q -m base
GQ_BASE="$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
echo 'package main' >"$GQ/cmd/lem/x.go"
gq add -A && gq commit -q -m 'first pull request: the engine'
echo more >>"$GQ/docs/a.md"
gq add -A && gq commit -q -m 'last pull request: a doc'
GQ_HEAD="$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
# Not committed: the plan's own script, beside the history it reads.
cp scripts/ci-paths.sh "$GQ/scripts/ci-paths.sh"
awk '/^        id: paths$/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && /^$/ {exit} r {sub(/^          /, ""); print}' "$GY" >/tmp/gq-step.sh
plan_step() { # EVENT FULL_LABEL QUEUE_BASE QUEUE_HEAD: the true keys, sorted; fails as the step fails
  local o
  o="$(cd "$GQ" && : >/tmp/gq-out && EVENT="$1" FULL_LABEL="$2" QUEUE_BASE="$3" QUEUE_HEAD="$4" GITHUB_OUTPUT=/tmp/gq-out \
    PATH=/usr/bin:/bin bash /tmp/gq-step.sh >/dev/null 2>&1 && sed -n 's/=true$//p' /tmp/gq-out | sort | tr '\n' ' ')" || return 1
  printf '%s' "$o"
}
check "gate.yml plan step: taken from gate.yml" grep -q 'CI_TIER=queue scripts/ci-paths.sh "\$QUEUE_BASE" "\$QUEUE_HEAD"' /tmp/gq-step.sh
q_group() { local p; p="$(plan_step merge_group false "$GQ_BASE" "$GQ_HEAD")" && [[ " $p " == *" go_full "* && " $p " == *" installer "* && " $p " == *" plan_ok "* ]]; }
check "gate.yml plan step: the queue plans the group's whole diff (an earlier pull request's engine change: go_full)" q_group
pr_fast() { local p; p="$(plan_step pull_request false '' '')" && [ "$p" = "plan_ok " ]; }
check "gate.yml plan step: a pull request plans the fast tier on its last commit (a doc: nothing)" pr_fast
gq checkout -q HEAD^
pr_engine() { local p; p="$(plan_step pull_request false '' '')" && [[ " $p " == *" go "* && " $p " != *" go_full "* && " $p " != *" installer "* ]]; }
check "gate.yml plan step: a pull request's engine change: go, no full-tier suite" pr_engine
pr_label() { local p; p="$(plan_step pull_request true '' '')" && [[ " $p " == *" go_full "* && " $p " == *" macos_installer "* && " $p " == *" full "* ]]; }
check "gate.yml plan step: the full-ci label: the full tier, everything" pr_label
gq checkout -q "$GQ_HEAD"
check "gate.yml plan step: workflow_dispatch: everything" bash -c '[[ " $1 " == *" go_full "* && " $1 " == *" full "* ]]' _ "$(plan_step workflow_dispatch false '' '')"
check "gate.yml plan step: the queue's head not the commit checked out: fails, no plan" not plan_step merge_group false "$GQ_BASE" "$GQ_BASE"
check "gate.yml plan step: the queue's base not under its head: fails" not plan_step merge_group false 1111111111111111111111111111111111111111 "$GQ_HEAD"
check "gate.yml plan step: no queue base: fails" not plan_step merge_group false '' "$GQ_HEAD"
# The tested tree is recorded in the queue too.
tree_steps() { [ "$(grep -cxF "        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'" "$GY")" = 2 ]; }
check "gate.yml: the tested tree is recorded on a pull request and in the queue" tree_steps
