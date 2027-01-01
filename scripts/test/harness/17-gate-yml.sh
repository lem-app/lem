#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# No pull_request event may have a path of its own, or the newest run on a
# head can hold no `gate`: the guard fails on a job condition that is not the
# plan's, the event's action read anywhere, an `if:` on static, a verdict
# under another name or skippable, a short exit in it, an event type
# dropped or added (a label or an edit starts no Gate run, so none opens
# twice), a draft's part of the plan that ends in the required `gate`, the
# labels read from the event, or a concurrency group that is not one per pull
# request.
GY=.github/workflows/gate.yml
GY_NAME="\${{ needs.static.outputs.quick == 'true' && 'gate (draft, quick set only)' || 'gate' }}"
gate_yml_ok() {
  local y="$1" g
  grep -qx '    types: \[opened, synchronize, reopened, ready_for_review\]' "$y" || return 1
  ! grep -q 'event\.pull_request\.labels' "$y" || return 1
  [ "$(grep -c '^    types:' "$y")" = 1 ] || return 1
  # One group per pull request; each queue run one of its own, so none
  # cancels another or a pull request's.
  grep -qxF "  group: \${{ github.event_name == 'merge_group' && format('gate-queue-{0}', github.run_id) || format('gate-{0}', github.event.pull_request.number) }}" "$y" || return 1
  grep -qx '  merge_group:' "$y" || return 1
  [ "$(grep -c '^  group:' "$y")" = 1 ] && grep -qx '  cancel-in-progress: true' "$y" || return 1
  ! grep -qE 'github\.event\.(action|label|changes|sender)|event\.action' "$y" || return 1
  # Every job's condition: the plan's word on a pull request, the queue's
  # build, or the verdict's always().
  ! grep -E '^    if:' "$y" | grep -vxE "    if: github\.event_name == 'pull_request' && needs\.static\.outputs\.[a-z0-9_]+ != '\[\]'|    if: always\(\)" |
    grep -vxF "    if: github.event_name == 'merge_group' && needs.static.outputs.build == 'true'" | grep . >/dev/null || return 1
  [ "$(grep -cx '    if: always()' "$y")" = 1 ] || return 1
  sed -n '/^  static:$/,/^    steps:$/p' "$y" | grep '^    if:' >/dev/null && return 1
  g="$(sed -n '/^  gate:$/,$p' "$y")"
  [ "$(sed -n 2,3p <<<"$g")" = "$(printf '    name: %s\n    if: always()' "$GY_NAME")" ] || return 1
  ! grep -qE '^ {6,}if:|exit 0' <<<"$g"
}
check "gate.yml: every event runs the whole gate, one verdict named gate, one group per pull request" gate_yml_ok "$GY"
GP=/tmp/gy
mkdir -p "$GP"
plant() { sed "$2" "$GY" >"$GP/$1.yml"; cmp -s "$GY" "$GP/$1.yml" && return 1; ! gate_yml_ok "$GP/$1.yml"; }
check "gate.yml guard: a label's short path on static fails" plant plan_if "/^  static:\$/a\\    if: github.event.action != 'labeled'"
check "gate.yml guard: a job condition read from the event fails" plant job_if "s/needs.static.outputs.go != '\[\]'\$/& \&\& github.head_ref != 'x'/"
check "gate.yml guard: the verdict named apart on an edit fails" plant name "s/^    name: .* || 'gate' }}\$/    name: \${{ github.event.action == 'edited' \&\& 'gate (edit)' || 'gate' }}/"
check "gate.yml guard: the verdict renamed fails" plant rename "s/|| 'gate' }}\$/|| 'verdict' }}/"
check "gate.yml guard: a draft's quick set ending in the required gate fails" plant draft_gate "s/^    name: .* || 'gate' }}\$/    name: gate/"
check "gate.yml guard: ... or a ready one in the draft's" plant ready_name "s/quick == 'true' \&\& /quick != '' \&\& /"
check "gate.yml guard: a skippable verdict (!cancelled(), a skipped check passes) fails" plant skip 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "gate.yml guard: a verdict step with a condition fails" plant step_if '/^      - name: Every job the plan asked for passed/a\        if: github.event_name == '"'"'push'"'"''
check "gate.yml guard: a short exit in the verdict fails" plant exit0 '/^          fail=0$/a\          [ -z "$SKIP" ] || exit 0'
check "gate.yml guard: an event type dropped fails" plant types 's/reopened, ready_for_review/reopened/'
check "gate.yml guard: a label event added back (a second run at opening) fails" plant labeled 's/reopened, ready_for_review/reopened, labeled, ready_for_review/'
check "gate.yml guard: the labels read from the event (stale on a run again) fails" plant event_labels "s/needs.static.outputs.go != '\[\]'\$/!contains(github.event.pull_request.labels.*.name, 'x')/"
check "gate.yml guard: a pull request's concurrency group per run fails" plant group "s/format('gate-{0}', github.event.pull_request.number)/format('gate-{0}-{1}', github.event.pull_request.number, github.run_id)/"
check "gate.yml guard: queue runs sharing one group (cancelling each other) fails" plant queue_group "s/format('gate-queue-{0}', github.run_id)/'gate-queue'/"
check "gate.yml guard: queue runs in a pull request's group fails" plant queue_pr_group "s/github.event_name == 'merge_group' \&\& format('gate-queue-{0}', github.run_id) || //"
check "gate.yml guard: the merge_group trigger dropped fails" plant no_queue '/^  merge_group:$/d'
check "gate.yml guard: runs that do not cancel each other fail" plant cancel 's/^  cancel-in-progress: true$/  cancel-in-progress: false/'

# When an entry ahead leaves, GitHub rebuilds each later group on a new ref,
# deletes the old ref and starts a new run, leaving the old one to hold
# runners for nothing. Every job that runs steps in a queue run (gate.yml's
# but the verdict, and those of every workflow it calls) first looks the ref
# up and stops on "no such ref" alone, so a failed lookup never stops a live run.
queue_live_ok() { # gate.yml
  local y="$1" j body n=0
  for j in static build; do
    body="$(sed -n "/^  $j:\$/,/^  [a-z0-9_-]*:\$/p" "$y")"
    n=$((n + 1))
    [ "$(sed -n '/^    steps:$/,$p' <<<"$body" | sed -n "2,$(($(wc -l <<<"$QUEUE_LIVE") + 1))p")" = "$QUEUE_LIVE" ] ||
      { echo "job $j does not first check that its queue group is live" >&2; return 1; }
    # Nothing more in the check's own step: what follows it is a new step.
    sed -n '/^    steps:$/,$p' <<<"$body" | awk -v k="$(wc -l <<<"$QUEUE_LIVE")" \
      'NR <= k + 1 || /^$/ || /^      #/ {next} !seen++ && !/^      - / {bad = 1} END {exit bad}' ||
      { echo "job $j has more in its queue check's step" >&2; return 1; }
  done
}
check "queue: each job that works in a queue run first checks its group is live" queue_live_ok "$GY"
# ... and there are no others: the queue takes three jobs, whatever changed.
queue_jobs() { # gate.yml: the ids of the jobs a queue run may start
  awk '/^jobs:$/ {j = 1; next} !j {next}
    /^  [a-z0-9_-]+:$/ {if (id != "" && !no) print id; id = substr($0, 3, length($0) - 3); no = 0}
    /^    if: github\.event_name == .pull_request. && / {no = 1}
    END {if (!no) print id}' "$1" | paste -sd' '
}
check "queue: it runs static, build and gate, and nothing else" test "$(queue_jobs "$GY")" = "static build gate"
qplant() { sed "$1" "$GY" >"$GP/live.yml"; ! cmp -s "$GY" "$GP/live.yml" && ! queue_live_ok "$GP/live.yml" 2>/dev/null; }
check "queue: a job without the check fails" qplant '/^  build:$/,/^  dashboard:$/{/^      # A replaced queue group/,/^          rc=0; GIT_TERMINAL_PROMPT=0 git /d}'
check "queue: a line added inside the check's step fails" qplant '0,/^          rc=0; GIT_TERMINAL_PROMPT=0 git .*$/s//&\n          echo X=1 >>"$GITHUB_ENV"/'
sed "s/^    if: github.event_name == 'pull_request' && needs.static.outputs.go != '\[\]'\$/    if: needs.static.outputs.go != '[]'/" "$GY" >"$GP/queue_go.yml"
check "queue guard: a suite that runs in the queue too is seen" test "$(queue_jobs "$GP/queue_go.yml")" = "static build go gate"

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
cp scripts/ci-paths.sh scripts/ci-table.txt "$GQ/scripts/"
awk '/^        id: plan$/ {p = 1} p && /^        run: \|$/ {r = 1; next} r && /^$/ {exit} r {sub(/^          /, ""); print}' "$GY" >/tmp/gq-step.sh
plan_step() { # EVENT QUEUE_BASE_REF QUEUE_HEAD: the suites; fails as the step fails
  (cd "$GQ" && : >/tmp/gq-out && EVENT="$1" DRAFT="${GQ_DRAFT:-}" QUEUE_BASE_REF="$2" QUEUE_HEAD="$3" GITHUB_OUTPUT=/tmp/gq-out \
    PATH=/usr/bin:/bin bash "${GQ_STEP:-/tmp/gq-step.sh}" >/dev/null 2>&1) && grep -qx plan_ok=true /tmp/gq-out && sed -n 's/^suites=//p' /tmp/gq-out
}
check "gate.yml plan step: taken from gate.yml" grep -qF 'scripts/ci-paths.sh "${part[@]}" "$base" HEAD | tee -a "$GITHUB_OUTPUT"' /tmp/gq-step.sh
builds() { grep -x 'build=true' /tmp/gq-out >/dev/null; }
check "gate.yml plan step: the queue's second entry (a doc) still builds the first entry's engine change" \
  eval '[[ "$(plan_step merge_group refs/heads/main "$GQ_HEAD")" == *race-engine* ]] && builds'
# The event's base_sha alone (the first entry's head) would have planned nothing.
check "gate.yml plan step: ... which the previous entry's head alone would not" \
  eval '(cd "$GQ" && PATH=/usr/bin:/bin bash scripts/ci-paths.sh "$GQ_FIRST" "$GQ_HEAD") | grep -x build=false >/dev/null'
check "gate.yml plan step: a pull request plans its own change (a doc: nothing)" eval '[ "$(plan_step pull_request "" "")" = "" ] && ! builds'
gq checkout -q "$GQ_FIRST"
check "gate.yml plan step: ... an engine change: the engine's own suites, before the merge" \
  eval '[[ "$(plan_step pull_request "" "")" == *race-engine*race-holder*lock* ]]'
# A draft gets its part of the plan, a ready one all of it, whatever its event
# said, and the queue never a part.
GQ_FULL="$(plan_step pull_request "" "")"
is_quick() { grep -x "quick=$1" /tmp/gq-out >/dev/null; }
check "gate.yml plan step: a draft's engine change: its quick suites alone, and marked so" \
  eval '[ "$(GQ_DRAFT=true plan_step pull_request "" "")" = "go race-engine race-holder" ] && is_quick true'
check "gate.yml plan step: ... ready, all of them, as many as the queue asks for" \
  eval '[ "$(GQ_DRAFT=false plan_step pull_request "" "")" = "$GQ_FULL" ] && is_quick false && [ "$(wc -w <<<"$GQ_FULL")" -gt 5 ]'
gq checkout -q "$GQ_HEAD"
queue_whole() { [ "$(GQ_DRAFT=true plan_step merge_group refs/heads/main "$GQ_HEAD")" = "$GQ_FULL" ] && is_quick false; }
check "gate.yml plan step: a queue run is never a draft's" queue_whole
sed 's/"\$EVENT:\$DRAFT" = pull_request:true/"$DRAFT" = true/' /tmp/gq-step.sh >/tmp/gq-mutant.sh
check "gate.yml plan step guard: ... and one that took it for that is caught" \
  eval '! cmp -s /tmp/gq-step.sh /tmp/gq-mutant.sh && ! GQ_STEP=/tmp/gq-mutant.sh queue_whole'
check "gate.yml plan step: the queue's head not the commit checked out: fails, no plan" not plan_step merge_group refs/heads/main "$GQ_FIRST"
check "gate.yml plan step: no base branch named: fails" not plan_step merge_group '' "$GQ_HEAD"
check "gate.yml plan step: a base branch origin does not have: fails" not plan_step merge_group refs/heads/release "$GQ_HEAD"
check "gate.yml plan step: a base ref that is not a branch: fails" not plan_step merge_group 'main;x' "$GQ_HEAD"
gq checkout -q --orphan unrelated
gq rm -rq --cached .
echo x >"$GQ/u.txt"
gq add u.txt && gq commit -q -m unrelated
check "gate.yml plan step: a head sharing no history with main: fails" not plan_step merge_group refs/heads/main "$(/usr/bin/git -C "$GQ" rev-parse HEAD)"
# Their jobs run the repository's own scripts, which need no credentials:
# a token left in .git/config would be theirs to read.
no_token() { # the workflows directory
  local f
  for f in gate.yml full.yml ci.yml release-check.yml runtime-e2e.yml e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml burn-in.yml flake-watch.yml dashboard.yml lock-net.yml; do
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
# In an `a && 0 || b` expression 0 is false, so b wins.
no_falsy_and() { ! grep -hv '^[[:space:]]*#' "$@" | grep -E "&& *(0|false|''|\"\")[[:space:]]*\|\|" >/dev/null; }
check "workflows: no \`&& 0 ||\` (a false value that falls through)" no_falsy_and .github/workflows/*.yml
sed "s/&& '0' || '1'/\&\& 0 || 1/" .github/workflows/go.yml >"$GP/falsy.yml"
check "workflows: ... and the guard catches it" eval '! cmp -s .github/workflows/go.yml "$GP/falsy.yml" && not no_falsy_and "$GP/falsy.yml"'

# On a pull request each suite's call gets its own list of the plan.
calls_ok() { # gate.yml
  local c
  for c in "go only go" "runtime parts runtime" "e2e lanes e2e"; do
    # shellcheck disable=SC2086
    set -- "$1" $c
    sed -n "/^  $2:\$/,/^  [a-z]/p" "$1" | grep -xF "      $3: \${{ needs.static.outputs.$4 }}" >/dev/null || { echo "$2 is not given its $3" >&2; return 1; }
  done
}
check "gate.yml: the Go, runtime and e2e calls get the jobs the plan asks for" calls_ok "$GY"
for c in only parts lanes; do
  sed "/^      $c: /d" "$GY" >"$GP/calls.yml"
  check "gate.yml guard: a call without its $c (it would run them all) fails" not calls_ok "$GP/calls.yml"
done
check "e2e.yml: the harness guards run on a lane every full run has" bash -c '[ "$(grep -c "^        if: matrix.lanes == '"'"'samesite:2/3 allowance'"'"'$" "$1")" = 2 ]' _ .github/workflows/e2e.yml

# The darwin cross-build: skipped on a pull request alone, whose merge the
# queue's build job cross-builds.
check "go.yml: the darwin cross-build is skipped on a pull request only" \
  grep -qxF "          LEM_GO_TEST_DARWIN: \${{ github.event_name == 'pull_request' && '0' || '1' }}" .github/workflows/go.yml
check "merged-build.sh: ... and never in the queue's build" not grep -q LEM_GO_TEST_DARWIN scripts/merged-build.sh
go_yml_jobs() { # go.yml: each job's id and its run lines, with LEM_GO_TEST_SLOW where the step sets it
  awk '/^  [a-z0-9-]+:$/ {j = $1} /^      - / {s = ""} /^          LEM_GO_TEST_SLOW: / {gsub(/"/, "", $2); s = "SLOW=" $2 " "}
    /^        run: / {sub(/^        run: /, ""); print j " " s $0}' "$1"
}
go_yml_ok() {
  local r
  r="$(go_yml_jobs "$1")"
  grep -qxF 'go-harness: ./scripts/harness-test.sh' <<<"$r" &&
    grep -qxF 'go: SLOW=0 LEM_GO_TEST_RACE=0 ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-slow: SLOW=only LEM_GO_TEST_RACE=0 ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-cp: SLOW=0 LEM_GO_TEST_RACE=cp ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-cp-live: SLOW=only LEM_GO_TEST_RACE=cp ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-engine: LEM_GO_TEST_RACE=engine ./scripts/go-test.sh' <<<"$r" &&
    grep -qxF 'go-race-holder: LEM_GO_TEST_RACE=holder ./scripts/go-test.sh' <<<"$r"
}
check "go.yml: the harness tests, the two halves of Go without -race, and the race pass's four parts, each a job" go_yml_ok .github/workflows/go.yml
sed '/^  go-race-engine:$/,/^  go-harness:$/{/LEM_GO_TEST_RACE=engine/d}' .github/workflows/go.yml >"$GP/go_race.yml"
check "go.yml guard: the engine's race pass dropped fails" not go_yml_ok "$GP/go_race.yml"
sed '/^  go-race-holder:$/,/^  go-harness:$/{/LEM_GO_TEST_RACE=holder/d}' .github/workflows/go.yml >"$GP/go_race_holder.yml"
check "go.yml guard: the holder's race pass dropped fails" not go_yml_ok "$GP/go_race_holder.yml"
for j in go-slow:go-race-cp go-race-cp-live:go-race-engine; do
  sed "/^  ${j%:*}:\$/,/^  ${j#*:}:\$/{/LEM_GO_TEST_SLOW: .only/d}" .github/workflows/go.yml >"$GP/go_slow.yml"
  check "go.yml guard: ${j%:*}'s packages dropped fails" not go_yml_ok "$GP/go_slow.yml"
done
check "go-test.sh: the darwin cross-build runs unless LEM_GO_TEST_DARWIN=0" grep -qxF 'DARWIN="${LEM_GO_TEST_DARWIN:-1}"' scripts/go-test.sh
check "gate.sh: the local gate keeps the darwin cross-build" not grep -q LEM_GO_TEST_DARWIN scripts/gate.sh

# The runtime's shards split by test.
check "runtime-e2e.yml: its shards split by test" grep -qx '        run: ./scripts/runtime-e2e.sh --fully-parallel' .github/workflows/runtime-e2e.yml
