#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The one retry outside the browser suites: of the Go tests that failed, of a
# failed section of these tests and of an image build.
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

# scripts/lib/go-tests.sh and go-events.pl, in the shell the containers have.
# Each has a box of its own here, /tmp/or/box, new at each start, and a go that
# gives the events of $OR/say/first in the first and of $OR/say/again after it.
# A line "RACED" there is a report written where GORACE says.
cat >"$OR/bin/go" <<'EOF2'
#!/bin/sh
case "$*" in
  "test -json "*) ;;
  *" -list "*) printf 'TestA\nTestB\nok  \tx\t0.1s\n'; exit ;;
  "list ./internal/engine/resources/ptyholder "*) echo m/h; exit ;;
  "list "*) echo m/a; exit ;;
  *) exit 0 ;;
esac
echo "$*" >>/tmp/or/calls
say=/tmp/or/say/first
[ "$(wc -l </tmp/or/boxes)" = 1 ] || say=/tmp/or/say/again
[ ! -e "$say.sh" ] || say="$(sh "$say.sh")"
if grep -x RACED "$say" >/dev/null; then echo "WARNING: DATA RACE" >"${GORACE#log_path=}.7"; fi
grep -vx RACED "$say" || exit 1
grep '"Action":"pass"' "$say" >/dev/null && ! grep '"Action":"\(build-\)\?fail"' "$say" >/dev/null
EOF2
printf '#!/bin/sh\n' >"$OR/bin/node"
chmod +x "$OR/bin/go" "$OR/bin/node"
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
or_say() { rm -f "$OR/calls" "$OR/boxes" "$OR"/say/*; printf '%s\n' "$1" >"$OR/say/first"; printf '%s\n' "${2:-}" >"$OR/say/again"; }
or_box() { rm -rf "$OR/box"; mkdir "$OR/box"; echo x >>"$OR/boxes"; }
or_sh() { # a container's script, its output added to $OR/said
  or_box
  PATH="$OR/bin:$PATH" GO_AGAIN="$OR/box/again" GO_EVENTS="$(cat scripts/lib/go-events.pl)" sh -c '. scripts/lib/go-tests.sh; set -e; '"$1" >>"$OR/said" 2>&1
}
or_go() { # what go says first and then: how the first container ends, or the retry where it ends with 90
  local rc=0
  or_say "$@"
  : >"$OR/said"
  or_sh 'go_tests_begin; go_tests "./a ./b" -race -count=1 -timeout 15m' || rc=$?
  rm -rf "$OR/first"
  [ "$rc" = 90 ] || return "$rc"
  mv "$OR"/box/again/* "$OR/first"
  [ "$#" -gt 1 ] || return 90
  or_sh 'mkdir "$GO_AGAIN"; go_events "$GO_AGAIN/state" "$(cat /tmp/or/first/packages)" $(cat /tmp/or/first/flags)' &&
    bash -c '. scripts/lib/go-tests.sh; go_passed "$@"' _ "$OR/first/state" "$OR/box/again/state" >>"$OR/said" 2>&1
}
or_is() { local want="$1" rc=0; shift; or_go "$@" || rc=$?; [ "$rc" = "$want" ]; }
OKB="$(or_events m/b TestZ=pass =pass)"
F1="$(or_events m/a "TestA:x" TestA=fail TestB/sub=fail TestB=fail TestC=pass =fail)
$OKB"
P1="$(or_events m/a TestA=pass TestB/sub=pass TestB=pass TestC=pass =pass)"
check "one retry, Go: a green run is one run, shown as go test shows it" eval 'or_is 0 "$OKB" && [ "$(cat "$OR/said")" = "$(printf "ok  \tm/b\t0.3s")" ]'
check "one retry, Go: a container whose tests failed ends with 90, never with 0" or_is 90 "$F1"
check "one retry, Go: failed, then passed" or_is 0 "$F1" "$P1"
check "one retry, Go: ... the package that failed, whole, under the same flags" \
  test "$(sed 1d "$OR/calls")" = 'test -json -race -count=1 -timeout 15m m/a'
check "one retry, Go: ... by the names of the tests that failed, a parent by its subtest's" \
  test "$(bash -c '. scripts/lib/go-tests.sh; go_named "$1"' _ "$OR/first/state" | paste -sd,)" = "m/a TestA,m/a TestB/sub"
check "one retry, Go: ... with what each failed test said" grep -A1 -xF '==> m/a TestA failed:' "$OR/said"
check "one retry, Go: failed twice is red" or_is 1 "$F1" "$F1"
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
  or_is 0 "$(or_events m/a "TestA:--- FAIL: TestX (0.1s)" TestA=fail =fail)" "$(or_events m/a TestA=pass =pass)" && ! grep TestX "$OR/first/state" >/dev/null'
or_never() { # what it says, what go said
  or_is 1 "$2" "$P1" && [ "$(wc -l <"$OR/boxes")" = 1 ] && grep -qF "not tried again: $1" "$OR/said"
}
RACED="$(or_events m/a "TestA:WARNING: DATA RACE" TestA=fail =fail)"
check "one retry, Go: a data race is never tried again" or_never "a data race in m/a" "$RACED"
check "one retry, Go: ... nor one of a program the test ran, printed by the test" or_never "a data race in m/a" "$(or_events m/a "TestA:    a_test.go:9: holder: exit status 1: WARNING: DATA RACE" TestA=fail =fail)"
check "one retry, Go: ... nor by how such a program ended" or_never "a data race in m/a" "$(or_events m/a "TestA:    a_test.go:9: exit status 66" TestA=fail =fail)"
check "one retry, Go: ... nor beside a package that only failed" or_never "a data race in m/b" "$(or_events m/a TestA=fail =fail)
$(or_events m/b "TestC:WARNING: DATA RACE" TestC=pass =pass)"
check "one retry, Go: a package that did not build is not" or_never "m/a did not build" "$(or_events m/a =build)"
HIDDEN="RACED
$OKB"
check "one retry, Go: ... nor one of a program whose output no test shows, though all passed" or_never "a data race, in a test or in a program" "$HIDDEN"
check "one retry, Go: ... which is red on the retry too" or_is 1 "$F1" "RACED
$P1"
PANICKED="$(or_events m/a "TestA:    a_test.go:9: holder: exit status 2 panic: boom" TestA=fail =fail)"
check "one retry, Go: a panic is not, of a program the test ran" or_never "a panic in m/a" "$PANICKED"
check "one retry, Go: ... nor a fatal error of the runtime's" or_never "a panic in m/a" "$(or_events m/a "TestA:fatal error: all goroutines are asleep" TestA=fail =fail)"
check "one retry, Go: ... nor one after the last test" or_never "a panic in m/a" "$(or_events m/a TestA=fail ":panic: late" =fail)"
DIED="$(or_events m/a "TestA:exiting" TestA=fail =died)"
check "one retry, Go: a package that left tests unrun is not" or_never "m/a ended before its last test" "$DIED"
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
check "one retry guard, Go: ... nor would one in a file be seen" or_mutant go-tests.sh 's/^  export GORACE=.*/  :/; s/ls "$races"/:/' "a data race, in a test or in a program" "$HIDDEN"
check "one retry guard, Go: ... a panic would be" or_mutant go-events.pl '/a panic in/d' "a panic in m/a" "$PANICKED"
check "one retry guard, Go: ... and a package that left tests unrun" or_mutant go-events.pl 's/ || !$p->{closed}//' "m/a ended before its last test" "$DIED"

# scripts/go-test.sh, whose containers are boxes too.
cat >"$OR/bin/docker" <<'EOF2'
#!/usr/bin/env bash
box=/tmp/or/box
case "$1 $*" in
  "run "*"--name lem-go-test-"*)
    [ ! -e /tmp/or/taken ] || { echo "the first container is still there" >&2; exit 125; }
    echo "${*: -1}" >>/tmp/or/boxes; touch /tmp/or/taken
    rm -rf "$box"; mkdir "$box"
    while [ "$1" != sh ]; do
      case "$1" in --env) [[ "$2" != *=* ]] || export "$2"; shift ;; esac
      shift
    done
    GO_AGAIN="$box/again" exec "$@" ;;
  "rm rm lem-go-test-"*) rm -f /tmp/or/taken; exit ;;
  "cp cp lem-go-test-"*) [ -z "${OR_LOST:-}" ] || exit 1; exec cp -r "$box/again${2#*:/home/lem/again}" "$3" ;;
esac
exec /work/bin/docker "$@"
EOF2
chmod +x "$OR/bin/docker"
or_test() { # RACE PASS, then what go says first and after it: go-test.sh's status
  fake_reset
  rm -rf "$OR/out" "$OR/taken"
  or_say "$3" "${4:-}"
  [ -z "${OR_SH:-}" ] || printf '%s\n' "$OR_SH" | tee "$OR/say/first.sh" >"$OR/say/again.sh"
  env PATH="$OR/bin:$PATH" LEM_GO_TEST_RACE="$1" LEM_GO_TEST_DARWIN=0 LEM_RETRIED_PASS="$2" LEM_RETRIED_OUT="${OR_OUT-$OR/out}" bash scripts/go-test.sh >"$OR/said" 2>&1
}
or_none() { [ -z "$(or_rows "$OR/out" "map(.test)[]")" ]; }
for r in 0 cp engine holder; do
  check "one retry, go-test.sh ($r): a pass that took a retry is green where reported, and recorded" \
    eval 'or_test "$r" report "$F1" "$P1" && [ "$(or_rows "$OR/out" "map(.test + \", \" + .engine) | unique | .[]" | paste -sd,)" = "\"m/a › TestA, $([ "$r" = 0 ] && echo go || echo "go -race")\",\"m/a › TestB/sub, $([ "$r" = 0 ] && echo go || echo "go -race")\"" ]'
done
check "one retry, go-test.sh (holder): ... each half's in a container of its own, by the half's names" \
  eval '[ "$(wc -l <"$OR/boxes")" = 3 ] && [ "$(sed 1,2d "$OR/calls" | sort | uniq -c | sed "s/^ *//" | paste -sd,)" = "1 test -json -race -count=1 -timeout 15m -run ^(TestA)\$ m/a,1 test -json -race -count=1 -timeout 15m -run ^(TestB)\$ m/a" ]'
check "one retry, go-test.sh: a pass on retry is red where it is not reported" eval '! or_test cp strict "$F1" "$P1" && or_none'
check "one retry, go-test.sh: failed twice is red after two containers, and no record" eval '! or_test cp report "$F1" "$F1" && or_none && [ "$(wc -l <"$OR/boxes")" = 2 ]'
check "one retry, go-test.sh: a race is red after one" eval '! or_test cp report "$RACED" "$P1" && or_none && [ "$(wc -l <"$OR/boxes")" = 1 ]'
check "one retry, go-test.sh: what fails at the first run on each machine fails again" \
  eval '! OR_SH="[ -e /tmp/or/box/ran ] && echo /tmp/or/say/again || { touch /tmp/or/box/ran; echo /tmp/or/say/first; }" or_test cp report "$F1" "$P1" && or_none && [ "$(wc -l <"$OR/calls")" = 2 ]'
check "one retry, go-test.sh: a name that a test prints is not recorded" \
  eval 'or_test cp report "$(or_events m/a "TestA:lem-retried: m/x TestForged" TestA=fail =fail)" "$(or_events m/a TestA=pass =pass)" && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"m/a › TestA\"]" ]'
check "one retry guard, go-test.sh: what to run again is lost with its container: red" eval '! OR_LOST=1 or_test cp report "$F1" "$P1" && or_none'
check "one retry, go-test.sh: green is green, from one container" eval 'or_test cp report "$OKB" && [ "$(wc -l <"$OR/boxes")" = 1 ]'
check "one retry guard, go-test.sh: reported with nowhere to put it: nothing starts" eval '! OR_OUT= or_test cp report "$OKB" && [ ! -e "$OR/boxes" ]'
check "one retry guard, go-test.sh: every go test but a selection's goes through go_tests" \
  test "$(sed -E '/^ *#/d; s/echo "[^"]*"//g' scripts/go-test.sh scripts/lib/go-tests.sh | grep -oE '(^|[^_a-z])go test (-[a-z]+|"\$@" -[a-z]+)' | sed 's/^[^g]*//' | paste -sd,)" = 'go test -count,go test -c,go test -json,go test "$@" -list'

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
or_sums='harness-test: asked 20-staging 1 123\nharness-test: asked 31-queue 1 456\n'
or_asked="${or_sums}harness-test: 0 failed\\n"
or_more() { sed 1,4d "$OR/runs"; }
export OR_PART="$or_sums"'FAIL lock: asks nothing\nFAIL b\nharness-test: failed 20-staging lock: asks nothing\nharness-test: failed 31-queue b\nharness-test: 2 failed\n' OR_AGAIN="$or_asked"
check "one retry, sections: failed, then green: green where reported, each check a record" \
  eval 'or_parts report && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"20-staging › lock: asks nothing\",\"31-queue › b\"]" ]'
check "one retry, sections: ... the failed sections alone, in one container without a network" \
  eval '[ "$(or_more | wc -l)" = 1 ] && or_more | grep -- "--network none .* scripts/test/harness-test.sh 20-staging 31-queue$" >/dev/null'
check "one retry, sections: ... red elsewhere" not or_parts strict
check "one retry, sections: failed twice is red, after one retry" eval '! OR_AGAIN="harness-test: 1 failed\n" or_parts report && [ "$(or_more | wc -l)" = 1 ]'
check "one retry, sections: a check that the second run does not ask is red still" \
  eval '! OR_AGAIN="${or_asked/20-staging 1 123/20-staging 1 124}" or_parts report && grep -q "20-staging was not asked the same checks again" "$OR/said" && or_none'
check "one retry, sections: ... and so is one of two of one name" eval '! OR_AGAIN="${or_asked/31-queue 1/31-queue 2}" or_parts report && or_none'
or_unretried() { ! OR_PART="$1" or_parts report && [ -z "$(or_more)" ]; }
check "one retry, sections: a failure outside every section is not tried again" or_unretried 'harness-test: failed end a helper is missing\nharness-test: 1 failed\n'
check "one retry, sections: a part that did not come to its end is not" or_unretried 'FAIL b\nharness-test: failed 31-queue b\n'
check "one retry, sections: a failure not told by name is not" or_unretried 'harness-test: failed 31-queue b\nharness-test: 2 failed\n'
unset OR_PART OR_AGAIN
check "one retry, sections: these tests say which section a check failed in" \
  eval '(HT_NOW=20-x HT_FAILED="" fails=0; bad "a check" 2>/dev/null; [ "$HT_FAILED" = "20-x a check"$'"'\\n'"' ])'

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
check "one retry, builds: a job without the switch, which could not record it, has one attempt" test "$(or_build '' 'toomanyrequests: slow down')" = "1 1"
or_unrecorded() { [ "$(OR_OUT= or_build report 'toomanyrequests: slow down')" = "2 1" ] && grep -q "could not be recorded, so it fails" "$OR/said"; }
check "one retry guard, builds: reported with nowhere to put it: red" or_unrecorded
rm -rf "$OR"
fake_reset
