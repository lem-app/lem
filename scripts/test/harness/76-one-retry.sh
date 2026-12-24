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

# scripts/lib/go-tests.sh, in the shell the containers have, with a go that
# says what $OR/say/<n> holds at its n-th call and fails unless that ends in ok.
cat >"$OR/bin/go" <<'EOF2'
#!/bin/sh
echo "$*" >>/tmp/or/calls
n=$(wc -l </tmp/or/calls)
cat "/tmp/or/say/$n" 2>/dev/null || exit 1
tail -n 1 "/tmp/or/say/$n" | grep -q '^ok'
EOF2
chmod +x "$OR/bin/go"
or_go() { # what go says at each call: the status, the calls after the first in $OR/again
  local i=0 rc=0 t
  rm -f "$OR/calls" "$OR"/say/*
  for t; do i=$((i + 1)); printf -- "$t" >"$OR/say/$i"; done
  PATH="$OR/bin:$PATH" sh -c '. scripts/lib/go-tests.sh; set -e; go_tests_begin; go_tests "./a ./b" -race -count=1 -timeout 15m' >"$OR/said" 2>&1 || rc=$?
  sed 1d "$OR/calls" >"$OR/again"
  return "$rc"
}
or_is() { local want="$1" rc=0; shift; or_go "$@" || rc=$?; [ "$rc" = "$want" ]; }
F1='--- FAIL: TestA (0.1s)\n    x\n--- FAIL: TestB (0.1s)\n    --- FAIL: TestB/sub (0.1s)\nFAIL\nFAIL\tm/a\t0.3s\nok\tm/b\t0.1s\nFAIL\n'
P1='--- PASS: TestA (0.1s)\n--- PASS: TestB (0.1s)\nPASS\nok\tm/a\t0.2s\n'
check "one retry, Go: a green run is one run" eval 'or_is 0 "ok\tm/a\t1s\n" && [ ! -s "$OR/again" ]'
check "one retry, Go: failed, then passed: told by 90 and by name, never by 0" eval 'or_is 90 "$F1" "$P1" && [ "$(grep "^lem-retried: " "$OR/said" | paste -sd,)" = "lem-retried: m/a TestA,lem-retried: m/a TestB" ]'
check "one retry, Go: ... the failed tests alone, of that package, under the same flags" \
  test "$(cat "$OR/again")" = 'test -race -count=1 -timeout 15m -v -run ^(TestA|TestB)$ m/a'
check "one retry, Go: failed twice is red, after two runs and no more" eval 'or_is 1 "$F1" "$F1" "$P1" && [ "$(wc -l <"$OR/calls")" = 2 ]'
check "one retry, Go: one of two fails again: red" or_is 1 "$F1" '--- PASS: TestA (0.1s)\n--- FAIL: TestB (0.1s)\nFAIL\nFAIL\tm/a\t0.2s\n'
check "one retry, Go: a test skipped on its retry did not pass" or_is 1 "$F1" '--- PASS: TestA (0.1s)\n--- SKIP: TestB (0.1s)\nPASS\nok\tm/a\t0.2s\n'
check "one retry, Go: a retry that ran no test is no pass" or_is 1 "$F1" 'testing: warning: no tests to run\nPASS\nok\tm/a\t0.2s\n'
or_never() { # what it says, what go said
  or_is 1 "$2" "$P1" "$P1" && [ ! -s "$OR/again" ] && grep -qF "not tried again: $1" "$OR/said"
}
check "one retry, Go: a data race is never tried again" or_never "a data race in m/a" \
  'WARNING: DATA RACE\nRead at\n--- FAIL: TestA (0.1s)\n    testing.go:1: race detected during execution of test\nFAIL\nFAIL\tm/a\t0.3s\nFAIL\n'
check "one retry, Go: ... nor beside a package that only failed" or_never "a data race in m/b" \
  '--- FAIL: TestA (0.1s)\nFAIL\nFAIL\tm/a\t0.3s\nWARNING: DATA RACE\n--- FAIL: TestC (0.1s)\nFAIL\nFAIL\tm/b\t0.3s\nFAIL\n'
check "one retry, Go: a package that did not build is not" or_never "m/a did not build" '# m/a\nx.go:1: undefined: y\nFAIL\tm/a [build failed]\nFAIL\n'
check "one retry, Go: a panic, which leaves tests unrun, is not" or_never "m/a ended before its last test" \
  '--- FAIL: TestA (0.1s)\npanic: boom\n\tm/a.go:1\nFAIL\tm/a\t0.3s\nFAIL\n'
check "one retry, Go: a time limit is not" or_never "m/a ended before its last test" \
  'panic: test timed out after 15m0s\n\trunning tests:\n\t\tTestA (15m)\n\tx\nFAIL\tm/a\t900.1s\nFAIL\n'
check "one retry, Go: a failure that names no test is not" or_never "m/a failed and named no test" 'leaked\nFAIL\nFAIL\tm/a\t0.3s\nFAIL\n'
check "one retry, Go: a log cut off is not" or_never "the log ends inside a package" '--- FAIL: TestA (0.1s)\n    x\n'
check "one retry, Go: a go that says nothing is not" or_never "no test is named" 'go: no such tool\n'
check "one retry, Go: a name that is a pattern is not" or_never "a failure named .*" '--- FAIL: .* (0.1s)\nFAIL\nFAIL\tm/a\t0.3s\nFAIL\n'
or_mutant() { # sed script, then or_never's arguments: with that rule out of go-tests.sh it is tried again
  local keep rc=0
  keep="$(cat scripts/lib/go-tests.sh)"
  sed -i "$1" scripts/lib/go-tests.sh
  [ "$keep" != "$(cat scripts/lib/go-tests.sh)" ] || rc=1
  or_never "${@:2}" && rc=1
  printf '%s\n' "$keep" >scripts/lib/go-tests.sh
  return "$rc"
}
check "one retry guard, Go: without its rule a race would be tried again" or_mutant '/WARNING: DATA RACE/d' "a data race in m/a" \
  'WARNING: DATA RACE\n--- FAIL: TestA (0.1s)\n--- FAIL: TestB (0.1s)\nFAIL\nFAIL\tm/a\t0.3s\nFAIL\n'
check "one retry guard, Go: without its rule a panic would be" or_mutant '/before != "FAIL"/d' "m/a ended before its last test" \
  '--- FAIL: TestA (0.1s)\n--- FAIL: TestB (0.1s)\npanic: boom\nFAIL\tm/a\t0.3s\nFAIL\n'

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
OK90='--- FAIL: TestA (0.1s)\n    why\nlem-retried: github.com/lem-app/lem/internal/x TestA\n'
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
[ "$OR_AGAIN" = 'harness-test: 0 failed\n' ]
EOF2
or_parts() { # PASS: harness-test.sh's status
  fake_reset
  echo 'Driver: docker' >"$FAKE/driver"
  rm -rf "$OR/out" "$OR/runs"
  env -u LEM_BUILDER -u LEM_HARNESS_BUDGET GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY= PATH="$OR/bin:$PATH" LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="$OR/out" \
    bash scripts/harness-test.sh >"$OR/said" 2>&1
}
or_more() { sed 1,4d "$OR/runs"; }
export OR_PART='FAIL lock: asks nothing\nFAIL b\nharness-test: failed 20-staging lock: asks nothing\nharness-test: failed 31-queue b\nharness-test: 2 failed\n' OR_AGAIN='harness-test: 0 failed\n'
check "one retry, sections: failed, then green: green where reported, each check a record" \
  eval 'or_parts report && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"20-staging › lock: asks nothing\",\"31-queue › b\"]" ]'
check "one retry, sections: ... the failed sections alone, in one container without a network" \
  eval '[ "$(or_more | wc -l)" = 1 ] && or_more | grep -- "--network none .* scripts/test/harness-test.sh 20-staging 31-queue$" >/dev/null'
check "one retry, sections: ... red elsewhere" not or_parts strict
check "one retry, sections: failed twice is red, after one retry" eval '! OR_AGAIN="harness-test: 1 failed\n" or_parts report && [ "$(or_more | wc -l)" = 1 ]'
or_unretried() { ! OR_PART="$1" or_parts report && [ -z "$(or_more)" ]; }
check "one retry, sections: a failure outside every section is not tried again" or_unretried 'harness-test: failed end a helper is missing\nharness-test: 1 failed\n'
check "one retry, sections: a part that did not come to its end is not" or_unretried 'FAIL b\nharness-test: failed 31-queue b\n'
check "one retry, sections: a failure not told by name is not" or_unretried 'harness-test: failed 31-queue b\nharness-test: 2 failed\n'
unset OR_PART OR_AGAIN
check "one retry, sections: these tests say which section a check failed in" \
  eval '(HT_NOW=20-x HT_FAILED="" fails=0; bad "a check" 2>/dev/null; [ "$HT_FAILED" = "20-x a check"$'"'\\n'"' ])'

# scripts/e2e.sh: the probe's failed tests, on the topology that is up.
sed -n '/^probe_again() {/,/^}$/p' scripts/e2e.sh >"$OR/probe.sh"
or_probe() { # PASS, the first log, the retry's log, its status
  rm -rf "$OR/out" "$OR/phases"; mkdir -p "$OR/lane"
  printf -- "$2" >"$OR/lane/probe.log"
  LEM_RETRIED_PASS="$1" LEM_RETRIED_OUT="$OR/out" OUT="$OR/lane" AGAIN="$3" CODE="$4" bash -c 'set -euo pipefail
    . scripts/lib/retried.sh; . scripts/lib/go-tests.sh; . /tmp/or/probe.sh
    phase() { echo "$*" >>/tmp/or/phases; printf -- "$AGAIN" >"$OUT/$1.log"; [ "$CODE" = 0 ] || rc=1; }
    rc=1; if probe_again; then exit 0; fi; [ "$rc" = 1 ] && exit 1; exit 1' >"$OR/said" 2>&1
}
PF='=== RUN   TestSharing\n--- FAIL: TestSharing (9.1s)\n    --- FAIL: TestSharing/view (9.0s)\n--- PASS: TestApp (1s)\nFAIL\n'
check "one retry, probe: failed, then passed: green where reported, and recorded" \
  eval 'or_probe report "$PF" "--- PASS: TestSharing (9s)\nPASS\n" 0 && [ "$(or_rows "$OR/out" "map(.test)")" = "[\"e2e/probe › TestSharing\"]" ]'
check "one retry, probe: ... the failed test alone, once" test "$(cat "$OR/phases")" = 'probe-again probe -test.v -test.timeout 45m -test.run ^(TestSharing)$'
check "one retry, probe: ... red elsewhere" not or_probe strict "$PF" '--- PASS: TestSharing (9s)\nPASS\n' 0
check "one retry, probe: failed twice is red" not or_probe report "$PF" "$PF" 1
check "one retry, probe: a panic is not tried again" eval '! or_probe report "--- FAIL: TestSharing (9.1s)\npanic: x\n" "--- PASS: TestSharing (9s)\nPASS\n" 0 && [ ! -e "$OR/phases" ]'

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
image registry|ERROR: failed to solve: debian:x: failed to resolve source metadata for docker.io/library/debian:x: 403 Forbidden
image registry|#17 ERROR: failed to authorize: failed to fetch oauth token: unexpected status from POST request to https://auth.docker.io/token: 403 Forbidden
package mirror|#57 61.30 WARNING: fetching https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/APKINDEX.tar.gz: TLS: unspecified error
package mirror|E: Failed to fetch http://deb.debian.org/debian/x.deb  Connection failed
download|ERROR: failed to solve: process "/bin/sh -c curl -fsSL -o /x \"$URL\" && echo \"$SHA  /x\" | sha256sum -c -" did not complete successfully: exit code: 7
module proxy|go: m@v1: Get "https://proxy.golang.org/m/@v/v1.mod": dial tcp 1.2.3.4:443: connect: connection refused
docker daemon|ERROR: target playwright: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF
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
EOF2
check "one retry, builds: passed on its second attempt: green, and recorded as infrastructure with its cause" \
  eval '[ "$(or_build report "toomanyrequests: slow down")" = "2 0" ] && [ "$(or_rows "$OR/out" "map(.engine + \": \" + .test)")" = "[\"infrastructure: an image build: image registry\"]" ]'
check "one retry, builds: ... green on a pull request too, for no test was retried" test "$(or_build strict 'toomanyrequests: slow down')" = "2 0"
check "one retry, builds: one that is wrong is not tried again" eval '[ "$(or_build report "undefined: version")" = "1 1" ] && grep -q "not tried again" "$OR/said"'
or_unrecorded() { [ "$(OR_OUT= or_build report 'toomanyrequests: slow down')" = "2 1" ] && grep -q "could not be recorded, so it fails" "$OR/said"; }
check "one retry guard, builds: reported with nowhere to put it: red" or_unrecorded
rm -rf "$OR"
fake_reset
