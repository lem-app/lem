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
# The plan's tier, which the e2e call and the Go job read: fast only for a
# pull request without the full-ci label.
step_tier() { plan_step "$@" >/dev/null && sed -n 's/^tier=//p' /tmp/gq-out; }
check "gate.yml plan step: a pull request's tier is fast" test "$(step_tier pull_request false '' '')" = fast
check "gate.yml plan step: the queue's tier is queue" test "$(step_tier merge_group false refs/heads/main "$GQ_HEAD")" = queue
check "gate.yml plan step: the full-ci label's tier is queue" test "$(step_tier pull_request true '' '')" = queue
check "gate.yml plan step: workflow_dispatch's tier is queue" test "$(step_tier workflow_dispatch false '' '')" = queue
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
  for f in gate.yml reuse.yml release-check.yml runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml burn-in.yml flake-watch.yml; do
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


# ---- the pull-request tier is the quick signal; the queue keeps the rest ----
# e2e.yml's matrix, its exclude evaluated for each caller: a pull request's
# call (tier fast) runs the Chromium shards alone; the queue's, main's push
# and the full-ci label's run exactly the lanes they ran before, under the
# same job names (scripts/ci-full-green.sh lists main's).
E2Y=.github/workflows/e2e.yml
e2e_matrix() { # file: the lanes its matrix lists, one a line
  awk '/^        lanes:$/ {l = 1; next}
    l && /^          - "/ {sub(/^          - "/, ""); sub(/"$/, ""); print; next}
    l && !/^ *#/ {l = 0}' "$1"
}
e2e_lanes() { # file tier event all_engines: the lanes that run, one a line; fails on an exclude of another shape
  local y="$1" expr a b want ex
  expr="$(sed -n 's/^        exclude: \${{ \(.*\) }}$/\1/p' "$y")"
  a="${expr#"fromJSON(inputs.tier == 'fast' && '"}"
  a="${a%%"'"*}"
  b="${expr#*"!inputs.all_engines && '"}"
  b="${b%%"'"*}"
  want="fromJSON(inputs.tier == 'fast' && '$a' || (github.event_name == 'pull_request' || github.event_name == 'merge_group') && !inputs.all_engines && '$b' || '[]')"
  [ -n "$expr" ] && [ "$expr" = "$want" ] || return 1
  # A matrix include is applied after the exclude and would add a lane back.
  ! grep -q '^        include:' "$y" || return 1
  if [ "$2" = fast ]; then
    ex="$a"
  elif { [ "$3" = pull_request ] || [ "$3" = merge_group ]; } && [ "$4" != true ]; then
    ex="$b"
  else
    ex='[]'
  fi
  jq -r '.[].lanes' <<<"$ex" >/tmp/e2e-ex || return 1
  e2e_matrix "$y" | grep -vxF -f /tmp/e2e-ex
}
E2E_EVERY="$(sed -n 's/^e2e\.yml|-|//p' scripts/ci-full-green.sh | tr ';' '\n' | sed 's/^e2e (//; s/)$//')"
E2E_QUEUE_CP="$(grep -v '^firefox' <<<"$E2E_EVERY")"
E2E_FAST="$(printf 'chromium:%s/4\n' 1 2 3 4)"
check "e2e.yml: the matrix is main's lanes, as scripts/ci-full-green.sh names them" test "$(e2e_matrix "$E2Y")" = "$E2E_EVERY"
check "e2e.yml: the queue's control-plane set has 11 lanes, the probe, samesite, allowance and cut lanes in it" \
  bash -c '[ "$(wc -l <<<"$1")" = 11 ] && grep -q "^probe:1/4$" <<<"$1" && grep -q "^samesite:2/3 allowance$" <<<"$1" && grep -qx cut <<<"$1"' _ "$E2E_QUEUE_CP"
check "e2e.yml: the queue's control-plane call: every lane but Firefox and WebKit" test "$(e2e_lanes "$E2Y" queue merge_group false)" = "$E2E_QUEUE_CP"
check "e2e.yml: the queue's call with all engines: every lane" test "$(e2e_lanes "$E2Y" queue merge_group true)" = "$E2E_EVERY"
check "e2e.yml: the full-ci label's call: every lane" test "$(e2e_lanes "$E2Y" queue pull_request true)" = "$E2E_EVERY"
check "e2e.yml: a push to main (no tier): every lane" test "$(e2e_lanes "$E2Y" "" push "")" = "$E2E_EVERY"
check "e2e.yml: the schedule (no tier): every lane" test "$(e2e_lanes "$E2Y" "" schedule "")" = "$E2E_EVERY"
check "e2e.yml: a call naming no tier is the queue's" test "$(e2e_lanes "$E2Y" "" merge_group false)" = "$E2E_QUEUE_CP"
check "e2e.yml: a pull request's call (tier fast): the Chromium shards alone" test "$(e2e_lanes "$E2Y" fast pull_request false)" = "$E2E_FAST"
check "e2e.yml: the tier input defaults to the queue's" bash -c 'grep -A3 "^      tier:$" "$1" | grep -qx "        default: queue"' _ "$E2Y"
check "e2e.yml: the harness guards run on a lane the queue runs" bash -c '[ "$(grep -c "^        if: matrix.lanes == '"'"'samesite:2/3 allowance'"'"'$" "$1")" = 2 ]' _ "$E2Y"
EP=/tmp/e2y
mkdir -p "$EP"
eplant() { sed "$2" "$E2Y" >"$EP/$1.yml"; ! cmp -s "$E2Y" "$EP/$1.yml"; }
q_cp_ok() { [ "$(e2e_lanes "$1" queue merge_group false)" = "$E2E_QUEUE_CP" ] && [ "$(e2e_lanes "$1" "" push "")" = "$E2E_EVERY" ]; }
eplant cut_queue 's/!inputs.all_engines \&\& '"'"'\[/!inputs.all_engines \&\& '"'"'[{"lanes":"cut"},/'
check "e2e.yml guard: the queue dropping the cut lane fails" not q_cp_ok "$EP/cut_queue.yml"
eplant fast_queue "s/inputs.tier == 'fast'/inputs.tier != 'fast'/"
check "e2e.yml guard: the fast list applied to the queue fails" not q_cp_ok "$EP/fast_queue.yml"
awk '/^        exclude:/ {print "        include:"; print "          - lanes: \"samesite:2/3 allowance\""; print "            guards: true"} {print}' "$E2Y" >"$EP/include.yml"
check "e2e.yml guard: a matrix include (it adds an excluded lane back) fails" not e2e_lanes "$EP/include.yml" fast pull_request false
eplant lane_gone '/^          - "samesite:3\/3"$/d'
check "e2e.yml guard: a lane gone from the matrix fails" not test "$(e2e_matrix "$EP/lane_gone.yml")" = "$E2E_EVERY"
gate_e2e_tier() { sed -n '/^  e2e:$/,/^  [^ ]/p' "$1" | grep -qxF '      tier: ${{ needs.plan.outputs.tier }}' && grep -qxF '      tier: ${{ steps.paths.outputs.tier }}' "$1"; }
check "gate.yml: the e2e call passes the plan's tier" gate_e2e_tier "$GY"

# gate.yml's Go job: no harness step (the harness job runs beside it), the
# darwin cross-build skipped in the fast tier only; go.yml's job, the
# queue's for the engine, keeps both.
gate_go_job() { awk '/^  go:$/ {p = 1; print; next} p && /^  [^ ]/ {exit} p' "$1"; }
go_job_ok() {
  local j
  j="$(gate_go_job "$1")"
  [ -n "$j" ] && ! grep -q 'harness-test.sh' <<<"$j" &&
    grep -qxF "          LEM_GO_TEST_DARWIN: \${{ needs.plan.outputs.tier == 'fast' && '0' || '1' }}" <<<"$j" &&
    grep -qxF "    if: needs.plan.outputs.harness == 'true'" "$1"
}
check "gate.yml: the go job has no harness step, and skips darwin in the fast tier only" go_job_ok "$GY"
sed "s/needs.plan.outputs.tier == 'fast' \&\& '0' || '1'/'0'/" "$GY" >"$GP/darwin.yml"
check "gate.yml guard: darwin skipped in the queue too fails" not go_job_ok "$GP/darwin.yml"
sed '/^          LEM_GO_TEST_DARWIN:/a\      - run: ./scripts/harness-test.sh' "$GY" >"$GP/go_harness.yml"
check "gate.yml guard: the harness step back in the go job fails" not go_job_ok "$GP/go_harness.yml"
check "go.yml: its go job keeps the harness tests" grep -qxF '        run: ./scripts/harness-test.sh' .github/workflows/go.yml
check "go.yml: its go job sets no darwin skip" not grep -q LEM_GO_TEST_DARWIN .github/workflows/go.yml
check "go-test.sh: the darwin cross-build runs unless LEM_GO_TEST_DARWIN=0" grep -qxF 'DARWIN="${LEM_GO_TEST_DARWIN:-1}"' scripts/go-test.sh
check "gate.sh: the local gate keeps the darwin cross-build" not grep -q LEM_GO_TEST_DARWIN scripts/gate.sh

# The runtime's Chromium shards and the full tier's engines split by test.
check "gate.yml: the runtime job splits by test" bash -c '[ "$(sed -n "/^  runtime:$/,/^  [^ ]/p" "$1" | grep -c "run: ./scripts/runtime-e2e.sh --fully-parallel$")" = 1 ]' _ "$GY"
check "runtime-e2e.yml: its shards split by test" grep -qx '        run: ./scripts/runtime-e2e.sh --fully-parallel' .github/workflows/runtime-e2e.yml
