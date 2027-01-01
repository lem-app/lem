#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Each suite workflow ends in one verdict job, for a run of the workflow itself:
# called by gate.yml or full.yml it takes no runner, and the caller gets how
# every job ended instead. It needs every other job, runs whatever they did but
# not in a cancelled run, holds no permission, and runs the same step: green
# only when every job passed.
SV_FILES="go.yml e2e.yml runtime-e2e.yml bundle.yml installer.yml macos-installer.yml"
SV_STEP='      - name: Every job passed'
sv_jobs() { sed -n '/^jobs:$/,$p' "$1" | sed -nE 's/^  ([A-Za-z0-9_-]+):$/\1/p'; }
sv_block() { sed -n '/^jobs:$/,$p' "$1" | sed -n '/^  verdict:$/,/^  [A-Za-z0-9_-]*:$/p' | sed '1!{/^  [A-Za-z0-9_-]*:$/d}'; }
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
    [ "$(grep -c '^      - ' <<<"$b")" = 2 ] && grep -qxF "$SV_STEP" <<<"$b" || { echo "$f: not the verdict's step" >&2; return 1; }
    script="$(sed -n "/^$SV_STEP\$/,\$p" <<<"$b")"
    [ -n "$first" ] || first="$script"
    [ "$script" = "$first" ] || { echo "$f: its verdict step differs from ${SV_FILES%% *}'s" >&2; return 1; }
  done
  # GitHub calls a job allowed to fail a success, to a verdict and a caller alike.
  ! (cd "$d" && grep -nE '^[^#]*continue-on-error' $SV_FILES macos.yml dashboard.yml lock-net.yml burn-in.yml ci.yml gate.yml full.yml) >&2 || return 1
  # macos.yml needs none: one job, no matrix, its name already stable.
  [ "$(sv_jobs "$d/macos.yml" | tr '\n' ' ')" = "darwin " ] && ! grep -q '^    strategy:' "$d/macos.yml" ||
    { echo "macos.yml: more than its one job: give it a verdict" >&2; return 1; }
}
check "suite verdicts: one per suite workflow, in its own runs alone, no permissions, needing every other job" verdicts_ok .github/workflows
SVD=/tmp/sv
svplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! verdicts_ok "$SVD" 2>/dev/null
}
check "suite verdicts guard: a job missing from go.yml's verdict's needs fails" svplant go.yml 's/^    needs: \[go, go-race-cp, go-race-engine, go-race-holder, go-harness\]$/    needs: [go, go-race-cp, go-race-holder, go-harness]/'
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
check "suite verdicts guard: one workflow's verdict step changed fails" svplant macos-installer.yml '/^  verdict:$/,$s/= success \]/!= failure ]/'
sv_all_if() { # the same condition on every verdict's step: they still agree with each other
  local f
  rm -rf /tmp/sv && cp -r .github/workflows /tmp/sv
  for f in $SV_FILES; do sed -i "/^  verdict:\$/,\$s/^\(      - name: Every job passed\)\$/\1\n        $1/" "/tmp/sv/$f"; done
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
sv_plan() { bash scripts/ci-paths.sh "$@" | jq -Rnc '[inputs | capture("^(?<k>[a-z0-9_]+)=(?<v>.*)$")] | map({(.k): .v}) | add'; }
sv_ends() { sv_jobs ".github/workflows/$1" | grep -vx verdict | sed "s/\$/=success/" | paste -sd' '; }
sv_gate_needs() { # everything planned and green, on a pull request
  local j o='{}'
  for j in $SVG_JOBS; do o="$(jq -c --arg j "$j" '.[$j] = {result: "success", outputs: {}}' <<<"$o")"; done
  for j in $SVG_SUITES; do o="$(jq -c --arg j "${j%%:*}" --arg r "$(sv_ends "${j#*:}")" '.[$j].outputs.jobs = $r' <<<"$o")"; done
  jq -c --argjson p "$(sv_plan --all)" '.static.outputs = $p | .static.outputs.burn_in = "[\"burn-in plan\"]" | .build.result = "skipped"' <<<"$o"
}
SVG_NEEDS="$(sv_gate_needs)"
SVG_QUEUE="$(jq -c 'map_values({result: "skipped", outputs: {}}) + {static: .static, build: {result: "success", outputs: {}}}' <<<"$SVG_NEEDS")"
SVG_DRAFT="$(sv_plan --draft --all | jq -r '"(.static.outputs = \(tojson)) as $d | $d | reduce ($d.static.outputs | to_entries[] | select(.value == \"[]\") | .key | gsub(\"_\"; \"-\")) as $j (.; .[$j] = {result: \"skipped\", outputs: {}})"')"
sv_gate() { # the step's script, a jq edit of the needs, [event], [the needs]
  NEEDS="$(jq -c "$2" <<<"${4:-$SVG_NEEDS}")" EVENT="${3:-pull_request}" PATH=/usr/bin:/bin bash -eo pipefail "$1" >/tmp/sv-said 2>&1
}
sv_red() { ! sv_gate "$1" "${@:3}" || { echo "gate green with $2" >&2; return 1; }; }
sv_gate_suite() { # the step's script, call:file: red on every way this suite can end but green
  local j="${2%%:*}" f="${2#*:}" r id first=1 n=0 ways each=(skipped failure cancelled timed_out "")
  # The call's own result stands beside its jobs', never replaced by them.
  for r in failure cancelled skipped; do sv_red "$1" "the call $j $r" ".[\"$j\"].result = \"$r\"" || return 1; done
  # Its first job each way it can end, the others one way in turn.
  for id in $(sv_jobs ".github/workflows/$f" | grep -vx verdict); do
    if [ "$first" = 1 ]; then ways=("${each[@]}"); first=0; else ways=("${each[n++ % 5]}"); fi
    for r in "${ways[@]}"; do
      sv_red "$1" "$id of $j '$r'" ".[\"$j\"].outputs.jobs |= sub(\"(?<a>^| )$id=[a-z]+\"; .a + \"$id=$r\")" || return 1
    done
    sv_red "$1" "$j not telling of $id" ".[\"$j\"].outputs.jobs |= (split(\" \") | map(select(startswith(\"$id=\") | not)) | join(\" \"))" || return 1
  done
  # What a caller may be left with of a call that did not end well.
  for r in '{}' '{jobs: ""}' '{jobs: null}'; do sv_red "$1" "$j telling $r" ".[\"$j\"].outputs = $r" || return 1; done
  sv_red "$1" "no word of $j" "del(.[\"$j\"])"
}
sv_gate_ok() ( # the step's script; a shell of its own, whose children are the suites below alone
  local e j k pids=()
  [ "$(wc -w <<<"$SVG_SUITES")" = 6 ] || return 1
  sv_gate "$1" . && sv_gate "$1" . merge_group "$SVG_QUEUE" || { echo "gate red with everything green" >&2; cat /tmp/sv-said >&2; return 1; }
  # A suite the plan did not ask for has no jobs to tell of; one that ran is red.
  sv_gate "$1" '.bundle = {result: "skipped", outputs: {}} | .static.outputs.bundle = "[]"' || { echo "gate red on a suite not planned" >&2; return 1; }
  sv_red "$1" "a suite that ran unplanned" '.static.outputs.bundle = "[]"' || return 1
  # Of Go's jobs, those asked for and no other.
  sv_gate "$1" '.static.outputs.go = "[\"go\"]" | .go.outputs.jobs = "go=success go-race-cp=skipped go-race-engine=skipped go-race-holder=skipped go-harness=skipped"' || { echo "gate red on Go alone" >&2; return 1; }
  sv_red "$1" "a race pass asked for and skipped" '.static.outputs.go = "[\"go\",\"go -race (engine, installer)\"]" | .go.outputs.jobs = "go=success go-race-cp=skipped go-race-engine=skipped go-race-holder=skipped go-harness=skipped"' || return 1
  # The plan itself, whole.
  sv_red "$1" "static red" '.static.result = "failure"' || return 1
  sv_red "$1" "no plan_ok" 'del(.static.outputs.plan_ok)' || return 1
  # A draft's part: green on what it asked for, in a pull request's run alone.
  sv_gate "$1" "$SVG_DRAFT" || { echo "gate red on a draft's quick set" >&2; return 1; }
  sv_red "$1" "a draft's lane it did not ask for" "$SVG_DRAFT | .bundle = {result: \"success\", outputs: {}}" || return 1
  sv_red "$1" "a queue run of a draft's part" '.static.outputs.quick = "true"' merge_group "$SVG_QUEUE" || return 1
  sv_red "$1" "no word on whether it is a draft's part" 'del(.static.outputs.quick)' || return 1
  for j in dashboard macos burn-in; do sv_red "$1" "$j failed" ".[\"$j\"].result = \"failure\"" || return 1; done
  for j in dashboard lock-net go runtime e2e bundle installer macos macos-installer burn-in; do
    k="${j//-/_}"
    sv_red "$1" "$j skipped and the plan without its word" "del(.static.outputs.$k) | .[\"$j\"] = {result: \"skipped\", outputs: {}}" || return 1
    sv_red "$1" "$j skipped and a word that is no list" ".static.outputs.$k = \"false\" | .[\"$j\"] = {result: \"skipped\", outputs: {}}" || return 1
    # A queue run holds none of the suites.
    sv_red "$1" "$j run in the queue" ".[\"$j\"].result = \"success\"" merge_group "$SVG_QUEUE" || return 1
  done
  # The queue's build is asked for, and its alone.
  for e in failure cancelled skipped; do sv_red "$1" "the queue's build $e" ".build.result = \"$e\"" merge_group "$SVG_QUEUE" || return 1; done
  sv_gate "$1" '.static.outputs.build = "false" | .build.result = "skipped"' merge_group "$SVG_QUEUE" || { echo "gate red on a queue entry with nothing to build" >&2; return 1; }
  sv_red "$1" "no word on the build" 'del(.static.outputs.build) | .build.result = "skipped"' merge_group "$SVG_QUEUE" || return 1
  sv_red "$1" "an event it does not know" . workflow_dispatch || return 1
  for e in $SVG_SUITES; do sv_gate_suite "$1" "$e" & pids+=("$!"); done
  # One suite wrong is the answer: the others need not finish.
  for e in "${pids[@]}"; do wait -n || { kill "${pids[@]}" 2>/dev/null; wait; return 1; }; done
)
check "suite results: gate.yml is green only on each suite's call and every one of its jobs green" sv_gate_ok "$SVG"
sv_gate_unread() { # the step's script: red on needs it cannot read, or can read a part of
  local n
  for n in '' '{' '[]' "${SVG_NEEDS%\}}"; do
    ! NEEDS="$n" EVENT=pull_request PATH=/usr/bin:/bin bash -eo pipefail "$1" >/dev/null 2>&1 || { echo "gate green on: ${n:0:40}" >&2; return 1; }
  done
}
check "suite results: a gate that cannot read what it is given is red" sv_gate_unread "$SVG"
svgmut() { # sed script, [a job that calls a suite]: caught by that suite's cases alone, else by any
  sed "$1" "$SVG" >/tmp/sv-gmut.sh && ! cmp -s "$SVG" /tmp/sv-gmut.sh || return 1
  if [ -z "${2:-}" ]; then ! sv_gate_ok /tmp/sv-gmut.sh 2>/dev/null; return; fi
  [[ " $SVG_SUITES" =~ \ ($2:[a-z0-9-]+\.yml)\  ]] && ! sv_gate_suite /tmp/sv-gmut.sh "${BASH_REMATCH[1]}" 2>/dev/null
}
check "suite results: a gate that takes a job ended any way fails" svgmut 's/^    \[ "\${r#\*=}" = "\$want" \] || .*/    :/' installer
check "suite results: a gate that takes a list that lacks a job fails" svgmut 's/^  \[ "\$(for r in \$jobs; .*/  :/' installer
check "suite results: a gate that knows one job fewer of a suite than it has fails" svgmut 's/ go-race-holder go-harness"/ go-harness"/'
check "suite results: a gate that reads the jobs and not the call's own result fails" svgmut 's/^  \[ "\$got" = "\$want" \] || no .*/  :/' go
check "suite results: a gate that does not hold the plan to a list fails" svgmut 's/|| { no "plan output .*/|| continue/'
check "suite results: a gate that leaves one suite out fails" svgmut 's/^for j in dashboard lock-net go runtime e2e bundle /for j in dashboard lock-net go runtime bundle /'
check "suite results: a gate that lets a skipped race pass by fails" svgmut 's/ || want=skipped$/ || continue/;s/^    \[ "\${r#\*=}" = "\$want" \]/      [[ "${r#*=}" = "$want" || "${r#*=}" = skipped ]]/'
check "suite results: a gate that does not ask for the queue's build fails" svgmut 's/^  merge_group:true) want=success ;;/  merge_group:true) want="$(result build)" ;;/'
check "suite results: a gate that takes a draft's part in the queue fails" svgmut 's/^  \*) no "static: quick=.*/  *) ;;/'
check "suite results: a gate that takes a red plan fails" svgmut 's/^\[ "\$(result static)" = success \] || .*/:/'
check "suite results: a gate that takes a plan cut short fails" svgmut 's/^\[ "\$(out plan_ok)" = true \] || .*/:/'
check "suite results: the gate is told the event as it is" grep -qxF '          EVENT: ${{ github.event_name }}' <(sed -n '/^  gate:$/,$p' .github/workflows/gate.yml)

# The verdict's step, on how its jobs ended.
SVS=/tmp/sv-step.sh
awk -v s="$SV_STEP" '$0 == s {p = 1; next} p && /^        run: \|$/ {r = 1; next} r && /^          / {sub(/^          /, ""); print; next} r {p = r = 0}' .github/workflows/go.yml >"$SVS"
sv_logic_ok() { # the step's script
  local c
  RESULTS="success success" bash -eo pipefail "$1" >/dev/null 2>&1 || return 1
  for c in "success failure" "cancelled success" "success skipped" "skipped skipped" "failure"; do
    ! RESULTS="$c" bash -eo pipefail "$1" >/dev/null 2>&1 || { echo "verdict green on: $c" >&2; return 1; }
  done
}
check "suite verdicts: the step is green when every job passed, red on a failed, cancelled or skipped one" sv_logic_ok "$SVS"
sed 's/= success \]/!= failure ]/' "$SVS" >/tmp/sv-mut.sh
check "suite verdicts: a step that takes a skip for a pass fails" not sv_logic_ok /tmp/sv-mut.sh

# The table (scripts/ci-table.txt) names every job as GitHub does, and it is
# what full.yml's verdict and a release hold a run to: so its names are the
# workflows' own, each `k/N` set whole, 1 to N.
sv_expand() { # workflow file: every job's name as a run of all of it expands it, one a line, sorted; UNREADABLE for a matrix this cannot read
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
    # A list the caller may give: with none, the one written out here.
    mx && /^        [a-z_]+: \$\{\{ fromJSON\(inputs\.[a-z_]+ \|\| \047\[.*\]\047\) \}\}$/ {
      k = $0; sub(/^ +/, "", k); sub(/:.*/, "", k); v = $0; sub(/^[^\047]*\047\["/, "", v); sub(/"\]\047\) \}\}$/, "", v); gsub(/", *"/, "\034", v)
      keys[++nk] = k; vals[nk] = v; next}
    mx && /^        (include|exclude):/ {print "UNREADABLE"; next}
    mx && /^        [a-z_]+:$/ {k = $0; sub(/^ +/, "", k); sub(/:$/, "", k); keys[++nk] = k; vals[nk] = ""; next}
    mx && /^          - / {v = substr($0, 13); gsub(/^"|"$/, "", v); vals[nk] = (vals[nk] == "" ? v : vals[nk] "\034" v); next}
    mx && /^        / {print "UNREADABLE"; next}
    mx && !/^        / {mx = 0}
    END {flush()}' "$1" | sort
}
sv_table() { sed -nE 's/^job (both|main|pull) +[^ ]+ +(.*)$/\1 \2/p' "$1"; }
sv_calls() { sed -nE 's/^  ([a-z0-9-]+):$/\1/p; s/^    uses: \.\/\.github\/workflows\/(.*)$/ \1/p' "$1" | awk '/^ / {print id $0; next} {id = $0}'; }
sv_table_ok() { # the table, the workflows' directory
  local call wf got want n=0
  while read -r call wf; do
    got="$(sv_expand "$2/$wf" | grep -vE '^[a-z0-9-]+ verdict$')"
    ! grep -q UNREADABLE <<<"$got" || { echo "$wf: a matrix that cannot be read" >&2; return 1; }
    want="$(sv_table "$1" | sed -nE "s#^(both|main) $call / ##p" | sort)"
    [ -n "$want" ] && [ "$got" = "$want" ] || { echo "$call: the table's jobs are not those of $wf" >&2; return 1; }
    # Every k/N set whole: for each prefix and N, k runs 1 to N.
    { grep -oE '[a-z]+[: ][0-9]+/[0-9]+' <<<"$got" || true; } | sed -E 's/[: ]/ /; s#/# #' | sort -u |
      awk '{n[$1 " " $3]++; if ($2 < 1 || $2 > $3) bad = 1} END {for (k in n) {split(k, a, " "); if (n[k] != a[2]) bad = 1}; exit bad}' ||
      { echo "$wf: a shard set is not whole" >&2; return 1; }
    n=$((n + $(wc -l <<<"$got")))
  done < <(sv_calls "$2/full.yml")
  # full.yml's own verdict is the one job more.
  [ "$n" -gt 40 ] && [ "$(sv_table "$1" | grep -cE '^(both|main) ')" = $((n + 1)) ] || { echo "the table names a job no workflow has" >&2; return 1; }
}
# And all of them: the table and the workflows it names could shrink together, so
# what a full run holds is written here too, a shard's number left out.
SV_FULL='bundle / bundle (part)
dashboard / dashboard
e2e / e2e (allowance)
e2e / e2e (chromium)
e2e / e2e (cut)
e2e / e2e (firefox)
e2e / e2e (lock)
e2e / e2e (probe)
e2e / e2e (samesite)
e2e / e2e (webkit)
full verdict
go / go
go / go (harness tests)
go / go -race (control plane, protocol)
go / go -race (engine, installer)
go / go -race (terminal holder, screen)
installer / installer (debian12, ubuntu2204, alma9)
installer / release pipeline
lock-net / Lock (planted faults)
macos / darwin unit tests (macos-15 arm64)
macos-installer / curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify'"'"'s steps)
macos-installer / install, both LaunchAgents, uninstall (macos-15 arm64)
macos-installer / test releases with the darwin tarball (ubuntu)
runtime / runtime-e2e (chromium)
runtime / runtime-e2e (firefox)
runtime / runtime-e2e (webkit)
static / license-headers'
sv_full_ok() { # the table: every one of those, on main and before a merge; `pull` alone for two that only a change can have
  local only
  only="$(sed -nE 's/^job pull +([^ ]+) .*/\1/p' "$1" | grep -vxE 'smoke|burn-in')" || true
  [ -z "$only" ] || { echo "full.yml does not run $(paste -sd' ' <<<"$only")" >&2; return 1; }
  diff <(sort <<<"$SV_FULL") <(sv_table "$1" | sed -nE 's/^(both|main) //p' | awk '
    /^e2e \/ e2e \(/ {s = $0; sub(/^[^(]*\(/, "", s); sub(/\)$/, "", s); n = split(s, l, " "); for (i = 1; i <= n; i++) {sub(/:.*/, "", l[i]); print "e2e / e2e (" l[i] ")"}; next}
    {sub(/^runtime \/ runtime-e2e \([a-z]+ .*/, substr($0, 1, index($0, ")") - 1)); sub(/ [0-9]+(\/[0-9]+)?\)?$/, ")"); print}' | sort -u) >&2 ||
    { echo "the table's full run is not the one pinned" >&2; return 1; }
}
check "suite verdicts: a full run holds every suite there is" sv_full_ok scripts/ci-table.txt
sv_shrunk() { # suite, a part of its jobs' names: the plant, in the table and in its workflow, is caught
  sed "$1" scripts/ci-table.txt >/tmp/sv-table && ! cmp -s scripts/ci-table.txt /tmp/sv-table && ! sv_full_ok /tmp/sv-table 2>/dev/null
}
check "suite verdicts guard: Lock's lanes left to pull requests alone fail" sv_shrunk 's/^job both lock /job pull lock /'
check "suite verdicts guard: ... or gone from the table, whatever the workflow says" sv_shrunk '/^job both lock /d'
check "suite verdicts guard: the release pipeline's job gone fails" sv_shrunk '/ release pipeline$/d'
check "suite verdicts guard: an engine's shards gone fail" sv_shrunk '/(webkit [1-6]\/6)$/d'
check "suite verdicts guard: a lane that shares a runner gone fails" sv_shrunk 's/ webkit:[1-3]\/3)$/)/'
check "suite verdicts: the table's jobs are the workflows', every shard set whole" sv_table_ok scripts/ci-table.txt .github/workflows
# A job is green when its test step is skipped, so each condition on a step is
# pinned here, by the step's name.
SV_STEP_IFS="$(cat <<'IFS_PINNED'
Build|'!cancelled()'
Dashboard rules (scripts/check-rules.mjs)|'!cancelled()'
Design system (types, lint, format, tests, catalog)|'!cancelled()'
Each entry's pull request run tested this base, and all its change needs (scripts/queue-entries.sh)|github.event_name == 'merge_group'
Failed runs to the job summary|${{ failure() && steps.live.outcome != 'failure' }}
Format (prettier --check)|'!cancelled()'
Harness script tests (scripts/harness-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go (harness tests)') }}
Lint (eslint)|'!cancelled()'
Main is open (scripts/main-open.sh)|github.event_name == 'merge_group'
No queue commit's message skips main's CI (scripts/check-pr-title.sh)|github.event_name == 'merge_group'
Only what this job's suite declares it reads (scripts/ci-stands.sh)|github.event_name == 'pull_request'
Quarantined tests to the job summary|${{ always() && steps.live.outcome != 'failure' }}
Release pipeline tests (scripts/release-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'installer / release pipeline') }}
Retried tests to the job summary|${{ always() && steps.live.outcome != 'failure' }}
Run the bundle test (scripts/bundle-test.sh, part ${{ matrix.part }})|${{ !contains(fromJSON(inputs.stands || '[]'), format('bundle / bundle (part {0})', matrix.part)) }}
Run the end-to-end harness (scripts/e2e.sh, these lanes)|${{ !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
Run the runtime harness (scripts/runtime-e2e.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), format('runtime / runtime-e2e ({0})', matrix.part)) }}
Teardown leaves nothing (scripts/e2e-teardown-test.sh)|${{ matrix.lanes == 'samesite:2/3 allowance' && !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
Tests (vitest)|'!cancelled()'
The clean script's guards (scripts/e2e-clean-test.sh)|${{ matrix.lanes == 'samesite:2/3 allowance' && !contains(fromJSON(inputs.stands || '[]'), format('e2e / e2e ({0})', matrix.lanes)) }}
The installer, bootstrap and against a real systemd --user (scripts/installer-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'installer / installer (debian12, ubuntu2204, alma9)') }}
The page does what it did (scripts/lock-same.sh)|${{ !cancelled() && github.event_name == 'pull_request' && matrix.part == 1 }}
The title and the base, as they are now (scripts/pr-now.sh)|github.event_name == 'pull_request'
This queue group is still live|github.event_name == 'merge_group'
Type check (tsc --build --noEmit)|'!cancelled()'
Upload logs and Playwright traces|${{ failure() && steps.live.outcome != 'failure' }}
Upload logs|${{ always() && steps.live.outcome != 'failure' }}
Upload logs|${{ failure() && steps.live.outcome != 'failure' }}
Upload the pictures of Lock's screens|${{ !cancelled() && startsWith(matrix.lanes, 'lock:') && steps.live.outcome != 'failure' }}
Upload the quarantined tests' record|${{ always() && steps.live.outcome != 'failure' }}
Upload the retried tests' first attempts|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload the retried tests' record|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
Upload what passed only on its retry|${{ always() && steps.retried.outputs.retried_pass == 'report' && steps.live.outcome != 'failure' }}
What an earlier run on the same inputs holds (scripts/ci-stands.sh)|github.event_name == 'pull_request'
go test -race over internal/cp and internal/protocol (scripts/go-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (control plane, protocol)') }}
go test -race over the engine, cmd/lem, the installer and release code, but the holder's job (scripts/go-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (engine, installer)') }}
go test -race over the terminal holder and the screen, each in two halves at once (scripts/go-test.sh)|${{ !contains(fromJSON(inputs.stands || '[]'), 'go / go -race (terminal holder, screen)') }}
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
  cd "$1" && f="$SV_FILES macos.yml dashboard.yml lock-net.yml burn-in.yml ci.yml gate.yml full.yml" || exit 1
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
svpplant() { # file, sed script
  rm -rf "$SVD" && cp -r .github/workflows "$SVD" && sed -i "$2" "$SVD/$1"
  ! cmp -s ".github/workflows/$1" "$SVD/$1" && ! sv_table_ok scripts/ci-table.txt "$SVD" 2>/dev/null
}
check "suite verdicts guard: a runtime-e2e shard dropped fails" svpplant runtime-e2e.yml 's/, "webkit 6\/6"//'
check "suite verdicts guard: a runtime-e2e shard renumbered fails" svpplant runtime-e2e.yml 's/"firefox 4\/4"/"firefox 4\/5"/'
check "suite verdicts guard: an e2e lane dropped fails" svpplant e2e.yml 's/, "cut"//'
check "suite verdicts guard: go (harness tests) removed from go.yml fails" \
  svpplant go.yml '/^  go-harness:$/,/^  verdict:$/{/^  verdict:$/!d}; s/^    needs: \[go, go-race-cp, go-race-engine, go-race-holder, go-harness\]$/    needs: [go, go-race-cp, go-race-engine, go-race-holder]/'
check "suite verdicts guard: the installer's job gone fails" svpplant installer.yml 's/^    name: installer (debian12, ubuntu2204, alma9)$/    name: installer (debian12)/'
check "suite verdicts guard: a matrix include, which this cannot read, fails" \
  svpplant bundle.yml 's/^        part: \[1, 2, 3, 4, 5\]$/&\n        exclude:\n          - part: 5/'
check "suite verdicts guard: a suite full.yml does not call fails" svpplant full.yml '/^  installer:$/,/^$/d'
svtable() { sed "$1" scripts/ci-table.txt >/tmp/sv-table && ! cmp -s scripts/ci-table.txt /tmp/sv-table && ! sv_table_ok /tmp/sv-table .github/workflows 2>/dev/null; }
check "suite verdicts guard: a job taken out of the table alone fails" svtable '/^job both cut /d'
check "suite verdicts guard: ... or made a pull request's alone" svtable 's/^job both cut /job pull cut /'
check "suite verdicts guard: a job the workflows do not have fails" svtable '$a\job main extra extra / extra'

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
