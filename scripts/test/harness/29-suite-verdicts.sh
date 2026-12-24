#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Each suite workflow ends in one verdict job under a stable name, so its
# shards can be renamed without touching what the hosts read. The verdict
# is for a run of the workflow itself: called by gate.yml it takes no runner,
# and the caller gets how every job ended instead. It needs every other job,
# runs whatever they did but not in a cancelled run, holds no permission, and
# runs the same step: green only when every job passed, or when reuse.yml
# proved the suite on main's first attempt and every job was skipped for it.
SV_FILES="go.yml e2e.yml runtime-e2e.yml bundle.yml installer.yml macos-installer.yml"
# e2e.yml's verdict has a step of its own: on a push its lanes may be skipped
# only beside its full-size job green.
SV_E2E_STEP='      - name: Every lane passed, at the full size on main, or the queue proved them and the full sizes passed'
SV_STEP='      - name: Every job passed, or all were skipped for a proven reuse'
sv_jobs() { sed -n '/^jobs:$/,$p' "$1" | sed -nE 's/^  ([A-Za-z0-9_-]+):$/\1/p'; }
sv_block() { sed -n '/^jobs:$/,$p' "$1" | sed -n '/^  verdict:$/,/^  [A-Za-z0-9_-]*:$/p' | sed '1!{/^  [A-Za-z0-9_-]*:$/d}'; }
sv_script() { # the verdict step's run script, unindented
  sv_block "$1" | awk -v s="$SV_STEP" '$0 == s {p = 1; next} p && /^        run: \|$/ {r = 1; next}
    r && /^          / {sub(/^          /, ""); print; next} r {p = r = 0}'
}
verdicts_ok() { # the workflows directory
  local d="$1" f y b call want id others needs script first=""
  for f in $SV_FILES; do
    y="$d/$f"
    [ -f "$y" ] || return 1
    [ "$(sv_jobs "$y" | grep -cx verdict)" = 1 ] || { echo "$f: not one verdict job" >&2; return 1; }
    [ "$(grep -c '^    name: .*verdict' "$y")" = 1 ] || { echo "$f: another job named a verdict" >&2; return 1; }
    b="$(sv_block "$y" | sed '1,/^    if:/{/^    # /d}')"
    [ "$(sed -n 2,3p <<<"$b")" = "$(printf '    name: %s verdict\n    if: ${{ !cancelled() && !inputs.called }}' "${f%.yml}")" ] ||
      { echo "$f: the verdict is not \`${f%.yml} verdict\` on !cancelled() && !inputs.called" >&2; return 1; }
    call="$(sed -n '/^  workflow_call:$/,/^  [a-z]\|^[a-z]/p' "$y")"
    [ "$(grep -A3 '^      called:$' <<<"$call" | sed 1,2d | tr -s ' ')" = "$(printf ' type: boolean\n default: true')" ] ||
      { echo "$f: not every call is known for one" >&2; return 1; }
    # What gate.yml reads: how each job ended, every one of them, in GitHub's words.
    want="        value:$(for id in $(sv_jobs "$y" | grep -vx verdict); do printf ' %s=${{ jobs.%s.result }}' "$id" "$id"; done)"
    [ "$(grep -A2 '^      jobs:$' <<<"$call" | sed -n 3p)" = "$want" ] || { echo "$f: a caller is not told how each job ended" >&2; return 1; }
    [ "$(grep -c '^    if:' <<<"$b")" = 1 ] && grep -qx '    permissions: {}' <<<"$b" || { echo "$f: the verdict's condition or permissions" >&2; return 1; }
    # The liveness check's condition and no other: a step left out passes.
    [ "$(grep -cE '^ +(- )?(if|continue-on-error):' <<<"$b")" = 2 ] || { echo "$f: a condition on the verdict's step" >&2; return 1; }
    others="$(sv_jobs "$y" | grep -vx verdict | sort)"
    needs="$(sed -nE 's/^    needs: \[(.*)\]$/\1/p' <<<"$b" | tr -d ' ' | tr ',' '\n' | sort)"
    [ -n "$others" ] && [ "$others" = "$needs" ] || { echo "$f: the verdict does not need every other job" >&2; return 1; }
    # The liveness check, then the verdict's step, and nothing more.
    [ "$(sed -n '/^    steps:$/,$p' <<<"$b" | sed -n "2,$(($(wc -l <<<"$QUEUE_LIVE") + 1))p")" = "$QUEUE_LIVE" ] || return 1
    if [ "$f" = e2e.yml ]; then
      [ "$(grep -c '^      - ' <<<"$b")" = 2 ] && grep -qxF "$SV_E2E_STEP" <<<"$b" || { echo "$f: not its verdict's step" >&2; return 1; }
      continue
    fi
    [ "$(grep -c '^      - ' <<<"$b")" = 2 ] && grep -qxF "$SV_STEP" <<<"$b" || { echo "$f: not the verdict's step" >&2; return 1; }
    script="$(sed -n "/^$SV_STEP\$/,\$p" <<<"$b")"
    [ -n "$first" ] || first="$script"
    [ "$script" = "$first" ] || { echo "$f: its verdict step differs from ${SV_FILES%% *}'s" >&2; return 1; }
  done
  # GitHub calls a job allowed to fail a success, to a verdict and a caller alike.
  ! (cd "$d" && grep -nE '^[^#]*continue-on-error' $SV_FILES macos.yml dashboard.yml burn-in.yml gate.yml) >&2 || return 1
  # macos.yml needs none: one job besides reuse, no matrix, its name already stable.
  [ "$(sv_jobs "$d/macos.yml" | tr '\n' ' ')" = "reuse darwin " ] && ! grep -q '^    strategy:' "$d/macos.yml" ||
    { echo "macos.yml: more than its one job: give it a verdict" >&2; return 1; }
}
check "suite verdicts: one per suite workflow, in its own runs alone, no permissions, needing every other job" verdicts_ok .github/workflows
SVD=/tmp/sv
svplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! verdicts_ok "$SVD" 2>/dev/null
}
check "suite verdicts guard: a job missing from go.yml's verdict's needs fails" svplant go.yml 's/^    needs: \[reuse, go, go-race-cp, go-race-engine, go-race-holder, go-harness\]$/    needs: [reuse, go, go-race-cp, go-race-holder, go-harness]/'
check "suite verdicts guard: a new job in bundle.yml its verdict does not need fails" svplant bundle.yml '/^  verdict:$/i\  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true\n'
check "suite verdicts guard: a new job with a capital in its id that bundle.yml's verdict does not need fails" svplant bundle.yml '/^  verdict:$/i\  Extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true\n'
check "suite verdicts guard: the verdict on always() (a replaced run holds the new one back) fails" svplant installer.yml 's/^    if: ${{ !cancelled() && !inputs.called }}$/    if: always()/'
check "suite verdicts guard: the verdict on success() (skipped beside a red job) fails" svplant installer.yml 's/^    if: ${{ !cancelled() && !inputs.called }}$/    if: success()/'
check "suite verdicts guard: a verdict that takes a runner in a call fails" svplant bundle.yml 's/^    if: ${{ !cancelled() && !inputs.called }}$/    if: ${{ !cancelled() }}/'
check "suite verdicts guard: a call that is not known for one fails" svplant bundle.yml 's/^        default: true$/        default: false/'
check "suite verdicts guard: a job its caller is not told of fails" svplant go.yml 's/ go-harness=${{ jobs.go-harness.result }}$//'
check "suite verdicts guard: a job its caller is told is green whatever it was fails" svplant go.yml 's/ go=${{ jobs.go.result }}/ go=success/'
check "suite verdicts guard: a job its caller is told another one's end of fails" svplant installer.yml 's/ release=${{ jobs.release.result }}$/ release=${{ jobs.installer.result }}/'
check "suite verdicts guard: the verdict renamed fails" svplant runtime-e2e.yml 's/^    name: runtime-e2e verdict$/    name: runtime verdict/'
check "suite verdicts guard: the verdict with permissions fails" svplant e2e.yml 's/^    permissions: {}$/    permissions: write-all/'
check "suite verdicts guard: one workflow's verdict step changed fails" svplant macos-installer.yml 's/^            success:skipped) .*/            success:skipped) exit 0 ;;/'
sv_all_if() { # the same condition on every verdict's step: they still agree with each other
  local f
  rm -rf /tmp/sv && cp -r .github/workflows /tmp/sv
  for f in $SV_FILES; do sed -i "/^  verdict:\$/,\$s/^\(      - name: Every .*\)\$/\1\n        $1/" "/tmp/sv/$f"; done
  ! cmp -s .github/workflows/go.yml /tmp/sv/go.yml && ! verdicts_ok /tmp/sv 2>/dev/null
}
check "suite verdicts guard: every verdict's step under one false condition fails" sv_all_if 'if: false'
check "suite verdicts guard: every verdict's step allowed to fail fails" sv_all_if 'continue-on-error: true'
check "suite verdicts guard: the verdict job dropped fails" svplant bundle.yml '/^  verdict:$/,$d'
check "suite verdicts guard: a suite's job allowed to fail fails" svplant go.yml 's/^  go-harness:$/&\n    continue-on-error: true/'
check "suite verdicts guard: ... or one of gate.yml's own" svplant gate.yml 's/^  dashboard:$/&\n    continue-on-error: true/'
check "suite verdicts guard: a second job in macos.yml fails" svplant macos.yml '$a\  extra:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: true'

# gate.yml's step, as written, on needs as GitHub gives them. It is always()
# still: in a cancelled run it ends red, never skipped, which would pass.
SVG=/tmp/sv-gate.sh
sed -n '/^  gate:$/,$p' .github/workflows/gate.yml | awk '/^        run: \|$/ {r = 1; next} r {sub(/^          /, ""); print}' >"$SVG"
SVG_JOBS="$(sed -n '/^  gate:$/,$p' .github/workflows/gate.yml | sed -nE 's/^    needs: \[(.*)\]$/\1/p' | tr -d ' ' | tr ',' ' ')"
# The jobs of gate.yml that call a workflow with a verdict, as call:file.
SVG_SUITES="$(for f in $SV_FILES; do awk -v u="    uses: ./.github/workflows/$f" -v f="$f" '/^  [a-z0-9-]+:$/ {j = $1} $0 == u {print j f}' .github/workflows/gate.yml; done | tr '\n' ' ')"
sv_ends() { # suite file, e2e's full size: what a caller is handed with every job green
  sv_jobs ".github/workflows/$1" | grep -vx verdict | sed "s/\$/=success/; s/^reuse=.*/reuse=skipped/; s/^e2e-full=.*/e2e-full=${2:-skipped}/" | paste -sd' '
}
sv_gate_needs() { # e2e's full size: everything planned and green
  local j o='{}'
  for j in $SVG_JOBS; do o="$(jq -c --arg j "$j" '.[$j] = {result: "success", outputs: {}}' <<<"$o")"; done
  for j in $SVG_SUITES; do o="$(jq -c --arg j "${j%%:*}" --arg r "$(sv_ends "${j#*:}" "$1")" '.[$j].outputs.jobs = $r' <<<"$o")"; done
  jq -c --arg k "$(grep -oE '[a-z0-9-]+:[a-z0-9_]+' "$SVG" | sed 's/.*://' | sort -u | tr '\n' ' ')" \
    '.plan.outputs = ([$k | split(" ")[] | select(. != "") | {(.): "true"}] | add) + {plan_ok: "true", risky: "true", e2e_full: "true", full: "true"}' <<<"$o"
}
SVG_NEEDS="$(sv_gate_needs skipped)" SVG_BY_HAND="$(sv_gate_needs success)"
sv_gate() { # the step's script, a jq edit of the needs, [event], [the needs]
  NEEDS="$(jq -c "$2" <<<"${4:-$SVG_NEEDS}")" EVENT="${3:-merge_group}" PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1
}
sv_gate_suite() { # the step's script, call:file: red on every way this suite can end but green
  local j="${2%%:*}" f="${2#*:}" r id first=1 n=0 ways each=(skipped failure cancelled timed_out "")
  # The call's own result stands beside its jobs', never replaced by them.
  for r in failure cancelled skipped; do
    ! sv_gate "$1" ".[\"$j\"].result = \"$r\"" || { echo "gate green with the call $j $r" >&2; return 1; }
  done
  # Its first job each way it can end (reuse: skipped is its green), the
  # others one way in turn.
  for id in $(sv_jobs ".github/workflows/$f" | grep -vx verdict); do
    if [ "$first" = 1 ]; then ways=(failure cancelled timed_out "" success); first=0; else ways=("${each[n++ % 5]}"); fi
    [ "$id" != e2e-full ] || ways=(failure success "")
    for r in "${ways[@]}"; do
      ! sv_gate "$1" ".[\"$j\"].outputs.jobs |= sub(\"(?<a>^| )$id=[a-z]+\"; .a + \"$id=$r\")" || { echo "gate green with $id of $j '$r'" >&2; return 1; }
    done
    ! sv_gate "$1" ".[\"$j\"].outputs.jobs |= (split(\" \") | map(select(startswith(\"$id=\") | not)) | join(\" \"))" || { echo "gate green with $j not telling of $id" >&2; return 1; }
  done
  # What a caller may be left with of a call that did not end well.
  for r in '{}' '{jobs: ""}' '{jobs: null}' '{jobs: "reuse=skipped"}'; do
    ! sv_gate "$1" ".[\"$j\"].outputs = $r" || { echo "gate green with $j telling $r" >&2; return 1; }
  done
  ! sv_gate "$1" "del(.[\"$j\"])" || { echo "gate green without $j" >&2; return 1; }
}
sv_gate_ok() ( # the step's script; a shell of its own, whose children are the suites below alone
  local e pids=()
  [ "$(wc -w <<<"$SVG_SUITES")" = 6 ] || return 1
  sv_gate "$1" . && sv_gate "$1" . pull_request && sv_gate "$1" . workflow_dispatch "$SVG_BY_HAND" || { echo "gate red with everything green" >&2; return 1; }
  # By hand Gate runs e2e's full size too.
  ! sv_gate "$1" . workflow_dispatch || { echo "gate green by hand without e2e's full size" >&2; return 1; }
  # A suite the plan did not ask for has no jobs to tell of; one that ran is red.
  sv_gate "$1" '.bundle = {result: "skipped", outputs: {}} | .plan.outputs.bundle = "false"' || { echo "gate red on a suite not planned" >&2; return 1; }
  ! sv_gate "$1" '.plan.outputs.bundle = "false"' || { echo "gate green on a suite that ran unplanned" >&2; return 1; }
  for e in $SVG_SUITES; do sv_gate_suite "$1" "$e" & pids+=("$!"); done
  # One suite wrong is the answer: the others need not finish.
  for e in "${pids[@]}"; do wait -n || { kill "${pids[@]}" 2>/dev/null; wait; return 1; }; done
)
check "suite results: gate.yml is green only on each suite's call and every one of its jobs green" sv_gate_ok "$SVG"
sv_gate_unread() { # the step's script: red on needs it cannot read, or can read a part of
  local n
  for n in '' '{' '[]' "${SVG_NEEDS%\}}" "$(jq -c '.zz = 1' <<<"$SVG_NEEDS")"; do
    ! NEEDS="$n" EVENT=merge_group PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1 || { echo "gate green on: ${n:0:40}" >&2; return 1; }
  done
}
check "suite results: a gate that cannot read what it is given is red" sv_gate_unread "$SVG"
svgmut() { # sed script, [a job that calls a suite]: caught by that suite's cases alone, else by any
  sed "$1" "$SVG" >/tmp/sv-gmut.sh && ! cmp -s "$SVG" /tmp/sv-gmut.sh || return 1
  if [ -z "${2:-}" ]; then ! sv_gate_ok /tmp/sv-gmut.sh 2>/dev/null; return; fi
  [[ " $SVG_SUITES" =~ \ ($2:[a-z0-9-]+\.yml)\  ]] && ! sv_gate_suite /tmp/sv-gmut.sh "${BASH_REMATCH[1]}" 2>/dev/null
}
check "suite results: a gate that takes a job ended any way fails" svgmut 's/^      \*) no "\$j: \$r" ;;$/      *) ;;/' go-full
check "suite results: a gate that takes a list that lacks a job fails" svgmut 's/^  \[ "\$(for r in \$jobs; .*/  :/' bundle
check "suite results: a gate that knows one job fewer of a suite than it has fails" svgmut 's/ go-race-holder go-harness"/ go-harness"/'
check "suite results: a gate that takes a job of no result fails" svgmut 's/^      \*=success) ;;$/      *=success | *=) ;;/' go-full
check "suite results: a gate that takes a reuse job's word fails" svgmut 's/^      reuse=\* | e2e-full=\*) .*/      reuse=*) ;; e2e-full=*) no "$j: $r" ;;/' installer
check "suite results: the gate is told the event as it is" grep -qxF '          EVENT: ${{ github.event_name }}' <(sed -n '/^  gate:$/,$p' .github/workflows/gate.yml)
check "suite results: a gate that takes e2e's full size skipped by hand fails" svgmut 's/^case "\$EVENT" in .*/full_size=skipped/'
check "suite results: a gate that leaves one suite's jobs out fails" svgmut 's/^for j in e2e runtime-full /for j in e2e /' runtime-full
check "suite results: a gate that reads the jobs and not the call's own result fails" svgmut 's/^    true) \[ "\$got" = success \] || no .*/    true) ;;/' go-full

# The step's logic, on needs as GitHub gives them (toJSON(needs)).
SVS=/tmp/sv-step.sh
sv_needs() { # REUSE (none: no reuse job) PROVEN (-: empty) RESULT...: the needs of reuse and of one job per RESULT
  local reuse="$1" proven="${2#-}" i=0 o r
  shift 2
  o='{}'
  [ "$reuse" = none ] || o="$(jq -c --arg r "$reuse" --arg p "$proven" '.reuse = {result: $r, outputs: {proven: $p}}' <<<"$o")"
  for r in "$@"; do i=$((i + 1)); o="$(jq -c --arg r "$r" --arg j "job$i" '.[$j] = {result: $r, outputs: {}}' <<<"$o")"; done
  printf '%s' "$o"
}
sv_run() { NEEDS="$(sv_needs "$2" "$3" "${@:5}")" ATTEMPT="$4" PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1; }
sv_logic_ok() { # the step's script
  # Green: everything ran and passed (main, the queue, a pull request, a
  # schedule), and a suite main skipped for a proven reuse on attempt 1.
  sv_run "$1" success false 1 success success || return 1
  sv_run "$1" skipped - 1 success success success || return 1
  sv_run "$1" success true 1 success || return 1
  sv_run "$1" none - 1 success || return 1
  sv_run "$1" success true 1 skipped skipped skipped || return 1
  # Red: anything else.
  local c
  for c in "success false 1 success failure" "success false 1 cancelled success" "skipped - 1 success skipped" \
    "skipped - 1 skipped skipped" "success false 1 skipped skipped" "success true 2 skipped skipped" \
    "success true 1 success skipped" "failure - 1 success success" "cancelled - 1 success" "success true 1" \
    "none - 1 skipped" "none - 1 cancelled" "none - 1 failure success" "none - 1"; do
    # shellcheck disable=SC2086
    ! sv_run "$1" $c || { echo "verdict green on: $c" >&2; return 1; }
  done
}
sv_script .github/workflows/go.yml >"$SVS"
check "suite verdicts: the step is read from go.yml" grep -q 'success:skipped)' "$SVS"
check "suite verdicts: green when all passed or a proven reuse skipped all; red on a failed, cancelled or unproven skip" sv_logic_ok "$SVS"
svmut() { sed "$1" "$SVS" >/tmp/sv-mut.sh && ! cmp -s "$SVS" /tmp/sv-mut.sh && ! sv_logic_ok /tmp/sv-mut.sh 2>/dev/null; }
check "suite verdicts: a step that ignores the attempt fails" svmut 's/ || \[ "\$ATTEMPT" != 1 \]//'
check "suite verdicts: a step that ignores the proof fails" svmut 's/\[ "\$proven" != true \] || //'
check "suite verdicts: a step that takes a skip for a pass fails" svmut 's/ | skipped:success)/ | skipped:success | skipped:skipped)/'
check "suite verdicts: a step that takes a cancelled reuse for a pass fails" svmut 's/ | skipped:success)/ | skipped:success | cancelled:success)/'
check "suite verdicts: a step that passes on any skip fails" svmut 's/^  success:skipped) .*/  *:skipped) exit 0 ;;/'
check "suite verdicts: a step that passes on any result mix holding success fails" svmut 's/^  none:success | /  *success* | none:success | /'

# e2e.yml's own step, on its needs: reuse, the lanes (e2e), the full sizes.
SVE=/tmp/sv-e2e.sh
sv_script_named() { sv_block "$1" | awk -v s="$2" '$0 == s {p = 1; next} p && /^        run: \|$/ {r = 1; next}
  r && /^          / {sub(/^          /, ""); print; next} r {p = r = 0}'; }
sv_script_named .github/workflows/e2e.yml "$SV_E2E_STEP" >"$SVE"
sv_e2e() { # script, event, attempt, reuse (none: no job), proven (-: empty), lanes, full size
  local o
  o="$(jq -nc --arg l "$6" --arg f "$7" '{e2e: {result: $l, outputs: {}}, "e2e-full": {result: $f, outputs: {}}}')"
  [ "$4" = none ] || o="$(jq -c --arg r "$4" --arg p "${5#-}" '.reuse = {result: $r, outputs: (if $p == "" then {} else {proven: $p} end)}' <<<"$o")"
  NEEDS="$o" EVENT="$2" ATTEMPT="$3" PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1
}
sv_e2e_ok() { # the step's script
  local c
  for c in "push 1 success false success success" "push 1 success true skipped success" "push 2 success false success success" \
    "merge_group 1 skipped - success skipped" "pull_request 1 skipped - success skipped" \
    "schedule 1 skipped - success success" "workflow_dispatch 1 skipped - success success"; do
    # shellcheck disable=SC2086
    sv_e2e "$1" $c || { echo "e2e verdict red on: $c" >&2; return 1; }
  done
  for c in "push 2 success true skipped success" "push 1 success true skipped skipped" "push 1 success true skipped failure" \
    "push 1 success false skipped success" "push 1 success false success skipped" "push 1 success false success failure" \
    "push 1 success true success success" "push 1 skipped - success success" "push 1 failure - skipped success" \
    "push 1 cancelled - skipped success" "push 1 success true cancelled success" "merge_group 1 skipped - success success" \
    "merge_group 1 skipped - skipped skipped" "merge_group 1 success true skipped skipped" "pull_request 1 skipped - failure skipped" \
    "schedule 1 skipped - success skipped" "schedule 1 skipped - skipped success" "workflow_call 1 skipped - success skipped"; do
    # shellcheck disable=SC2086
    ! sv_e2e "$1" $c || { echo "e2e verdict green on: $c" >&2; return 1; }
  done
}
check "e2e verdict: the step is read from e2e.yml" grep -q 'push:success:skipped:success)' "$SVE"
check "e2e verdict: green on main's lanes at the full size, or the queue's proof on attempt 1 with the full sizes green; red otherwise" sv_e2e_ok "$SVE"
svemut() { sed "$1" "$SVE" >/tmp/sv-emut.sh && ! cmp -s "$SVE" /tmp/sv-emut.sh && ! sv_e2e_ok /tmp/sv-emut.sh 2>/dev/null; }
check "e2e verdict: a step that ignores the attempt fails" svemut 's/ || \[ "\$ATTEMPT" != 1 \]//'
check "e2e verdict: a step that ignores the proof fails" svemut 's/\[ "\$proven" != true \] || //'
check "e2e verdict: a step that takes skipped full sizes on a reused push fails" svemut 's/^  push:success:skipped:success)/  push:success:skipped:*)/'
check "e2e verdict: a step that ignores the event fails" svemut 's/^  schedule:skipped:success:success | /  *:skipped:success:* | /'

# On main's own runs the hosts (lem-green) and release-check
# (ci-full-green.sh) read each suite by its verdict, never by its shards, so a
# shard count can change without stalling a host that judges the new commit
# with its own older table. ci-reuse.sh, which comes with the commit it judges,
# reads a queue run by every job's name (section 55).
sv_reuse_jobs() { # ci-reuse.sh, suite: its jobs_of
  bash -c '. <(sed -n "/^jobs_of() {\$/,/^}\$/p" "$1") && jobs_of "$2"' _ "$1" "$2"
}
sv_tables_ok() { # lem-green, ci-full-green.sh
  local f row
  for f in $SV_FILES; do
    row="$(bash "$1" want | awk -F'|' -v w="$f" '$1 == w {print $3}')"
    [ "$row" = "${f%.yml} verdict" ] || { echo "$1: $f reads \"$row\", not its verdict alone" >&2; return 1; }
    row="$(bash "$2" --want | awk -F'|' -v w="$f" '$1 == w {print $3}')"
    [ "$row" = "${f%.yml} verdict" ] || { echo "$2: $f reads \"$row\", not its verdict alone" >&2; return 1; }
  done
}
check "suite verdicts: lem-green and ci-full-green.sh read each suite of main's by its verdict" \
  sv_tables_ok deploy/bin/lem-green scripts/ci-full-green.sh
SVT=/tmp/sv-tables
svtplant() { # which (1 lem-green, 2 ci-full-green.sh), sed script: the table check fails on the planted copy
  local f=(deploy/bin/lem-green scripts/ci-full-green.sh) i="$(($1 - 1))"
  rm -rf "$SVT" && mkdir -p "$SVT" && sed "$2" "${f[$i]}" >"$SVT/x" && ! cmp -s "${f[$i]}" "$SVT/x" || return 1
  f[i]="$SVT/x"
  ! sv_tables_ok "${f[@]}" 2>/dev/null
}
check "suite verdicts guard: lem-green reading go.yml's shards fails" \
  svtplant 1 's/^go\.yml|go|go verdict$/go.yml|go|go;go (harness tests)/'
check "suite verdicts guard: ci-full-green.sh reading a shard beside bundle.yml's verdict fails" \
  svtplant 2 's/^bundle\.yml|bundle|bundle verdict$/bundle.yml|bundle|bundle verdict;bundle (part 1)/'

# The hosts name no shard, so the jobs each suite runs are pinned here:
# a job, lane or shard added or dropped fails until this list changes with
# it. Each `k/N` set in the names is whole, 1 to N.
SV_PINNED='go.yml|go;go (harness tests);go -race (control plane, protocol);go -race (engine, installer);go -race (terminal holder, screen);go verdict;reuse
e2e.yml|e2e (chromium:1/6);e2e (chromium:2/6);e2e (chromium:3/6);e2e (chromium:4/6);e2e (chromium:5/6);e2e (chromium:6/6);e2e (cut);e2e (firefox:1/3 webkit:1/3);e2e (firefox:2/3 webkit:2/3);e2e (firefox:3/3 webkit:3/3);e2e (lock:1/3);e2e (lock:2/3);e2e (lock:3/3);e2e (probe:1/4);e2e (probe:2/4);e2e (probe:3/4 probe:4/4);e2e (samesite:1/3);e2e (samesite:2/3 allowance);e2e (samesite:3/3);e2e full size (chromium);e2e full size (firefox webkit);e2e full size (probe samesite);e2e verdict;reuse
runtime-e2e.yml|reuse;runtime-e2e (chromium 1/5);runtime-e2e (chromium 2/5);runtime-e2e (chromium 3/5);runtime-e2e (chromium 4/5);runtime-e2e (chromium 5/5);runtime-e2e (firefox 1/4);runtime-e2e (firefox 2/4);runtime-e2e (firefox 3/4);runtime-e2e (firefox 4/4);runtime-e2e verdict;runtime-e2e (webkit 1/6);runtime-e2e (webkit 2/6);runtime-e2e (webkit 3/6);runtime-e2e (webkit 4/6);runtime-e2e (webkit 5/6);runtime-e2e (webkit 6/6)
bundle.yml|bundle (part 1);bundle (part 2);bundle (part 3);bundle (part 4);bundle (part 5);bundle verdict;reuse
installer.yml|installer (debian12, ubuntu2204, alma9);installer verdict;release pipeline;reuse
macos.yml|darwin unit tests (macos-15 arm64);reuse
macos-installer.yml|curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify'"'"'s steps);install, both LaunchAgents, uninstall (macos-15 arm64);macos-installer verdict;reuse;test releases with the darwin tarball (ubuntu)'
sv_expand() { # workflow file: every job's name as main's push run expands it, one a line, sorted; UNREADABLE for a matrix this cannot read
  awk '
    function flush(   i, k, n, m, cur, nxt, v, nv, j) {
      if (id == "") return
      if (nm == "") nm = id
      n = 1; cur[1] = nm
      for (k = 1; k <= nk; k++) {
        m = 0; nv = split(vals[k], v, "\034")
        if (nv == 0) {print "UNREADABLE"; return}
        for (i = 1; i <= n; i++) for (j = 1; j <= nv; j++) {s = cur[i]; gsub("\\$\\{\\{ matrix\\." keys[k] " \\}\\}", v[j], s); nxt[++m] = s}
        n = m; for (i = 1; i <= n; i++) cur[i] = nxt[i]
      }
      for (i = 1; i <= n; i++) print (index(cur[i], "${{") ? "UNREADABLE" : cur[i])
    }
    /^jobs:$/ {j = 1; next}
    !j {next}
    /^[^ #]/ {flush(); id = ""; j = 0; next}
    /^  [A-Za-z0-9_-]+:$/ {flush(); id = substr($0, 3, length($0) - 3); nm = ""; nk = 0; mx = 0; next}
    /^    name: / {nm = substr($0, 11); next}
    /^      matrix:$/ {mx = 1; next}
    mx && /^ *#/ {next}
    mx && /^        [a-z_]+: \[.*\]$/ {
      k = $0; sub(/^ +/, "", k); sub(/:.*/, "", k); v = $0; sub(/^[^[]*\[/, "", v); sub(/\]$/, "", v); gsub(/, */, "\034", v)
      keys[++nk] = k; vals[nk] = v; next}
    mx && /^        exclude: \$\{\{ .* \}\}$/ {next}
    mx && /^        (include|exclude):/ {print "UNREADABLE"; next}
    mx && /^        [a-z_]+:$/ {k = $0; sub(/^ +/, "", k); sub(/:$/, "", k); keys[++nk] = k; vals[nk] = ""; next}
    mx && /^          - / {v = substr($0, 13); gsub(/^"|"$/, "", v); vals[nk] = (vals[nk] == "" ? v : vals[nk] "\034" v); next}
    mx && /^        / {print "UNREADABLE"; next}
    mx && !/^        / {mx = 0}
    END {flush()}' "$1" | sort
}
# Each matrix exclude expression, as written (sv_expand reads main's push
# run as excluding nothing).
SV_EXCLUDES="$(cat <<'EXCLUDES'
e2e.yml|exclude: ${{ fromJSON(inputs.tier == 'fast' && '[{"lanes":"probe:1/4"},{"lanes":"probe:2/4"},{"lanes":"probe:3/4 probe:4/4"},{"lanes":"samesite:1/3"},{"lanes":"samesite:2/3 allowance"},{"lanes":"samesite:3/3"},{"lanes":"cut"},{"lanes":"lock:1/3"},{"lanes":"lock:2/3"},{"lanes":"lock:3/3"},{"lanes":"firefox:1/3 webkit:1/3"},{"lanes":"firefox:2/3 webkit:2/3"},{"lanes":"firefox:3/3 webkit:3/3"}]' || (github.event_name == 'pull_request' || github.event_name == 'merge_group') && !inputs.all_engines && '[{"lanes":"firefox:1/3 webkit:1/3"},{"lanes":"firefox:2/3 webkit:2/3"},{"lanes":"firefox:3/3 webkit:3/3"}]' || '[]') }}
runtime-e2e.yml|exclude: ${{ fromJSON((github.event_name == 'pull_request' || github.event_name == 'merge_group') && '[{"part":"chromium 1/5"},{"part":"chromium 2/5"},{"part":"chromium 3/5"},{"part":"chromium 4/5"},{"part":"chromium 5/5"}]' || '[]') }}
EXCLUDES
)"
sv_pinned_ok() { # the workflows directory
  local wf want got
  while IFS='|' read -r wf want; do
    got="$(sv_expand "$1/$wf")"
    [ "$got" = "$(tr ';' '\n' <<<"$want" | sort)" ] || { echo "$wf: its jobs are not the pinned list" >&2; return 1; }
    # Every k/N set whole: for each prefix and N, k runs 1 to N.
    { grep -oE '[a-z]+[: ][0-9]+/[0-9]+' <<<"$got" || true; } | sed -E 's/[: ]/ /; s#/# #' | sort -u |
      awk '{n[$1 " " $3]++; if ($2 < 1 || $2 > $3) bad = 1} END {for (k in n) {split(k, a, " "); if (n[k] != a[2]) bad = 1}; exit bad}' ||
      { echo "$wf: a shard set is not whole" >&2; return 1; }
  done <<<"$SV_PINNED"
  [ "$(cut -d'|' -f1 <<<"$SV_PINNED" | sort | tr '\n' ' ')" = "$(tr ' ' '\n' <<<"$SV_FILES macos.yml" | sort | tr '\n' ' ')" ] || return 1
  while IFS='|' read -r wf want; do
    [ "$(grep -E '^ *exclude:' "$1/$wf" | sed 's/^ *//')" = "$(awk -v w="$wf" 'index($0, w "|") == 1 {print substr($0, length(w) + 2)}' <<<"$SV_EXCLUDES")" ] ||
      { echo "$wf: its matrix exclude is not the pinned one" >&2; return 1; }
  done <<<"$SV_PINNED"
}
check "suite verdicts: each suite workflow's jobs are the pinned list, every shard set whole" sv_pinned_ok .github/workflows
# A job is green when its test step is skipped, so each condition on a step is
# pinned here, by the step's name.
SV_STEP_IFS="$(cat <<'IFS_PINNED'
Build|${{ !cancelled() && steps.live.outcome != 'failure' }}
Build|'!cancelled()'
Checkout|needs.reuse.outputs.proven == 'true'
Dashboard rules (scripts/check-rules.mjs)|${{ !cancelled() && steps.live.outcome != 'failure' }}
Dashboard rules (scripts/check-rules.mjs)|'!cancelled()'
Each entry's pull request run tested this base (scripts/queue-entries.sh)|github.event_name == 'merge_group'
Failed runs to the job summary|${{ failure() && steps.live.outcome != 'failure' }}
Format (prettier --check)|${{ !cancelled() && steps.live.outcome != 'failure' }}
Format (prettier --check)|'!cancelled()'
Lint (eslint)|${{ !cancelled() && steps.live.outcome != 'failure' }}
Lint (eslint)|'!cancelled()'
No queue commit's message skips main's CI (scripts/check-pr-title.sh)|github.event_name == 'merge_group'
Quarantined tests to the job summary|${{ always() && steps.live.outcome != 'failure' }}
Record the tree under test|github.event_name == 'pull_request' || github.event_name == 'merge_group'
Retried tests to the job summary|${{ always() && needs.reuse.outputs.proven == 'true' && steps.live.outcome != 'failure' }}
Retried tests to the job summary|${{ always() && steps.live.outcome != 'failure' }}
Run the full-size tests (scripts/e2e.sh, these lanes)|needs.reuse.outputs.proven == 'true'
Teardown leaves nothing (scripts/e2e-teardown-test.sh)|matrix.lanes == 'samesite:2/3 allowance'
Tests (vitest)|${{ !cancelled() && steps.live.outcome != 'failure' }}
Tests (vitest)|'!cancelled()'
The clean script's guards (scripts/e2e-clean-test.sh)|matrix.lanes == 'samesite:2/3 allowance'
The full-ci label is on|steps.now.outputs.full_label == 'true'
The full-ci label, the title and the base, as they are now (scripts/pr-now.sh)|github.event_name == 'pull_request'
The lanes of this run ran at the full size|needs.reuse.outputs.proven != 'true'
The page does what it did (scripts/lock-same.sh)|${{ !cancelled() && steps.live.outcome != 'failure' }}
The tree under test|github.event_name == 'pull_request' || github.event_name == 'merge_group'
This queue group is still live|github.event_name == 'merge_group'
Type check (tsc --build --noEmit)|${{ !cancelled() && steps.live.outcome != 'failure' }}
Type check (tsc --build --noEmit)|'!cancelled()'
Upload logs and Playwright traces|${{ failure() && steps.live.outcome != 'failure' }}
Upload logs|${{ always() && steps.live.outcome != 'failure' }}
Upload logs|${{ failure() && needs.reuse.outputs.proven == 'true' && steps.live.outcome != 'failure' }}
Upload logs|${{ failure() && steps.live.outcome != 'failure' }}
Upload the pictures of Lock's screens|${{ !cancelled() && startsWith(matrix.lanes, 'lock:') && steps.live.outcome != 'failure' }}
Upload the quarantined tests' record|${{ always() && steps.live.outcome != 'failure' }}
Upload the retried tests' first attempts|${{ always() && needs.reuse.outputs.proven == 'true' && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' first attempts|${{ always() && needs.plan.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' first attempts|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' record|${{ always() && needs.plan.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' record|${{ always() && needs.reuse.outputs.proven == 'true' && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' record|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload what passed only on its retry|${{ always() && needs.plan.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload what passed only on its retry|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
What a pass only on retry does (scripts/retried-pass.sh)|needs.reuse.outputs.proven == 'true'
launchd state and logs|${{ always() && steps.live.outcome != 'failure' }}
IFS_PINNED
)"
sv_step_ifs() { # workflow files: "name (or what it uses or runs)|condition" of each step that has one
  awk '
    function out() { if (c != "") print n "|" c; n = ""; c = "" }
    FNR == 1 {out(); s = 0}
    /^    steps:$/ {out(); s = 1; next}
    s && /^( |  |    )?[^ #]/ {out(); s = 0}
    !s {next}
    /^      - / {out(); $0 = "        " substr($0, 9)}
    /^        name: / {n = substr($0, 15)}
    /^        (uses|run): / && n == "" {n = substr($0, 9)}
    /^        if: / {c = substr($0, 13)}
    END {out()}' "$@" | sort -u
}
sv_step_ifs_ok() ( # the workflows directory
  cd "$1" && f="$SV_FILES macos.yml dashboard.yml burn-in.yml gate.yml" || exit 1
  # Each `if:` at a step's depth is one that was read.
  # shellcheck disable=SC2086
  [ "$(sv_step_ifs $f)" = "$(sort -u <<<"$SV_STEP_IFS")" ] && [ "$(cat $f | grep -cE '^ {6}(- |  )("if"|'"'if'"'|if) *:')" = "$(cat $f | grep -cE '^ {6}(- |  )if: ')" ]
)
check "suite verdicts: the steps with a condition are the pinned ones" sv_step_ifs_ok .github/workflows
svifplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! sv_step_ifs_ok "$SVD"
}
for f in go e2e runtime-e2e bundle installer macos-installer macos; do
  check "suite verdicts guard: $f.yml's test steps switched off fail" svifplant $f.yml 's/^        run: /        if: false\n&/'
done
check "suite verdicts guard: a condition written on a step's first line fails" \
  svifplant e2e.yml '0,/^      - name: Run the end-to-end harness.*/s//      - if: failure()\n        name: Run it/'
sv_gate_runtime_ok() { # gate.yml, ci-reuse.sh
  local want
  want="$(sv_expand "$1" | grep '^runtime (chromium ')"
  [ -n "$want" ] && ! grep -q UNREADABLE <<<"$(sv_expand "$1")" && [ "$(sv_reuse_jobs "$2" runtime | grep -v ' / ')" = "$want" ]
}
check "suite verdicts: ci-reuse.sh reads every runtime shard gate.yml runs, and no other" sv_gate_runtime_ok .github/workflows/gate.yml scripts/ci-reuse.sh
sed 's/^        shard: \[1, 2, 3, 4, 5, 6, 7, 8\]$/        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9]/; s#^    name: runtime (chromium ${{ matrix.shard }}/8)$#    name: runtime (chromium ${{ matrix.shard }}/9)#' .github/workflows/gate.yml >/tmp/sv-gate.yml
sv_gate_plant() { ! cmp -s .github/workflows/gate.yml /tmp/sv-gate.yml && ! sv_gate_runtime_ok /tmp/sv-gate.yml scripts/ci-reuse.sh; }
check "suite verdicts guard: a runtime shard added to gate.yml and not to ci-reuse.sh fails" sv_gate_plant
svpplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! sv_pinned_ok "$SVD" 2>/dev/null
}
check "suite verdicts guard: a runtime-e2e shard dropped fails" svpplant runtime-e2e.yml '/^          - "webkit 6\/6"$/d'
check "suite verdicts guard: a runtime-e2e shard renumbered fails" svpplant runtime-e2e.yml 's/^          - "firefox 4\/4"$/          - "firefox 4\/5"/'
check "suite verdicts guard: an e2e lane dropped fails" svpplant e2e.yml '/^          - "cut"$/d'
check "suite verdicts guard: go (harness tests) removed from go.yml fails" \
  svpplant go.yml '/^  go-harness:$/,/^  verdict:$/{/^  verdict:$/!d}; s/^    needs: \[reuse, go, go-race-cp, go-race-engine, go-race-holder, go-harness\]$/    needs: [reuse, go, go-race-cp, go-race-engine, go-race-holder]/'
check "suite verdicts guard: the installer's job gone fails" svpplant installer.yml 's/^    name: installer (debian12, ubuntu2204, alma9)$/    name: installer (debian12)/'
check "suite verdicts guard: runtime-e2e.yml's exclude rewritten to drop a shard on main fails" \
  svpplant runtime-e2e.yml "s/ || '\[\]') }}\$/ || '[{\"part\":\"webkit 6\/6\"}]') }}/"
check "suite verdicts guard: an exclude expression in bundle.yml, pinned nowhere, fails" \
  svpplant bundle.yml "s/^        part: \[1, 2, 3, 4, 5\]\$/        part: [1, 2, 3, 4, 5]\n        exclude: \${{ fromJSON('[]') }}/"

RT_PART="$(grep -o 'run=(node lib/deal.mjs "$((RT_SPLIT [^"]*"' scripts/runtime-e2e.sh)"
sv_rt_cover() { # split; stdin: "<engine> i/n" a job: each engine's parts of the deal, every one once
  local e s i k="$1" shard_i shard_n RT_SPLIT run
  while read -r e s; do
    shard_i="${s%/*}" shard_n="${s#*/}" RT_SPLIT="$k"
    for ((i = 1; i <= k; i++)); do eval "$RT_PART)"; echo "$e ${run[2]}"; done
  done | awk '{split($2, p, "/"); if ($1 in n && n[$1] != p[2]) bad = 1; n[$1] = p[2]; c[$1 " " p[1]]++; t[$1]++; if (p[1] < 1 || p[1] > p[2]) bad = 1}
    END {for (e in t) {if (t[e] != n[e]) bad = 1; for (i = 1; i <= n[e]; i++) if (c[e " " i] != 1) bad = 1}; exit bad}'
}
sv_rt_jobs() { sv_expand "$1" | sed -nE 's/^runtime(-e2e)? \((chromium|firefox|webkit) ([0-9]+\/[0-9]+)\)$/\2 \3/p'; }
sv_rt_split() { sed -nE 's/^          RT_SPLIT: "([0-9]+)"$/\1/p' "$1" | sort -u; }
sv_rt_ok() { # workflow file
  local k
  k="$(sv_rt_split "$1")"
  [ -n "$RT_PART" ] && [[ "$k" =~ ^[1-9]$ ]] && [ -n "$(sv_rt_jobs "$1")" ] && sv_rt_jobs "$1" | sv_rt_cover "$k"
}
check "suite verdicts: gate.yml's runtime shards run each Chromium test once" sv_rt_ok .github/workflows/gate.yml
check "suite verdicts: runtime-e2e.yml's shards run each test once on each engine" sv_rt_ok .github/workflows/runtime-e2e.yml
sv_rt_bad() { ! printf '%s\n' "$@" | sv_rt_cover 2; }
check "suite verdicts guard: an engine's shard missing fails the cover" sv_rt_bad "webkit 1/3" "webkit 2/3"
check "suite verdicts guard: an engine's shard twice fails the cover" sv_rt_bad "webkit 1/2" "webkit 2/2" "webkit 2/2"
check "suite verdicts guard: two counts for one engine fail the cover" sv_rt_bad "webkit 1/2" "webkit 2/3" "webkit 3/3"

sv_bundle_ok() { # bundle-test.sh, bundle.yml
  local labels accepted jobs
  grep -qxF 'part() { [ "$PART" = all ] || [ "$PART" = "$1" ]; }' "$1" || return 1
  labels="$(awk '/^# ==== parts 1 and 3/ {on = 1; next} !on {next} /^say "done"$/ {done = 1; exit}
    /^if part [0-9]+; then$/ {if (cur != "") bad = 1; cur = $3; sub(/;$/, "", cur); print cur; next}
    /^fi # part [0-9]+$/ {if ($4 != cur) bad = 1; cur = ""; next}
    cur == "" && !/^$/ && !/^#/ && !/^  / && !/^}$/ && !/^[A-Za-z_][A-Za-z0-9_]*\(\) \{/ && !/^[A-Z_][A-Z0-9_]*=[^ ]*$/ {bad = 1}
    END {if (!on || !done || cur != "") bad = 1; exit bad}' "$1" | sort -nu)" || return 1
  accepted="$(sed -nE 's/^  all \| ([0-9 |]+)\) ;;$/\1/p' "$1" | tr -d ' ' | tr '|' '\n' | sort -nu)"
  jobs="$(sed -nE 's/^        part: \[(.*)\]$/\1/p' "$2" | tr -d ' ' | tr ',' '\n' | sort -nu)"
  [ -n "$labels" ] && [ "$labels" = "$accepted" ] && [ "$labels" = "$jobs" ] && [ "$labels" = "$(seq 1 "$(wc -l <<<"$labels")")" ]
}
check "suite verdicts: bundle.yml's parts run every check of bundle-test.sh once" sv_bundle_ok scripts/bundle-test.sh .github/workflows/bundle.yml
SVB=/tmp/sv-bundle
sv_bplant() { # which (1 bundle-test.sh, 2 bundle.yml), sed script
  local f=(scripts/bundle-test.sh .github/workflows/bundle.yml) i="$(($1 - 1))"
  mkdir -p "$SVB" && sed "$2" "${f[$i]}" >"$SVB/x" && ! cmp -s "${f[$i]}" "$SVB/x" || return 1
  f[i]="$SVB/x"
  ! sv_bundle_ok "${f[@]}"
}
check "suite verdicts guard: a part bundle.yml does not run fails" sv_bplant 2 's/^        part: \[1, 2, 3, 4, 5\]$/        part: [1, 2, 3, 4]/'
check "suite verdicts guard: a block of a part bundle-test.sh does not accept fails" sv_bplant 1 's/^if part 5; then$/if part 6; then/; s/^fi # part 5$/fi # part 6/'
check "suite verdicts guard: a check outside every part fails" sv_bplant 1 's/^fi # part 5$/fi # part 5\nplant "x" "y" "z" p_x r_x c_x/'
check "suite verdicts guard: a part's block closed as another's fails" sv_bplant 1 's/^fi # part 3$/fi # part 1/'
