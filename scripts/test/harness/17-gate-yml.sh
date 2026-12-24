#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# No pull_request event may have a path of its own, or the newest run on a
# head can hold no `gate`: the guard fails on a job condition that is not the
# plan's, the event's action read anywhere, an `if:` on plan, a verdict
# under another name or skippable, a short exit in it, an event type
# dropped or added (a label or an edit starts no Gate run, so none opens
# twice), the labels read from the event, or a concurrency group that is not
# one per pull request.
GY=.github/workflows/gate.yml
gate_yml_ok() {
  local y="$1" g
  grep -qx '    types: \[opened, synchronize, reopened, ready_for_review\]' "$y" || return 1
  ! grep -q 'event\.pull_request\.labels' "$y" || return 1
  [ "$(grep -c '^    types:' "$y")" = 1 ] || return 1
  # One group per pull request; each queue run one of its own, so none
  # cancels another or a pull request's.
  grep -qxF "  group: \${{ github.event_name == 'merge_group' && format('gate-queue-{0}', github.run_id) || format('gate-{0}', github.event.pull_request.number || github.ref) }}" "$y" || return 1
  grep -qx '  merge_group:' "$y" || return 1
  [ "$(grep -c '^  group:' "$y")" = 1 ] && grep -qx '  cancel-in-progress: true' "$y" || return 1
  ! grep -qE 'github\.event\.(action|label|changes|sender)|event\.action' "$y" || return 1
  # Every job's condition: the plan's word, or the verdict's always().
  ! grep -E '^    if:' "$y" | grep -vxE "    if: needs\.plan\.outputs\.[a-z0-9_]+ == 'true'|    if: always\(\)" | grep . >/dev/null || return 1
  [ "$(grep -cx '    if: always()' "$y")" = 1 ] || return 1
  sed -n '/^  plan:$/,/^    steps:$/p' "$y" | grep '^    if:' >/dev/null && return 1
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
check "gate.yml guard: an event type dropped fails" plant types 's/reopened, ready_for_review/reopened/'
check "gate.yml guard: a label event added back (a second run at opening) fails" plant labeled 's/reopened, ready_for_review/reopened, labeled, ready_for_review/'
check "gate.yml guard: the labels read from the event (stale on a run again) fails" plant event_labels "s/steps.now.outputs.full_label == 'true' }}/contains(github.event.pull_request.labels.*.name, 'full-ci') }}/"
check "gate.yml guard: a pull request's concurrency group per run fails" plant group "s/format('gate-{0}', github.event.pull_request.number || github.ref)/format('gate-{0}-{1}', github.event.pull_request.number || github.ref, github.run_id)/"
check "gate.yml guard: queue runs sharing one group (cancelling each other) fails" plant queue_group "s/format('gate-queue-{0}', github.run_id)/'gate-queue'/"
check "gate.yml guard: queue runs in a pull request's group fails" plant queue_pr_group "s/github.event_name == 'merge_group' \&\& format('gate-queue-{0}', github.run_id) || //"
check "gate.yml guard: the merge_group trigger dropped fails" plant no_queue '/^  merge_group:$/d'
check "gate.yml guard: runs that do not cancel each other fail" plant cancel 's/^  cancel-in-progress: true$/  cancel-in-progress: false/'

# When an entry ahead leaves, GitHub rebuilds each later group on a new ref,
# deletes the old ref and starts a new run, leaving the old one to hold
# runners for nothing. Every job that runs steps in a queue run (gate.yml's
# but the verdict, and those of every workflow it calls) first looks the ref
# up and stops on "no such ref" alone, so a failed lookup never stops a live run.
queue_live_ok() { # the workflows directory
  local d="$1" f j body n=0
  for f in gate.yml $(sed -n 's|^    uses: \./\.github/workflows/\([a-z0-9-]*\.yml\)$|\1|p' "$d/gate.yml"); do
    [ -f "$d/$f" ] || return 1
    for j in $(sed -n '/^jobs:$/,$p' "$d/$f" | sed -n 's/^  \([a-z0-9_-]*\):$/\1/p'); do
      [ "$f:$j" = gate.yml:gate ] && continue
      body="$(sed -n "/^jobs:\$/,\$p" "$d/$f" | sed -n "/^  $j:\$/,/^  [a-z0-9_-]*:\$/p")"
      grep -qx '    steps:' <<<"$body" || continue
      n=$((n + 1))
      [ "$(sed -n '/^    steps:$/,$p' <<<"$body" | sed -n "2,$(($(wc -l <<<"$QUEUE_LIVE") + 1))p")" = "$QUEUE_LIVE" ] ||
        { echo "$f: job $j does not first check that its queue group is live" >&2; return 1; }
      # Nothing more in the check's own step: what follows it is a new step.
      sed -n '/^    steps:$/,$p' <<<"$body" | awk -v k="$(wc -l <<<"$QUEUE_LIVE")" \
        'NR <= k + 1 || /^$/ || /^      #/ {next} !seen++ && !/^      - / {bad = 1} END {exit bad}' ||
        { echo "$f: job $j has more in its queue check's step" >&2; return 1; }
    done
  done
  [ "$n" -ge 20 ]
}
check "queue: every job of gate.yml and the workflows it calls first checks its group is live" queue_live_ok .github/workflows
QL=/tmp/ql
qplant() { # file, sed script
  rm -rf "$QL" && cp -r .github/workflows "$QL" && sed -i "$2" "$QL/$1"
  ! cmp -s ".github/workflows/$1" "$QL/$1" && ! queue_live_ok "$QL"
}
check "queue: a called job without the check fails" qplant go.yml '/^  go-harness:$/,${/^      # A replaced queue group/,/^          rc=0; GIT_TERMINAL_PROMPT=0 git /d}'
check "queue: the check after the checkout fails" qplant e2e.yml '/^      # A replaced queue group/,/^          rc=0; GIT_TERMINAL_PROMPT=0 git /d;/^      - name: Run the end-to-end harness/i\      - run: true'
check "queue: a new job without the check fails" qplant bundle.yml '$a\  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true'
check "queue: a gate.yml job without the check fails" qplant gate.yml '/^  harness:$/,/^  go-race-cp:$/{/^      # A replaced queue group/,/^          rc=0; GIT_TERMINAL_PROMPT=0 git /d}'
check "queue: a line added inside the check's step fails" qplant installer.yml '0,/^          rc=0; GIT_TERMINAL_PROMPT=0 git .*$/s//&\n          echo X=1 >>"$GITHUB_ENV"/'
# The step as written, against a local bare repository for github.com.
GS=/tmp/gs
rm -rf "$GS" /tmp/gs-origin.git && mkdir -p "$GS"
/usr/bin/git init -q --bare /tmp/gs-origin.git
/usr/bin/git -C "$GS" init -q && /usr/bin/git -C "$GS" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m x
/usr/bin/git -C "$GS" push -q /tmp/gs-origin.git "HEAD:refs/heads/gh-readonly-queue/main/pr-12-$(printf 'a%.0s' {1..40})"
GS_LIVE="refs/heads/gh-readonly-queue/main/pr-12-$(printf 'a%.0s' {1..40})"
queue_step() { # STEP-LINE REMOTE REF: the step's exit status
  (cd /tmp && GITHUB_REPOSITORY=o/r GITHUB_REF="$3" GIT_CONFIG_NOSYSTEM=1 HOME=/tmp/gs-home \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.$2.insteadOf" GIT_CONFIG_VALUE_0=https://github.com/o/r \
    PATH=/usr/bin:/bin bash -eo pipefail -c "$1" >/dev/null 2>&1)
}
queue_logic_ok() { # the step's run line
  queue_step "$1" /tmp/gs-origin.git "$GS_LIVE" || return 1
  ! queue_step "$1" /tmp/gs-origin.git "refs/heads/gh-readonly-queue/main/pr-13-$(printf 'b%.0s' {1..40})" || return 1
  queue_step "$1" /tmp/gs-nowhere.git "$GS_LIVE"
}
QL_RUN="$(tail -n 1 <<<"$QUEUE_LIVE" | sed 's/^ *//')"
check "queue: the check goes on for a live ref, stops for a deleted one, goes on when the lookup fails" queue_logic_ok "$QL_RUN"
check "queue: a check that stops on a failed lookup fails" not queue_logic_ok "${QL_RUN/\[ \"\$rc\" != 2 \]/[ \"\$rc\" = 0 ]}"
check "queue: a check that never stops fails" not queue_logic_ok "${QL_RUN/exit 1/true}"
# A lookup that stalls (the connection taken, no answer) goes on, not
# hangs until the job's timeout: git has no read timeout but this.
check "queue: the check's lookup has a low-speed limit and no prompt" bash -c '[[ "$1" == *"GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 ls-remote "* ]]' _ "$QL_RUN"
stall_ok() {
  local pid i up=0 rc=0 t
  perl -MIO::Socket::INET -e 'my $s = IO::Socket::INET->new(LocalAddr => "127.0.0.1", LocalPort => 18391, Listen => 8, ReuseAddr => 1) or die; sleep 120' &
  pid=$!
  for i in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/18391) 2>/dev/null && { up=1; break; }; sleep 0.1; done
  t=$SECONDS
  timeout 60 bash -c "$(declare -f queue_step); queue_step \"\$1\" http://127.0.0.1:18391/r.git \"\$2\"" _ "$1" "$GS_LIVE" || rc=$?
  t=$((SECONDS - t))
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  # Listening, and the lookup did stall (not refused) before it went on.
  [ "$up" = 1 ] && [ "$t" -ge 2 ] && [ "$rc" = 0 ]
}
# With 3 s for the 30 that the check above holds the step to.
check "queue: a stalled lookup goes on within the low-speed time" stall_ok "${QL_RUN/lowSpeedTime=30/lowSpeedTime=3}"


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
cp scripts/ci-paths.sh scripts/rollup.sh "$GQ/scripts/"
awk '/^        id: paths$/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && /^$/ {exit} r {sub(/^          /, ""); print}' "$GY" >/tmp/gq-step.sh
plan_step() { # EVENT FULL_LABEL QUEUE_BASE_REF QUEUE_HEAD: the true keys, sorted; fails as the step fails
  local o
  o="$(cd "$GQ" && : >/tmp/gq-out && EVENT="$1" FULL_LABEL="$2" HEAD_BRANCH=x QUEUE_BASE_REF="$3" QUEUE_HEAD="$4" GITHUB_OUTPUT=/tmp/gq-out \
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
check "gate.yml plan step: a pull request whose head cannot be told from a batch's: fast" test "$(step_tier pull_request false '' '')" = fast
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

# Their jobs run the repository's own scripts, which need no credentials:
# a token left in .git/config would be theirs to read.
no_token() { # the workflows directory
  local f
  for f in gate.yml reuse.yml release-check.yml runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml burn-in.yml flake-watch.yml dashboard.yml; do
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
# In an `a && 0 || b` expression 0 is false, so b wins: the queue would
# fetch 2 commits, not the history.
no_falsy_and() { ! grep -v '^[[:space:]]*#' "$1" | grep -E "&& *(0|false|''|\"\")[[:space:]]*\|\|" >/dev/null; }
check "gate.yml: no \`&& 0 ||\` (a false value that falls through)" no_falsy_and "$GY"
sed "s/&& '0' || '2'/\&\& 0 || 2/" "$GY" >/tmp/gy-falsy.yml
falsy_caught() { ! cmp -s "$GY" /tmp/gy-falsy.yml && ! no_falsy_and /tmp/gy-falsy.yml; }
check "gate.yml: ... and the guard catches it" falsy_caught


# e2e.yml's matrix, its exclude evaluated for each caller: a pull request's
# call (tier fast) runs the Chromium shards alone; the queue's, main's push
# and the full-ci label's run every lane, under stable job names.
E2Y=.github/workflows/e2e.yml
e2e_matrix() { # file: the lanes its e2e job's matrix lists, one a line
  awk '/^  [A-Za-z0-9_-]+:$/ {j = ($0 == "  e2e:")} !j {next}
    /^        lanes:$/ {l = 1; next}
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
E2E_EVERY="$(e2e_matrix "$E2Y")"
E2E_QUEUE_CP="$(grep -v '^firefox' <<<"$E2E_EVERY")"
E2E_FAST="$(printf 'chromium:%s/6\n' 1 2 3 4 5 6)"
check "e2e.yml: the queue's control-plane set has 16 lanes, the probe, samesite, allowance, cut and lock lanes in it" \
  bash -c '[ "$(wc -l <<<"$1")" = 16 ] && grep -q "^probe:1/4$" <<<"$1" && grep -q "^samesite:2/3 allowance$" <<<"$1" && grep -qx cut <<<"$1" && [ "$(grep -c "^lock:[123]/3$" <<<"$1")" = 3 ]' _ "$E2E_QUEUE_CP"
check "e2e.yml: the queue's control-plane call: every lane but Firefox and WebKit" test "$(e2e_lanes "$E2Y" queue merge_group false)" = "$E2E_QUEUE_CP"
check "e2e.yml: the queue's call with all engines: every lane" test "$(e2e_lanes "$E2Y" queue merge_group true)" = "$E2E_EVERY"
check "e2e.yml: the full-ci label's call: every lane" test "$(e2e_lanes "$E2Y" queue pull_request true)" = "$E2E_EVERY"
check "e2e.yml: a push to main (no tier): every lane" test "$(e2e_lanes "$E2Y" "" push "")" = "$E2E_EVERY"
check "e2e.yml: the schedule (no tier): every lane" test "$(e2e_lanes "$E2Y" "" schedule "")" = "$E2E_EVERY"
check "e2e.yml: a call naming no tier is the queue's" test "$(e2e_lanes "$E2Y" "" merge_group false)" = "$E2E_QUEUE_CP"
check "e2e.yml: a pull request's call (tier fast): the Chromium shards alone" test "$(e2e_lanes "$E2Y" fast pull_request false)" = "$E2E_FAST"
# One user's relay credentials cover a sixth of the suite, not half of it.
check "gate.sh: a pull request's Chromium shards are e2e.yml's" \
  test "$(sed -n 's/^E2E_CP_LANES_FAST="\(.*\)"$/\1/p' scripts/gate.sh | tr ' ' '\n')" = "$E2E_FAST"
check "gate.sh: the queue's set starts with the same Chromium shards" grep -q '^E2E_CP_LANES_QUEUE="\$E2E_CP_LANES_FAST ' scripts/gate.sh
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
gate_e2e_tier() { sed -n '/^  e2e:$/,/^  [^ ]/p' "$1" | grep -xF '      tier: ${{ needs.plan.outputs.tier }}' >/dev/null && grep -qxF '      tier: ${{ steps.paths.outputs.tier }}' "$1"; }
check "gate.yml: the e2e call passes the plan's tier" gate_e2e_tier "$GY"
gate_e2e_engines() { sed -n '/^  e2e:$/,/^  [^ ]/p' "$1" | grep -xF "      all_engines: \${{ needs.plan.outputs.e2e_full == 'true' }}" >/dev/null; }
check "gate.yml: ... and whether it asks for every engine" gate_e2e_engines "$GY"
mkdir -p "$GP"
sed 's/^      all_engines: .*/      all_engines: false/' "$GY" >"$GP/engines.yml"
check "gate.yml guard: the engines never asked for fails" not gate_e2e_engines "$GP/engines.yml"

# gate.yml's Go job: no harness step (the harness job runs beside it), the
# darwin cross-build skipped on a pull request only, batch or not; go.yml's job, the
# queue's for the engine, keeps both.
gate_go_job() { awk '/^  go:$/ {p = 1; print; next} p && /^  [^ ]/ {exit} p' "$1"; }
go_job_ok() {
  local j
  j="$(gate_go_job "$1")"
  [ -n "$j" ] && ! grep -q 'harness-test.sh' <<<"$j" &&
    grep -qxF "          LEM_GO_TEST_DARWIN: \${{ (needs.plan.outputs.tier == 'fast' || needs.plan.outputs.tier == 'push') && '0' || '1' }}" <<<"$j" &&
    grep -qxF "    if: needs.plan.outputs.harness == 'true'" "$1"
}
check "gate.yml: the go job has no harness step, and skips darwin on a pull request only" go_job_ok "$GY"
sed "s/(needs.plan.outputs.tier == 'fast' || needs.plan.outputs.tier == 'push') \&\& '0' || '1'/'0'/" "$GY" >"$GP/darwin.yml"
check "gate.yml guard: darwin skipped in the queue too fails" not go_job_ok "$GP/darwin.yml"
sed '/^          LEM_GO_TEST_DARWIN:/a\      - run: ./scripts/harness-test.sh' "$GY" >"$GP/go_harness.yml"
check "gate.yml guard: the harness step back in the go job fails" not go_job_ok "$GP/go_harness.yml"
go_yml_jobs() { # go.yml: each job's id and its run lines
  awk '/^  [a-z0-9-]+:$/ {j = $1} /^        run: / {sub(/^        run: /, ""); print j " " $0}' "$1"
}
go_yml_ok() {
  local r
  r="$(go_yml_jobs "$1")"
  grep -qxF 'go-harness: ./scripts/harness-test.sh' <<<"$r" &&
    grep -qxF 'go: LEM_GO_TEST_RACE=0 ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-cp: LEM_GO_TEST_RACE=cp ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-engine: LEM_GO_TEST_RACE=engine ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-holder: LEM_GO_TEST_RACE=holder ./scripts/go-test.sh' <<<"$r"
}
check "go.yml: the harness tests, the Go job without -race, and the race pass's three parts, each a job" go_yml_ok .github/workflows/go.yml
sed '/^  go-race-engine:$/,/^  go-harness:$/{/LEM_GO_TEST_RACE=engine/d}' .github/workflows/go.yml >"$GP/go_race.yml"
check "go.yml guard: the engine's race pass dropped fails" not go_yml_ok "$GP/go_race.yml"
sed '/^  go-race-holder:$/,/^  go-harness:$/{/LEM_GO_TEST_RACE=holder/d}' .github/workflows/go.yml >"$GP/go_race_holder.yml"
check "go.yml guard: the holder's race pass dropped fails" not go_yml_ok "$GP/go_race_holder.yml"
check "go.yml: its go job sets no darwin skip" not grep -q LEM_GO_TEST_DARWIN .github/workflows/go.yml
check "go-test.sh: the darwin cross-build runs unless LEM_GO_TEST_DARWIN=0" grep -qxF 'DARWIN="${LEM_GO_TEST_DARWIN:-1}"' scripts/go-test.sh
check "gate.sh: the local gate keeps the darwin cross-build" not grep -q LEM_GO_TEST_DARWIN scripts/gate.sh

# The runtime's Chromium shards and the full tier's engines split by test.
check "gate.yml: the runtime job splits by test" bash -c '[ "$(sed -n "/^  runtime:$/,/^  [^ ]/p" "$1" | grep -c "run: ./scripts/runtime-e2e.sh --fully-parallel$")" = 1 ]' _ "$GY"
check "runtime-e2e.yml: its shards split by test" grep -qx '        run: ./scripts/runtime-e2e.sh --fully-parallel' .github/workflows/runtime-e2e.yml
