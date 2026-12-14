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

# ---- gate.yml: a rebuilt queue group's run cancels the one it replaces ----
# GitHub rebuilds a later entry's group on a new ref when an entry ahead
# leaves; the old run's jobs once kept most runners busy for nothing. Each
# job but plan and gate is in a group keyed by the plan's `supersede` (the
# pull request and base branch, from the ref), a group per run without one.
# The step is run as written: one key per pull request and base branch,
# none for another ref, and a ref the queue deleted stops the run.
GS=/tmp/gs
gs() { /usr/bin/git -C "$GS" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
rm -rf "$GS" /tmp/gs-origin.git && mkdir -p "$GS"
/usr/bin/git init -q --bare /tmp/gs-origin.git
gs init -q && gs commit -q --allow-empty -m x && gs remote add origin /tmp/gs-origin.git
GS_A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GS_B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
for r in main/pr-12-$GS_A main/pr-12-$GS_B main/pr-13-$GS_A main/pr-x-$GS_A release/1/pr-12-$GS_A; do
  gs push -q origin "HEAD:refs/heads/gh-readonly-queue/$r"
done
supersede_key() { # STEP-SCRIPT BASE REF: the key, empty for none; fails as the step fails
  (cd "$GS" && : >/tmp/gs-out && GITHUB_REF="refs/heads/gh-readonly-queue/$3" QUEUE_BASE_REF="refs/heads/$2" \
    GITHUB_OUTPUT=/tmp/gs-out PATH=/usr/bin:/bin bash "$1" >/dev/null 2>&1) || return 1
  sed -n 's/^key=//p' /tmp/gs-out
}
queue_groups_ok() {
  local y="$1" s=/tmp/gs-step.sh j jobs a b c d n=0
  awk '/^        id: supersede$/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && /^$/ {exit} r {sub(/^          /, ""); print}' "$y" >"$s"
  grep -qxF '      supersede: ${{ steps.supersede.outputs.key }}' "$y" || return 1
  grep -qxF "        if: github.event_name == 'merge_group'" <<<"$(sed -n '/^        id: supersede$/,/^        run:/p' "$y")" || return 1
  # Every job but plan and gate: its own group, the key or the run id.
  jobs="$(sed -n '/^jobs:$/,$p' "$y" | sed -n 's/^  \([a-z0-9-]*\):$/\1/p' | grep -vxE 'plan|gate')"
  for j in $jobs; do
    n=$((n + 1))
    if [ "$j" = runtime ]; then
      a="      group: \${{ format('gate-job:runtime-{1}:{0}', needs.plan.outputs.supersede || github.run_id, matrix.shard) }}"
    else
      a="      group: \${{ format('gate-job:$j:{0}', needs.plan.outputs.supersede || github.run_id) }}"
    fi
    [ "$(sed -n "/^  $j:\$/,/^  [a-z0-9-]*:\$/p" "$y" | grep -A2 -x '    concurrency:')" = "$(printf '    concurrency:\n%s\n      cancel-in-progress: true' "$a")" ] || return 1
  done
  [ "$n" -ge 14 ] && [ "$(grep -c "^      group: \${{ format('gate-job:" "$y")" = "$n" ] || return 1
  a="$(supersede_key "$s" main "main/pr-12-$GS_A")" && b="$(supersede_key "$s" main "main/pr-12-$GS_B")" || return 1
  c="$(supersede_key "$s" main "main/pr-13-$GS_A")" && d="$(supersede_key "$s" release/1 "release/1/pr-12-$GS_A")" || return 1
  # Rebuilt for the same pull request: the same key; another pull request
  # or another base branch: another.
  [ -n "$a" ] && [ "$a" = "$b" ] && [ "$a" != "$c" ] && [ -n "$c" ] && [ "$a" != "$d" ] && [ -n "$d" ] || return 1
  # Not a queue ref for this base: no key, a group per run.
  [ -z "$(supersede_key "$s" main "release/1/pr-12-$GS_A")" ] && [ -z "$(supersede_key "$s" main "main/pr-x-$GS_A")" ] || return 1
  # The queue deleted the ref: the run stops.
  ! supersede_key "$s" main "main/pr-14-$GS_A" >/dev/null
}
check "gate.yml: in the queue, a rebuilt group's run cancels the jobs of the run it replaces" queue_groups_ok "$GY"
plantq() { sed "$2" "$GY" >"$GP/$1.yml"; cmp -s "$GY" "$GP/$1.yml" && return 1; ! queue_groups_ok "$GP/$1.yml"; }
check "gate.yml queue guard: a job without the group fails" plantq no_group "/^      group: \${{ format('gate-job:bundle:/,+1d;/^  bundle:\$/,/^    if:/{/^    concurrency:\$/d}"
check "gate.yml queue guard: a group shared across pull requests fails" plantq shared "s/needs.plan.outputs.supersede || github.run_id) }}/'queue') }}/"
check "gate.yml queue guard: a key without the pull request fails" plantq no_pr 's/^            echo "key=pr-\${BASH_REMATCH\[2\]}:\$b"/            echo "key=$b"/'
check "gate.yml queue guard: a key without the base branch fails" plantq no_base 's/^            echo "key=pr-\${BASH_REMATCH\[2\]}:\$b"/            echo "key=pr-${BASH_REMATCH[2]}"/'
check "gate.yml queue guard: a deleted ref that does not stop the run fails" plantq gone 's/^            exit 1$/            true/'
check "gate.yml queue guard: the shards sharing one group fails" plantq shards "s/'gate-job:runtime-{1}:{0}', needs.plan.outputs.supersede || github.run_id, matrix.shard/'gate-job:runtime:{0}', needs.plan.outputs.supersede || github.run_id/"
check "gate.yml queue guard: jobs that do not cancel the old run's fail" plantq nocancel "0,/^      cancel-in-progress: true\$/s//      cancel-in-progress: false/"


# ---- gate.yml's plan step, run as written: the tier for each event ----
# The step's script, taken from gate.yml, in a repository whose history is a
# queue group of two entries on main: the first pull request changes the
# engine, the second only a doc. The second entry's run (its event's
# base_sha would be the first entry's head) must still plan the engine's
# suites: it is the commit main is moved to.
GQ=/tmp/gq-git
gq() { /usr/bin/git -C "$GQ" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$GQ/cmd/lem" "$GQ/docs" "$GQ/scripts"
gq init -q
echo base >"$GQ/docs/a.md"
gq add -A && gq commit -q -m base
GQ_MAIN="$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
# As on a runner: an origin holding main, and no refs/remotes/origin/main
# in the checkout (actions/checkout fetches the queue's ref alone) until
# the step fetches it.
/usr/bin/git init -q --bare /tmp/gq-origin.git
gq push -q /tmp/gq-origin.git "$GQ_MAIN:refs/heads/main"
gq remote add origin /tmp/gq-origin.git
echo 'package main' >"$GQ/cmd/lem/x.go"
gq add -A && gq commit -q -m 'first entry: the engine'
GQ_FIRST="$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
echo more >>"$GQ/docs/a.md"
gq add -A && gq commit -q -m 'second entry: a doc'
GQ_HEAD="$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
# Not committed: the plan's own script, beside the history it reads.
cp scripts/ci-paths.sh "$GQ/scripts/ci-paths.sh"
awk '/^        id: paths$/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && /^$/ {exit} r {sub(/^          /, ""); print}' "$GY" >/tmp/gq-step.sh
plan_step() { # EVENT FULL_LABEL QUEUE_BASE_REF QUEUE_HEAD: the true keys, sorted; fails as the step fails
  local o
  o="$(cd "$GQ" && : >/tmp/gq-out && EVENT="$1" FULL_LABEL="$2" QUEUE_BASE_REF="$3" QUEUE_HEAD="$4" GITHUB_OUTPUT=/tmp/gq-out \
    PATH=/usr/bin:/bin bash /tmp/gq-step.sh >/dev/null 2>&1 && sed -n 's/=true$//p' /tmp/gq-out | sort | tr '\n' ' ')" || return 1
  printf '%s' "$o"
}
check "gate.yml plan step: taken from gate.yml" grep -q 'CI_TIER=queue scripts/ci-paths.sh "\$base" "\$QUEUE_HEAD"' /tmp/gq-step.sh
q_second() { local p; p="$(plan_step merge_group false refs/heads/main "$GQ_HEAD")" && [[ " $p " == *" go_full "* && " $p " == *" installer "* && " $p " == *" plan_ok "* ]]; }
check "gate.yml plan step: the queue's second entry (a doc) plans the first entry's engine suites" q_second
# The event's base_sha alone (the first entry's head) would have planned nothing.
check "gate.yml plan step: ... which the previous entry's head alone would not" bash -c '[ "$(cd "$1" && PATH=/usr/bin:/bin CI_TIER=queue bash scripts/ci-paths.sh "$2" "$3" | sed -n "s/=true\$//p" | tr "\n" " ")" = "plan_ok " ]' _ "$GQ" "$GQ_FIRST" "$GQ_HEAD"
check "gate.yml plan step: pull request: the fast tier on its last commit (a doc: nothing)" bash -c '[ "$1" = "plan_ok " ]' _ "$(plan_step pull_request false '' '')"
gq checkout -q "$GQ_FIRST"
q_first() { local p; p="$(plan_step merge_group false refs/heads/main "$GQ_FIRST")" && [[ " $p " == *" go_full "* ]]; }
check "gate.yml plan step: the queue's first entry plans its engine suites" q_first
pr_engine() { local p; p="$(plan_step pull_request false '' '')" && [[ " $p " == *" go "* && " $p " != *" go_full "* && " $p " != *" installer "* ]]; }
check "gate.yml plan step: a pull request's engine change: go, no full-tier suite" pr_engine
pr_label() { local p; p="$(plan_step pull_request true '' '')" && [[ " $p " == *" go_full "* && " $p " == *" macos_installer "* && " $p " == *" full "* ]]; }
check "gate.yml plan step: the full-ci label: the full tier, everything" pr_label
gq checkout -q "$GQ_HEAD"
check "gate.yml plan step: workflow_dispatch: everything" bash -c '[[ " $1 " == *" go_full "* && " $1 " == *" full "* ]]' _ "$(plan_step workflow_dispatch false '' '')"
check "gate.yml plan step: the queue's head not the commit checked out: fails, no plan" not plan_step merge_group false refs/heads/main "$GQ_FIRST"
check "gate.yml plan step: no base branch named: fails" not plan_step merge_group false '' "$GQ_HEAD"
check "gate.yml plan step: a base branch origin does not have: fails" not plan_step merge_group false refs/heads/release "$GQ_HEAD"
check "gate.yml plan step: a base ref that is not a branch: fails" not plan_step merge_group false 'main;x' "$GQ_HEAD"
gq checkout -q --orphan unrelated
gq rm -rq --cached .
echo x >"$GQ/u.txt"
gq add u.txt && gq commit -q -m unrelated
check "gate.yml plan step: a head sharing no history with main: fails" not plan_step merge_group false refs/heads/main "$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
# The tested tree is recorded in the queue too.
tree_steps() { [ "$(grep -cxF "        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'" "$GY")" = 2 ]; }
check "gate.yml: the tested tree is recorded on a pull request and in the queue" tree_steps

# ---- no checkout of the gate's or the full tier's keeps the token ----
# Their jobs run the repository's own scripts, which need no credentials:
# a token left in .git/config would be theirs to read.
no_token() { # the workflows directory
  local f
  for f in gate.yml reuse.yml release-check.yml runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml; do
    [ -f "$1/$f" ] || return 1
    awk '/uses: actions\/checkout@/ {n++; w = 1; next}
      w && /^ +persist-credentials: false$/ {ok++; w = 0; next}
      w && !/^ +(#.*|with:|[a-z-]+:.*)$/ {w = 0}
      END {exit !(n > 0 && n == ok)}' "$1/$f" || { echo "a checkout in $f keeps its token" >&2; return 1; }
  done
}
check "workflows: every checkout of the gate and the full tier drops its token" no_token .github/workflows
NT=/tmp/nt
rm -rf /tmp/nt && cp -r .github/workflows "$NT"
awk '/^ +persist-credentials: false$/ && !d {d = 1; next} {print}' .github/workflows/go.yml >"$NT/go.yml"
check "workflows: a go.yml checkout keeping its token fails the check" not no_token "$NT"
# A number in an `a && 0 || b` expression is false: the queue's checkout
# so the other branch wins: the queue would fetch 2 commits, not the history.
no_falsy_and() { ! grep -v '^[[:space:]]*#' "$1" | grep -E "&& *(0|false|''|\"\")[[:space:]]*\|\|" >/dev/null; }
check "gate.yml: no \`&& 0 ||\` (a false value that falls through)" no_falsy_and "$GY"
sed "s/&& '0' || '2'/\&\& 0 || 2/" "$GY" >/tmp/gy-falsy.yml
falsy_caught() { ! cmp -s "$GY" /tmp/gy-falsy.yml && ! no_falsy_and /tmp/gy-falsy.yml; }
check "gate.yml: ... and the guard catches it" falsy_caught
