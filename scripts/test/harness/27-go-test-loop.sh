#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Against the fake docker: what the test container is asked to run.
gorun() { # arguments to go-test.sh; the docker calls go to $FAKE/calls
  fake_reset
  echo "$REPO" >"$FAKE/volume_checkout"
  bash scripts/go-test.sh "$@" >/tmp/gorun.out 2>&1
}
called() { grep -qF -- "$1" "$FAKE/calls"; }
not_called() { ! grep -qF -- "$1" "$FAKE/calls"; }

gorun
check "go-test: no arguments: the full run (vet, darwin, node, race, test keys)" \
  bash -c 'for s in "go vet ./..." "go test -c -o" "node --test" "go_split \"\$RACE_PKGS\" \"\$HALVED\" -race -count=1" \
    "go_tests \"./internal/release/..." "go_split ./... \"\$HALVED\" -count=1 -timeout \"\$TEST_TIMEOUT\" \"\$@\""; do grep -qF -- "$s" "$1" || exit 1; done' _ "$FAKE/calls"
check "go-test: no arguments: no inner loop" not_called "inner loop"
gorun -v
check "go-test: flags without a selection: still the full run" called "go vet ./..."
gorun -run TestFoo ./internal/cp/
check "go-test: -run and a package: the inner loop, saying what it skipped" called "skipped go vet, darwin/arm64"
check "go-test: the inner loop runs no vet" not_called "go vet ./..."
check "go-test: the inner loop keeps -count=1" called 'go test -count=1 -timeout "$TEST_TIMEOUT" "$@"'
check "go-test: the inner loop tests the named package, not ./..." \
  grep -q -- ' go-test -run TestFoo \./internal/cp/$' "$FAKE/calls"
gorun -run TestFoo
check "go-test: -run alone: the inner loop over ./..." \
  grep -q -- ' go-test -run TestFoo \./\.\.\.$' "$FAKE/calls"
gorun ./internal/protocol/
check "go-test: a package alone: the inner loop" called "inner loop"

gorun ./...
check "go-test: ./... alone: the full run, not the inner loop" called "go vet ./..."
check "go-test: ./... alone: not passed on (the race pass would cover the module)" \
  not_called ' go-test ./...'

# The browser runtime's unit tests alone: node, no Go, and no network made.
node_only() { called "$1" && not_called "network create" && not_called "go test" && not_called "type=volume"; }
gorun ./internal/control/web/test/label-sw.test.mjs
check "go-test: a file of the runtime's unit tests: node on it alone, with no network" \
  node_only "node --test internal/control/web/test/label-sw.test.mjs"
check "go-test: ... in a container with none, held to the run's CPUs and memory" \
  grep -qE -- "^run .*--network none .*--cpus [0-9]+ .*GOMAXPROCS=.* node --test" "$FAKE/calls"
gorun --test-name-pattern=wipe internal/control/web/test/
check "go-test: their directory: node on all of them, its own arguments passed on" \
  node_only "node --test --test-name-pattern=wipe internal/control/web/test/*.test.mjs"
check "go-test: ... and shown in the line that says what runs" \
  grep -qF "==> node --test --test-name-pattern=wipe internal/control/web/test/" /tmp/gorun.out
gorun ./internal/control/web/test/...
check "go-test: their directory with /...: the same tests, not a Go pattern that matches nothing" \
  node_only "node --test internal/control/web/test/*.test.mjs"
# Each of these ends well in node with no test run, or takes the file's name for its value.
for a in -v --version --test-only --test-name-pattern --test-name-pattern= -p other.mjs; do
  rc=0; gorun "$a" ./internal/control/web/test/label-sw.test.mjs || rc=$?
  check "go-test: $a with those tests: refused by name, and nothing is built or run" \
    eval '[ "$rc" = 2 ] && grep -qF -- "go-test: $a does not go with" /tmp/gorun.out && not_called "node --test" && not_called "buildx build"'
done
for a in -h --help; do
  rc=0; gorun "$a" ./internal/control/web/test/label-sw.test.mjs || rc=$?
  check "go-test: $a with those tests: the calls, and nothing is built or run" \
    eval '[ "$rc" = 0 ] && grep -qF "go-test.sh" /tmp/gorun.out && not_called "node --test" && not_called "buildx build"'
done
rc=0; gorun ./internal/control/web/test ./internal/cp/ || rc=$?
check "go-test: Go tests and those in one run: refused" eval '[ "$rc" = 2 ] && not_called "node --test" && not_called "go test"'

# The persistent volume is the inner loop's alone: whatever a run leaves in
# it must never be an input to the full run, the gate's check.
gorun
check "go-test: the full run, locally: no persistent cache volume" not_called "type=volume"
check "go-test: the full run, locally: no volume is created" not_called "volume create"
LEM_GO_TEST_RACE=cp gorun -run TestFoo
check "go-test: LEM_GO_TEST_RACE=cp, even with a selection: no persistent cache volume" not_called "type=volume"
LEM_GO_TEST_RACE=engine gorun -run TestFoo
check "go-test: LEM_GO_TEST_RACE=engine, even with a selection: no persistent cache volume" not_called "type=volume"
gorun -run TestFoo ./internal/cp/
check "go-test: the inner loop, locally: the checkout's cache volume on GOCACHE" \
  called "type=volume,src=lem-go-cache-$LEM_CHECKOUT_ID,dst=/home/lem/.cache/go-build"
check "go-test: the inner loop says how to remove the volume" \
  grep -qF "docker volume rm lem-go-cache-$LEM_CHECKOUT_ID" /tmp/gorun.out
fake_reset
echo "$REPO" >"$FAKE/volume_checkout"
GITHUB_ACTIONS=true LEM_BUILDER=lem bash scripts/go-test.sh -run TestFoo >/tmp/gorun.out 2>&1
check "go-test: the inner loop on CI: no cache volume" not_called "type=volume"
fake_reset
echo /elsewhere >"$FAKE/volume_checkout"
rc=0
bash scripts/go-test.sh -run TestFoo >/tmp/gorun.out 2>&1 || rc=$?
check "go-test: a cache volume of another checkout's is refused before any run" \
  bash -c '[ "$1" = 1 ] && grep -q "is not this checkout" /tmp/gorun.out && ! grep -q "^run " "$2"' _ "$rc" "$FAKE/calls"

# The full run's container script itself, run here: the docker below runs
# its `sh -c` with fake go, gofmt and node, so the darwin links' exit counts.
GB=/work/bin-gotest
mkdir -p "$GB"
cat >"$GB/docker" <<'DOCKER'
#!/usr/bin/env bash
[ "$1" = run ] || exec /work/bin/docker "$@"
# Recorded only: the input is the sh below's, as it is the container's.
/work/bin/docker "$@" </dev/null
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --env) export "${2?}"; shift 2 ;;
    sh) shift; break ;;
    *) shift ;;
  esac
done
GO_AGAIN="$(mktemp -d)/again" exec sh "$@"
DOCKER
cat >"$GB/go" <<'GO'
#!/usr/bin/env bash
[ "${2:-}" != -json ] || set -- test "${@:3}"
echo "go $*" >>/tmp/gocalls
case "$1 ${2:-}" in
  "list -f") echo example/ok; echo; echo example/also; [ -z "${GO_LINK_FAIL:-}" ] || echo example/bad ;;
  "test -c")
    [ "$5" = example/bad ] && { echo "link failed: $5" >&2; exit 1; }
    : >"$4"; echo "$4" >>/tmp/golinked ;;
  # A pattern's packages: resources/... holds the two the holder's job takes,
  # and it and cp/... some that run in halves.
  "list "*)
    shift
    for p in "$@"; do
      case "$p" in
        ./internal/engine/resources/...) printf '%s\n' ./internal/engine/resources ./internal/engine/resources/ptyholder ./internal/engine/resources/screen ./internal/engine/resources/state ;;
        ./internal/cp/...) printf '%s\n' ./internal/cp ./internal/cp/live ;;
        ./...) printf '%s\n' ./cmd/lem ./internal/cp ./internal/cp/live ./internal/engine/host ./internal/engine/resources/ptyholder ./internal/engine/resources/screen ;;
        *) echo "${p%/...}" ;;
      esac
    done ;;
  "test -race" | "test -count=1")
    case "$*" in
      *" -list "*) [ -n "${GO_NO_TESTS:-}" ] || printf '%s\n' TestA TestB TestC FuzzD ExampleE BenchmarkF ${GO_EXTRA_NAME:-}; printf 'ok  \t%s\t0.1s\n' "${!#}" ;;
      *" -run "*) [ -z "${GO_SHARD_FAIL:-}" ] || case "$*" in *"$GO_SHARD_FAIL"*) echo "--- FAIL: $GO_SHARD_FAIL"; exit 1 ;; esac
        echo "ok  ${!#} half" ;;
    esac ;;
esac
exit 0
GO
printf '#!/bin/sh\nexit 0\n' >"$GB/gofmt"
cp "$GB/gofmt" "$GB/node"
chmod +x "$GB/docker" "$GB/go" "$GB/gofmt" "$GB/node"
gofull() { # environment assignments for the run
  fake_reset
  rm -f /tmp/gocalls /tmp/golinked
  env PATH="$GB:$PATH" LEM_GO_TEST_RACE=0 "$@" bash scripts/go-test.sh >/tmp/gorun.out 2>&1
}
gofull
check "go-test: the full run's darwin links, all passing: the run goes on to the tests" \
  bash -c '[ "$(grep -c "^go test -c -o" /tmp/gocalls)" = 2 ] && grep -q "test binaries linked: 2 packages" /tmp/gorun.out &&
    grep -qx "go test -count=1 -timeout 30m ./cmd/lem ./internal/cp" /tmp/gocalls'
check "go-test: each darwin test binary is deleted once linked" \
  bash -c '[ -s /tmp/golinked ] && while read -r f; do [ ! -e "$f" ] || exit 1; done </tmp/golinked'
rc=0
gofull GO_LINK_FAIL=1 || rc=$?
check "go-test: a failing darwin link fails the run, before any test" \
  bash -c '[ "$1" != 0 ] && grep -q "link failed: example/bad" /tmp/gorun.out && ! grep -q "^go test -count=1" /tmp/gocalls' _ "$rc"
gorace() { gofull LEM_GO_TEST_RACE="$1" && sed -n 's/^go test -race -count=1 -timeout 15m //p' /tmp/gocalls | grep -v '^-list ' | tr ' ' '\n' | grep -v '^-run$' | grep -v '^^(' | expand_pkgs; }
expand_pkgs() { # patterns, one a line: their packages as the fake go lists them, each once
  local p
  while read -r p; do
    case "$p" in
      ./internal/engine/resources/...) printf '%s\n' ./internal/engine/resources ./internal/engine/resources/ptyholder ./internal/engine/resources/screen ./internal/engine/resources/state ;;
      ./internal/cp/...) printf '%s\n' ./internal/cp ./internal/cp/live ;;
      ?*) echo "${p%/...}" ;;
    esac
  done | sort -u
}
GO_RACE_ALL="./cmd/lem/... ./internal/agentsetup/... ./internal/cp/... ./internal/engine/devstate/... ./internal/engine/dial/... ./internal/engine/display/... ./internal/engine/enroll/... ./internal/engine/gate/... ./internal/engine/host/... ./internal/engine/push/... ./internal/engine/resources/... ./internal/engine/session/... ./internal/install/... ./internal/protocol/... ./internal/release/..."
race_split_ok() {
  local all cp engine holder
  all="$(gorace 1)" && cp="$(gorace cp)" && engine="$(gorace engine)" && holder="$(gorace holder)" || return 1
  [ "$all" = "$(tr ' ' '\n' <<<"$GO_RACE_ALL" | expand_pkgs)" ] && [ -n "$cp" ] && [ -n "$engine" ] &&
    [ "$holder" = "$(printf '%s\n' ./internal/engine/resources/ptyholder ./internal/engine/resources/screen)" ] &&
    [ -z "$(comm -12 <(echo "$cp") <(echo "$engine"))" ] && [ -z "$(comm -12 <(echo "$cp") <(echo "$holder"))" ] &&
    [ -z "$(comm -12 <(echo "$engine") <(echo "$holder"))" ] && [ "$(sort <<<"$cp"$'\n'"$engine"$'\n'"$holder")" = "$all" ]
}
check "go-test: LEM_GO_TEST_RACE=cp, =engine and =holder split the full run's race pass, each package once" race_split_ok
# The packages that take minutes: each in two processes, every test, fuzz
# target and example of its list in exactly one of them, no benchmark.
halves_ok() { # LEM_GO_TEST_RACE, go test's flags, the packages
  local p runs got
  gofull LEM_GO_TEST_RACE="$1" || return 1
  for p in "${@:3}"; do
    runs="$(grep -F "go test $2 -run " /tmp/gocalls | awk -v p="$p" '$NF == p')"
    [ "$(grep -c . <<<"$runs")" = 2 ] || return 1
    got="$(sed -E 's/.* -run \^\(([^)]*)\)\$ .*/\1/' <<<"$runs" | tr '|' '\n' | sort)"
    [ "$got" = "$(printf '%s\n' ExampleE FuzzD TestA TestB TestC)" ] || return 1
  done
  [ "$(grep -F "go test $2 -run " /tmp/gocalls | wc -l)" = "$((2 * ($# - 2)))" ]
}
GO_HOLDER="./internal/engine/resources/ptyholder ./internal/engine/resources/screen"
check "go-test: LEM_GO_TEST_RACE=holder runs each package in two halves, every test once" halves_ok holder "-race -count=1 -timeout 15m" $GO_HOLDER
check "go-test: ... =engine the host package" halves_ok engine "-race -count=1 -timeout 15m" ./internal/engine/host
check "go-test: ... =cp the live package" halves_ok cp "-race -count=1 -timeout 15m" ./internal/cp/live
check "go-test: ... and the full run without them all four" halves_ok 0 "-count=1 -timeout 30m" $GO_HOLDER ./internal/engine/host ./internal/cp/live
# LEM_GO_TEST_SLOW: what the two jobs of a pass run is what the pass does.
pass_tests() { # LEM_GO_TEST_RACE, go test's flags, LEM_GO_TEST_SLOW: the packages and halves go test was given
  gofull LEM_GO_TEST_RACE="$1" LEM_GO_TEST_SLOW="$3" || return 1
  sed -n "s/^go test $2 //p" /tmp/gocalls | grep -v '^-list ' | sed 's/^\(-run [^ ]*\) /\1+/; s/^-run /-run+/' | tr ' ' '\n'
}
slow_split_ok() { # LEM_GO_TEST_RACE, go test's flags
  local all rest slow
  all="$(pass_tests "$1" "$2" 1)" && rest="$(pass_tests "$1" "$2" 0)" && slow="$(pass_tests "$1" "$2" only)" || return 1
  [ -n "$rest" ] && [ -n "$slow" ] && ! grep -q -- -run <<<"$rest" && ! grep -qv -- -run <<<"$slow" && [ "$(sort <<<"$rest"$'\n'"$slow")" = "$(sort <<<"$all")" ]
}
check "go-test: LEM_GO_TEST_SLOW=0 and =only split the run without the race pass" slow_split_ok 0 "-count=1 -timeout 30m"
check "go-test: ... and the control plane's race pass" slow_split_ok cp "-race -count=1 -timeout 15m"
slow_builds() { gofull LEM_GO_TEST_SLOW=0 && grep -qx "go vet ./..." /tmp/gocalls && grep -q -- "-tags lem_testkeys" /tmp/gocalls; }
check "go-test: ... the build, vet and the test-key pass stay in the first" slow_builds
slow_refused() { ! gofull "$@" && [ ! -s /tmp/gocalls ]; }
check "go-test: LEM_GO_TEST_SLOW takes no other value, and no pass that has no second job" \
  eval 'slow_refused LEM_GO_TEST_SLOW=2 && slow_refused LEM_GO_TEST_RACE=engine LEM_GO_TEST_SLOW=0 && slow_refused LEM_GO_TEST_RACE=1 LEM_GO_TEST_SLOW=only'
own_run() { # the caller's -run is the one that holds
  fake_reset
  rm -f /tmp/gocalls
  env PATH="$GB:$PATH" LEM_GO_TEST_RACE=cp bash scripts/go-test.sh -run TestA >/tmp/gorun.out 2>&1 &&
    grep -qx "go test -race -count=1 -timeout 15m -run TestA .*./internal/cp/live.*" /tmp/gocalls && ! grep -q -- "-list" /tmp/gocalls
}
check "go-test: a race pass with a -run of the caller's runs no halves" own_run
half_fails() {
  local rc=0
  gofull LEM_GO_TEST_RACE=holder GO_SHARD_FAIL=TestB || rc=$?
  [ "$rc" != 0 ] && grep -q -- "--- FAIL: TestB" /tmp/gorun.out && grep -q "half" /tmp/gorun.out
}
check "go-test: a failing half fails the holder's run, and the other half's output is still shown" half_fails
no_tests() { local rc=0; gofull LEM_GO_TEST_RACE=holder GO_NO_TESTS=1 || rc=$?; [ "$rc" != 0 ] && grep -q "lists no test" /tmp/gorun.out; }
check "go-test: a holder package that lists no test fails the run" no_tests
# A test whose name is past ASCII runs in a half like any other; a listed
# line that is no test name fails the run rather than be left out.
odd_name() {
  gofull LEM_GO_TEST_RACE=holder GO_EXTRA_NAME=TestÄrger || return 1
  [ "$(grep -F "go test -race -count=1 -timeout 15m -run " /tmp/gocalls | grep -c 'TestÄrger')" = 2 ]
}
check "go-test: a test named past ASCII runs in the holder's halves" odd_name
odd_line() { local rc=0; gofull LEM_GO_TEST_RACE=holder GO_EXTRA_NAME=not-a-test || rc=$?; [ "$rc" != 0 ] && grep -q "lists what is no test name" /tmp/gorun.out; }
check "go-test: a listed line that is no test name fails the holder's run" odd_line
# go test's own limit fails a stuck binary with its stacks before the job's
# limit kills it with none: below the race jobs' 20 minutes, with room for
# the build before it.
race_limit_ok() {
  local m job
  m="$(sed -n 's/^RACE_TIMEOUT=\([0-9][0-9]*\)m$/\1/p' scripts/go-test.sh)"
  [ -n "$m" ] || return 1
  for job in go-race-cp go-race-cp-live go-race-engine go-race-holder; do
    [ "$(awk -v j="  $job:" '$0 == j {f = 1; next} f && /^  [a-z]/ {f = 0} f && /timeout-minutes:/ {print $2}' .github/workflows/go.yml)" -ge "$((m + 3))" ] || return 1
  done
  [ "$m" -ge 10 ] && grep -c -- '-timeout "$RACE_TIMEOUT"' scripts/go-test.sh | grep -x 2 >/dev/null
}
check "go-test: the race pass's limit sits below each race job's, with room, and every race run has it" race_limit_ok
