#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The one retry outside the browser suites: of the Go tests that failed, of a
# failed section of these tests, of a script of checks and of an image build.
# Twice red is red; a pass on the second run is green only where it is
# reported, and only with its record.
OR=/tmp/or
rm -rf "$OR" && mkdir -p "$OR/bin" "$OR/say"

# The recorder.
or_lib() { # PASS OUT ENGINE LOG LINES: lem_retried's status
  env LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="$2" bash -c '. scripts/lib/retried.sh; printf "%b" "$3" | lem_retried "$1" "$2"' _ "$3" "$4" "$5" >"$OR/said" 2>&1
}
or_rows() { find "$1" -name retried.json -exec cat {} + 2>/dev/null | jq -s -c "add // [] | sort_by(.test) | $2"; }
printf '%s\n' '=== RUN' '--- FAIL: TestA (0.1s)' '    a_test.go:1: no answer' FAIL >"$OR/log"
rm -rf "$OR/out"
check "one retry: a reported pass is green and recorded, in the browser suites' form" \
  eval 'or_lib report "$OR/out" go "$OR/log" "p › TestA\t--- FAIL: TestA \n" &&
    [ "$(or_rows "$OR/out" "map(del(.first_error))")" = "[{\"test\":\"p › TestA\",\"engine\":\"go\",\"runs\":1,\"passed_on_retry\":1,\"failed\":0,\"failures\":1}]" ]'
check "one retry: ... with what the first attempt said, and its whole output" \
  eval '[ "$(or_rows "$OR/out" ".[0].first_error" | jq -r . | sed -n 2p)" = "    a_test.go:1: no answer" ] && cmp -s "$OR/log" "$OR"/out/*/first.txt'
check "one retry: ... which retried-report.sh lists beside theirs" \
  eval 'mkdir -p "$OR/runs/7" && cp -r "$OR/out" "$OR/runs/7/retried-tests-gate-go-1" && ! bash scripts/retried-report.sh "$OR/runs" >"$OR/md" && grep -qxF "| p › TestA | go | 1 | 7 |" "$OR/md"'
for s in strict '' Report; do
  check "one retry: with the switch '$s' the pass is red, and says so" \
    eval '! or_lib "$s" "$OR/none" go "$OR/log" "p › TestA\t--- FAIL: TestA \n" && grep -q "which fails this run" "$OR/said" && [ ! -e "$OR/none" ]'
done
check "one retry guard: no place for the record: red" not or_lib report '' go "$OR/log" 'p › TestA\tx\n'
: >"$OR/file"
check "one retry guard: a place that cannot be written: red" not or_lib report "$OR/file" go "$OR/log" 'p › TestA\tx\n'
check "one retry guard: the first attempt's output gone: red" not or_lib report "$OR/out" go "$OR/nosuch" 'p › TestA\tx\n'
check "one retry guard: a pass that names no test: red" not or_lib report "$OR/out" go "$OR/log" ''
printf '#!/bin/sh\ncase "$*" in *TestB*) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v jq)" >"$OR/bin/jq"
chmod +x "$OR/bin/jq"
check "one retry guard: one of two whose record is not written: red" \
  eval '! PATH="$OR/bin:$PATH" or_lib report "$OR/out" go "$OR/log" "p › TestB\tx\np › TestA\tx\n" && grep -q "TestB. passed only on retry and could not be recorded" "$OR/said"'
rm "$OR/bin/jq"

# scripts/lib/go-tests.sh and go-events.pl, in the shell the containers have,
# with a go that gives the events of $OR/say/<n> at its n-th call.
cat >"$OR/bin/go" <<'EOF2'
#!/bin/sh
echo "$*" >>/tmp/or/calls
n=$(wc -l </tmp/or/calls)
cat "/tmp/or/say/$n" 2>/dev/null || exit 1
grep '"Action":"pass"' "/tmp/or/say/$n" >/dev/null && ! grep '"Action":"\(build-\)\?fail"' "/tmp/or/say/$n" >/dev/null
EOF2
chmod +x "$OR/bin/go"
# or_events PACKAGE WORD...: what go test -json says of a package whose tests
# end as told, each as NAME=pass, fail, skip or run (and no more). A word
# "NAME:text" is output, "=how" the package's end, "=died" one before its last
# test, and "!text" a line that is no event.
or_events() {
  local p="$1" w t
  shift
  ev() { jq -nc --arg p "$p" --arg a "$1" --arg t "$2" --arg o "$3" --arg f "$4" '{Action: $a, Package: $p} + (if $t == "" then {} else {Test: $t} end) + (if $o == "" then {} else {Output: ($o + "\n")} end) + (if $f == "" then {} else {OutputType: $f} end)'; }
  for w; do
    case "$w" in
      !*) echo "${w#!}" ;;
      =died) ev output "" "$(printf 'FAIL\t%s\t0.3s' "$p")" frame; ev fail "" "" "" ;;
      =fail) ev output "" FAIL frame; ev output "" "$(printf 'FAIL\t%s\t0.3s' "$p")" frame; ev fail "" "" "" ;;
      =pass) ev output "" PASS frame; ev output "" "$(printf 'ok  \t%s\t0.3s' "$p")" frame; ev pass "" "" "" ;;
      =build) jq -nc --arg p "$p" '{ImportPath: $p, Action: "build-output", Output: "x.go:1: undefined: y\n"}, {ImportPath: $p, Action: "build-fail"}, {Action: "fail", Package: $p, FailedBuild: $p}' ;;
      *:*) ev output "${w%%:*}" "${w#*:}" "" ;;
      *) t="${w%=*}"; ev run "$t" "" ""; [ "${w##*=}" = run ] || ev "${w##*=}" "$t" "" "" ;;
    esac
  done
}
or_go() { # what go says at each call: the status, the calls after the first in $OR/again
  local i=0 rc=0 t
  rm -f "$OR/calls" "$OR"/say/*
  for t; do i=$((i + 1)); printf '%s\n' "$t" >"$OR/say/$i"; done
  PATH="$OR/bin:$PATH" GO_EVENTS="$(cat scripts/lib/go-events.pl)" sh -c '. scripts/lib/go-tests.sh; set -e; go_tests_begin; go_tests "./a ./b" -race -count=1 -timeout 15m' >"$OR/said" 2>&1 || rc=$?
  sed 1d "$OR/calls" >"$OR/again"
  return "$rc"
}
or_is() { local want="$1" rc=0; shift; or_go "$@" || rc=$?; [ "$rc" = "$want" ]; }
OKB="$(or_events m/b TestZ=pass =pass)"
F1="$(or_events m/a "TestA:x" TestA=fail TestB/sub=fail TestB=fail TestC=pass =fail)
$OKB"
P1="$(or_events m/a TestA=pass TestB/sub=pass TestB=pass TestC=pass =pass)"
check "one retry, Go: a green run is one run, shown as go test shows it" eval 'or_is 0 "$OKB" && [ ! -s "$OR/again" ] && [ "$(cat "$OR/said")" = "$(printf "ok  \tm/b\t0.3s")" ]'
check "one retry, Go: failed, then passed: told by 90 and by name, never by 0" eval 'or_is 90 "$F1" "$P1" && [ "$(grep "^lem-retried: " "$OR/said" | paste -sd,)" = "lem-retried: m/a TestA,lem-retried: m/a TestB/sub" ]'
check "one retry, Go: ... the package that failed, whole, under the same flags" \
  test "$(cat "$OR/again")" = 'test -json -race -count=1 -timeout 15m m/a'
check "one retry, Go: ... with what each failed test said" grep -A1 -xF '==> m/a TestA failed:' "$OR/said"
check "one retry, Go: failed twice is red, after two runs and no more" eval 'or_is 1 "$F1" "$F1" "$P1" && [ "$(wc -l <"$OR/calls")" = 2 ]'
check "one retry, Go: one of two fails again: red" or_is 1 "$F1" "$(or_events m/a TestA=pass TestB/sub=pass TestB=fail =fail)"
check "one retry, Go: another test of the package fails then: red" or_is 1 "$F1" "$(or_events m/a TestA=pass TestB/sub=pass TestB=pass TestC=fail =fail)"
check "one retry, Go: a test skipped on its retry did not pass" or_is 1 "$F1" "$(or_events m/a TestA=skip TestB/sub=pass TestB=pass =pass)"
check "one retry, Go: ... nor did a subtest, whose parent did" eval 'or_is 1 "$F1" "$(or_events m/a TestA=pass TestB/sub=skip TestB=pass =pass)" && grep -q "TestB/sub did not pass on its retry: skip" "$OR/said"'
check "one retry, Go: ... nor one that was not run" or_is 1 "$F1" "$(or_events m/a TestB/sub=pass TestB=pass =pass)"
check "one retry, Go: a retry that ran no test is no pass" or_is 1 "$F1" "$(or_events m/a =pass)"
check "one retry, Go: a race on the retry is red" or_is 1 "$F1" "$(or_events m/a "TestC:WARNING: DATA RACE" TestA=pass TestB/sub=pass TestB=pass =pass)"
check "one retry, Go: a failure whose line stands behind other output is one" \
  eval 'or_is 1 "$(or_events m/a TestA=fail "TestB:progress...--- FAIL: TestB (0.1s)" TestB=fail =fail)" "$(or_events m/a TestA=pass TestB=fail =fail)"'
check "one retry, Go: ... and one that a test only prints is none" eval '
  or_is 90 "$(or_events m/a "TestA:--- FAIL: TestX (0.1s)" TestA=fail =fail)" "$(or_events m/a TestA=pass =pass)" && ! grep "^lem-retried: m/a TestX" "$OR/said" >/dev/null'
or_never() { # what it says, what go said
  or_is 1 "$2" "$P1" "$P1" && [ ! -s "$OR/again" ] && grep -qF "not tried again: $1" "$OR/said"
}
RACED="$(or_events m/a "TestA:WARNING: DATA RACE" TestA=fail =fail)"
check "one retry, Go: a data race is never tried again" or_never "a data race in m/a" "$RACED"
check "one retry, Go: ... nor one of a program the test ran, printed by the test" or_never "a data race in m/a" "$(or_events m/a "TestA:    a_test.go:9: holder: exit status 1: WARNING: DATA RACE" TestA=fail =fail)"
check "one retry, Go: ... nor by how such a program ended" or_never "a data race in m/a" "$(or_events m/a "TestA:    a_test.go:9: exit status 66" TestA=fail =fail)"
check "one retry, Go: ... nor beside a package that only failed" or_never "a data race in m/b" "$(or_events m/a TestA=fail =fail)
$(or_events m/b "TestC:WARNING: DATA RACE" TestC=pass =pass)"
check "one retry, Go: a package that did not build is not" or_never "m/a did not build" "$(or_events m/a =build)"
DIED="$(or_events m/a "TestA:panic: boom" TestA=fail =died)"
check "one retry, Go: a panic, which leaves tests unrun, is not" or_never "m/a ended before its last test" "$DIED"
check "one retry, Go: a time limit is not" or_never "m/a ended before its last test" "$(or_events m/a "TestA:panic: test timed out after 15m0s" TestA=run =fail)"
check "one retry, Go: a failure that names no test is not" or_never "m/a failed and named no test" "$(or_events m/a TestA=pass =fail)"
check "one retry, Go: a log cut off is not" or_never "m/a ended before its last test" "$(or_events m/a TestA=fail)"
check "one retry, Go: a go that says nothing is not" or_never "go test -json printed what is no event" ''
check "one retry, Go: a line that is no event is not" or_never "go test -json printed what is no event" "$(or_events m/a TestA=fail '!panic: x' =fail)"
or_mutant() { # file, sed script, then or_never's arguments: with that rule out it is tried again
  local f="scripts/lib/$1" keep rc=0
  keep="$(cat "$f")"
  sed -i "$2" "$f"
  [ "$keep" != "$(cat "$f")" ] || rc=1
  or_never "${@:3}" && rc=1
  printf '%s\n' "$keep" >"$f"
  return "$rc"
}
check "one retry guard, Go: without its rule a race would be tried again" or_mutant go-events.pl '/WARNING: DATA RACE/d' "a data race in m/a" "$RACED"
check "one retry guard, Go: without its rule a panic would be" or_mutant go-events.pl 's/ || !$p->{closed}//' "m/a ended before its last test" "$DIED"

# scripts/go-test.sh, whose container ends as told.
cat >"$OR/bin/docker" <<'EOF2'
#!/usr/bin/env bash
case "$1 $*" in
  "run "*"--name lem-go-test-"*) echo "$*" >>/tmp/or/runs; cat /tmp/or/container; exit "$(cat /tmp/or/code)" ;;
esac
exec /work/bin/docker "$@"
EOF2
chmod +x "$OR/bin/docker"
or_test() { # RACE PASS CODE LOG: go-test.sh's status
  fake_reset
  rm -rf "$OR/out" "$OR/runs"
  printf -- "$4" >"$OR/container"
  echo "$3" >"$OR/code"
  env PATH="$OR/bin:$PATH" LEM_GO_TEST_RACE="$1" LEM_RETRIED_PASS="$2" LEM_RETRIED_OUT="${OR_OUT-$OR/out}" bash scripts/go-test.sh >"$OR/said" 2>&1
}
OK90='==> github.com/lem-app/lem/internal/x TestA failed:\n    why\nlem-retried: github.com/lem-app/lem/internal/x TestA\n'
for r in 0 cp engine holder; do
  check "one retry, go-test.sh ($r): a pass that took a retry is green where reported, and recorded" \
    eval 'or_test "$r" report 90 "$OK90" && [ "$(or_rows "$OR/out" "map(.test + \", \" + .engine)")" = "[\"internal/x › TestA, $([ "$r" = 0 ] && echo go || echo "go -race")\"]" ]'
  check "one retry, go-test.sh ($r): ... red elsewhere" not or_test "$r" strict 90 "$OK90"
  check "one retry, go-test.sh ($r): a failure is a failure, and no record" eval '! or_test "$r" report 1 "$OK90" && [ -z "$(or_rows "$OR/out" "map(.test)[]")" ]'
  check "one retry guard, go-test.sh ($r): a retry whose name is lost is red" not or_test "$r" report 90 'nothing\n'
  check "one retry, go-test.sh ($r): its container has the retry" grep -q 'go_tests_begin' "$OR/runs"
done
check "one retry, go-test.sh: green is green" or_test 0 report 0 'ok\n'
check "one retry guard, go-test.sh: reported with nowhere to put it: nothing starts" eval '! OR_OUT= or_test 0 report 0 "ok\n" && [ ! -e "$OR/runs" ]'
check "one retry guard, go-test.sh: every go test but a selection's goes through go_tests" \
  test "$(sed -E '/^ *#/d; s/echo "[^"]*"//g' scripts/go-test.sh | grep -oE '(^|[^_a-z])go test -[a-z]+( -list)?' | sed 's/^[^g]*//' | paste -sd,)" = "go test -race -list,go test -count,go test -c"

# scripts/once-more.sh, round a script of checks that says what it is told.
cat >scripts/plant-test.sh <<'EOF2'
#!/usr/bin/env bash
echo x >>/tmp/or/calls
n="$(wc -l </tmp/or/calls)"
cat "/tmp/or/say/$n"
exit "$(cat "/tmp/or/say/$n.rc")"
EOF2
chmod +x scripts/plant-test.sh
or_once() { # PASS, then "CODE TEXT" of each run: once-more.sh's status
  local i=0 t pass="$1"
  shift
  rm -rf "$OR/calls" "$OR/out" "$OR"/say/*
  for t; do i=$((i + 1)); echo "${t%% *}" >"$OR/say/$i.rc"; printf -- "${t#* }" >"$OR/say/$i"; done
  LEM_RETRIED_PASS="$pass" LEM_RETRIED_OUT="$OR/out" bash scripts/once-more.sh "a suite" ./scripts/plant-test.sh >"$OR/said" 2>&1
}
or_calls() { [ "$(wc -l <"$OR/calls")" = "$1" ]; }
BAD='1 ok   a\n    FAIL: not slower (1482 ms, 4.5 s) on IPv4\n  [alma9] FAIL b\nFAIL b\n'
check "one retry, scripts: green is one run" eval 'or_once report "0 ok\n" && or_calls 1'
check "one retry, scripts: failed, then green: green where reported, each check a record" \
  eval 'or_once report "$BAD" "0 ok\n" && or_calls 2 && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"a suite › b\",\"a suite › not slower (N ms, N s) on IPv4\"]" ]'
check "one retry, scripts: ... red elsewhere" not or_once strict "$BAD" "0 ok\n"
check "one retry, scripts: failed twice is red, after two runs and no more" eval '! or_once report "$BAD" "$BAD" "0 ok\n" && or_calls 2'
check "one retry, scripts: one that names no failed check is not tried again" eval '! or_once report "1 cannot build\n" "0 ok\n" && or_calls 1'
check "one retry, scripts: one that was stopped is not" eval '! or_once report "143 FAIL a\n" "0 ok\n" && or_calls 1'
rm -f scripts/plant-test.sh
check "one retry, scripts: it runs a suite of checks and nothing else" \
  bash -c 'for s in ./scripts/once-more.sh scripts/go-test.sh "./scripts/go-test.sh -run X" /bin/true; do bash scripts/once-more.sh x "$s" 2>/dev/null; [ $? = 2 ] || exit 1; done'

# scripts/harness-test.sh: the failed sections alone, once.
cat >"$OR/bin/docker" <<'EOF2'
#!/usr/bin/env bash
[ "$1" = run ] || exec /work/bin/docker "$@"
echo "$*" >>/tmp/or/runs
part="${*: -1}"
if [[ "$part" == */* ]]; then
  bash /work/repo/scripts/test/harness-test.sh --parts "${part#*/}" | sed -n "s/^${part%/*} /harness-test: seconds 1.0 /p"
  [ "$part" = 2/4 ] || { echo "harness-test: 0 failed"; exit 0; }
  printf -- "$OR_PART"
  exit 1
fi
printf -- "$OR_AGAIN"
[[ "$OR_AGAIN" == *'harness-test: 0 failed\n' ]]
EOF2
or_parts() { # PASS: harness-test.sh's status
  fake_reset
  echo 'Driver: docker' >"$FAKE/driver"
  rm -rf "$OR/out" "$OR/runs"
  env -u LEM_BUILDER -u LEM_HARNESS_BUDGET GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY= PATH="$OR/bin:$PATH" LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="$OR/out" \
    bash scripts/harness-test.sh >"$OR/said" 2>&1
}
or_asked='ok   lock: asks nothing\nok   b\nharness-test: 0 failed\n'
or_more() { sed 1,4d "$OR/runs"; }
export OR_PART='FAIL lock: asks nothing\nFAIL b\nharness-test: failed 20-staging lock: asks nothing\nharness-test: failed 31-queue b\nharness-test: 2 failed\n' OR_AGAIN="$or_asked"
check "one retry, sections: failed, then green: green where reported, each check a record" \
  eval 'or_parts report && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"20-staging › lock: asks nothing\",\"31-queue › b\"]" ]'
check "one retry, sections: ... the failed sections alone, in one container without a network" \
  eval '[ "$(or_more | wc -l)" = 1 ] && or_more | grep -- "--network none .* scripts/test/harness-test.sh 20-staging 31-queue$" >/dev/null'
check "one retry, sections: ... red elsewhere" not or_parts strict
check "one retry, sections: failed twice is red, after one retry" eval '! OR_AGAIN="harness-test: 1 failed\n" or_parts report && [ "$(or_more | wc -l)" = 1 ]'
check "one retry, sections: a check that the second run does not ask is red still" \
  eval '! OR_AGAIN="ok   b\nharness-test: 0 failed\n" or_parts report && grep -q "lock: asks nothing. was not asked again" "$OR/said" && [ -z "$(or_rows "$OR/out" "map(.test)[]")" ]'
or_unretried() { ! OR_PART="$1" or_parts report && [ -z "$(or_more)" ]; }
check "one retry, sections: a failure outside every section is not tried again" or_unretried 'harness-test: failed end a helper is missing\nharness-test: 1 failed\n'
check "one retry, sections: a part that did not come to its end is not" or_unretried 'FAIL b\nharness-test: failed 31-queue b\n'
check "one retry, sections: a failure not told by name is not" or_unretried 'harness-test: failed 31-queue b\nharness-test: 2 failed\n'
unset OR_PART OR_AGAIN
check "one retry, sections: these tests say which section a check failed in" \
  eval '(HT_NOW=20-x HT_FAILED="" fails=0; bad "a check" 2>/dev/null; [ "$HT_FAILED" = "20-x a check"$'"'\\n'"' ])'

# scripts/e2e.sh: the probe's shard, on a new topology.
sed -n '/^probe_again() {/,/^}$/p' scripts/e2e.sh >"$OR/probe.sh"
or_probe() { # PASS, the first log, the retry's log, its status
  rm -rf "$OR/out" "$OR/phases"; mkdir -p "$OR/lane"
  printf '%s\n' "$2" >"$OR/lane/probe.log"
  LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="$OR/out" OUT="$OR/lane" AGAIN="$3" CODE="$4" bash -c 'set -euo pipefail
    . scripts/lib/retried.sh; . scripts/lib/go-tests.sh; . /tmp/or/probe.sh
    phase() { echo "$*" >>/tmp/or/phases; [ "$1" != egress-first ] || { [ -z "${EGRESS:-}" ] || rc=1; return 0; }
      printf "%s\n" "$AGAIN" >"$OUT/$1.log"; [ "$CODE" = 0 ] || rc=1; }
    for f in collect_logs lem_teardown_project start_topology; do eval "$f() { echo $f >>/tmp/or/phases; }"; done
    E2E_PROJECT=p egress_args=(EGRESS) rc=1; probe_again -test.v=test2json -test.run X; exit "$rc"' >"$OR/said" 2>&1
}
or_log() { # NAME=HOW...: a test binary's log under -test.v=test2json
  local w end=PASS
  for w; do
    case "$w" in died) printf 'panic: x\n'; return ;; *=fail) end=FAIL ;; esac
    printf '\026=== RUN   %s\nworking...\026--- %s: %s (0.1s)\n' "${w%=*}" "$(tr a-z A-Z <<<"${w#*=}")" "${w%=*}"
  done
  printf '\026%s\n' "$end"
}
PF="$(or_log TestSharing/view=fail TestSharing=fail TestApp=pass)" PP="$(or_log TestSharing/view=pass TestSharing=pass TestApp=pass)"
check "one retry, probe: failed, then passed: green where reported, and recorded" \
  eval 'or_probe report "$PF" "$PP" 0 && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"e2e/probe › TestSharing/view\"]" ]'
check "one retry, probe: ... the same shard, whole, once, on a new topology" \
  test "$(paste -sd, "$OR/phases")" = 'egress-first probe EGRESS,collect_logs,lem_teardown_project,start_topology,probe-again probe -test.v=test2json -test.run X'
check "one retry, probe: a lookup outside the first topology is red still" \
  eval '! EGRESS=1 or_probe report "$PF" "$PP" 0 && [ "$(wc -l <"$OR/phases")" = 1 ]'
check "one retry, probe: ... red elsewhere" not or_probe strict "$PF" "$PP" 0
check "one retry, probe: failed twice is red" not or_probe report "$PF" "$PF" 1
check "one retry, probe: a subtest skipped on the retry did not pass" not or_probe report "$PF" "$(or_log TestSharing/view=skip TestSharing=pass TestApp=pass)" 0
check "one retry, probe: a panic is not tried again" eval '! or_probe report "$(or_log TestSharing=fail died)" "$PP" 0 && [ ! -e "$OR/phases" ]'
check "one retry, probe: its phase asks for the marks this reads" grep -qF "probe_args=(-test.v=test2json " scripts/e2e.sh

# The image build: by what it says of the network or the daemon, and nothing else.
or_build() { # PASS, what the first attempt says: the attempts, the status
  local rc=0
  rm -rf "$OR/calls" "$OR/out"
  env GITHUB_ACTIONS=true LEM_BUILD_BACKOFF=0 LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="${OR_OUT-$OR/out}" SAYS="$2" bash -c '. scripts/lib/build.sh
    lem_build_retry bash -c "echo x >>/tmp/or/calls; [ \$(wc -l </tmp/or/calls) -gt 1 ] || { echo \"\$SAYS\" >&2; exit 1; }"' >"$OR/said" 2>&1 || rc=$?
  echo "$(wc -l <"$OR/calls" | tr -d ' ') $rc"
}
or_cause() { printf '%s\n' "$1" >"$OR/log2"; bash -c '. scripts/lib/retried.sh; lem_infra_cause "$1"' _ "$OR/log2"; }
while IFS='|' read -r cause says; do
  check "one retry, builds: $cause: ${says:0:60}" test "$(or_cause "$says")" = "$cause"
done <<'EOF2'
image registry|ERROR: failed to solve: debian:x: failed to resolve source metadata for docker.io/library/debian:x: failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 403 Forbidden
image registry|ERROR: failed to solve: debian:x@sha256:404e4: failed to resolve source metadata for docker.io/library/debian:x@sha256:404e4: unexpected status from HEAD request to https://registry-1.docker.io/v2/library/debian/manifests/x: 503 Service Unavailable
image registry|#17 ERROR: failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 403 Forbidden
package mirror|#57 61.30 WARNING: fetching https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/APKINDEX.tar.gz: TLS: unspecified error
package mirror|E: Failed to fetch http://deb.debian.org/debian/x.deb  Connection failed
download|ERROR: failed to solve: process "/bin/sh -c curl -fsSL -o /x \"$URL\" && echo \"$SHA  /x\" | sha256sum -c -" did not complete successfully: exit code: 7
module proxy|go: m@v1: Get "https://proxy.golang.org/m/@v/v1.mod": dial tcp 1.2.3.4:443: connect: connection refused
docker daemon|ERROR: target playwright: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF
download|#12 0.4 curl: (22) The requested URL returned error: 503
network|#9 ERROR: Get "https://ghcr.io/v2/": net/http: TLS handshake timeout
EOF2
while IFS= read -r says; do
  check "one retry, builds: not infrastructure: ${says:0:70}" not or_cause "$says"
done <<'EOF2'
ERROR: failed to solve: process "/bin/sh -c go build -trimpath -o /out/lem ./cmd/lem" did not complete successfully: exit code: 1
./cmd/lem/main.go:12: undefined: version
ERROR: failed to solve: process "/bin/sh -c curl -fsSL -o /x \"$URL\" && echo \"$SHA  /x\" | sha256sum -c -" did not complete successfully: exit code: 1
--- FAIL: TestDial (0.1s): read tcp 127.0.0.1:1: i/o timeout, as wanted
FAIL	github.com/lem-app/lem/internal/engine/host	97.2s
panic: test timed out after 15m0s
ERROR: failed to solve: debian:nosuchtag: failed to resolve source metadata for docker.io/library/debian:nosuchtag: docker.io/library/debian:nosuchtag: not found
ERROR: failed to solve: ghcr.io/o/typo: failed to resolve source metadata for ghcr.io/o/typo: failed to fetch anonymous token: unexpected status from GET request to https://ghcr.io/token: 403 Forbidden
ERROR: failed to solve: process "/bin/sh -c curl -fsSL -o /x https://example.com/typo" did not complete successfully: exit code: 22
#12 0.4 curl: (22) The requested URL returned error: 404
#12 0.4 curl: (6) Could not resolve host: typo.example.com
E: Failed to fetch https://deb.debian.org/debian/pool/x_1.0.deb  404  Not Found
#30 4.1     Error: read tcp 127.0.0.1:9: connection reset by peer
EOF2
or_step() { or_cause "#30 ERROR: read tcp 127.0.0.1:9: connection reset by peer
ERROR: failed to solve: process \"/bin/sh -c $1\" did not complete successfully: exit code: 1" >/dev/null; }
check "one retry, builds: a dropped connection in a step that fetches is infrastructure" or_step 'pnpm install --frozen-lockfile --silent'
for s in 'sh meta/run.sh' 'pnpm exec tsc --noEmit -p . && node --test meta/deal.test.mjs' 'go test -c -o /x ./x' 'apt-get install -y curl && node --test x'; do
  check "one retry, builds: ... in one that runs tests or builds it is not: $s" not or_step "$s"
done
check "one retry, builds: passed on its second attempt: green, and recorded as infrastructure with its cause" \
  eval '[ "$(or_build report "toomanyrequests: slow down")" = "2 0" ] && [ "$(or_rows "$OR/out" "map(.engine + \": \" + .test)")" = "[\"infrastructure: an image build: image registry\"]" ]'
check "one retry, builds: ... green on a pull request too, for no test was retried" test "$(or_build strict 'toomanyrequests: slow down')" = "2 0"
check "one retry, builds: one that is wrong is not tried again" eval '[ "$(or_build report "undefined: version")" = "1 1" ] && grep -q "not tried again" "$OR/said"'
or_unrecorded() { [ "$(OR_OUT= or_build report 'toomanyrequests: slow down')" = "2 1" ] && grep -q "could not be recorded, so it fails" "$OR/said"; }
check "one retry guard, builds: reported with nowhere to put it: red" or_unrecorded
rm -rf "$OR"
fake_reset
