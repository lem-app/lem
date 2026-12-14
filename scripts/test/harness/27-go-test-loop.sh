#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 27: go-test-loop.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 27. scripts/go-test.sh: the full run, the inner loop, the build cache ------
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
  bash -c 'for s in "go vet ./..." "go test -c -o" "node --test" "go test -race -count=1" \
    "-tags lem_testkeys ./internal/release" "go test -count=1 \"\$@\" ./..."; do grep -qF -- "$s" "$1" || exit 1; done' _ "$FAKE/calls"
check "go-test: no arguments: no inner loop" not_called "inner loop"
gorun -v
check "go-test: flags without a selection: still the full run" called "go vet ./..."
gorun -run TestFoo ./internal/cp/
check "go-test: -run and a package: the inner loop, saying what it skipped" called "skipped gofmt, go vet, darwin/arm64"
check "go-test: the inner loop runs no vet" not_called "go vet ./..."
check "go-test: the inner loop keeps -count=1" called 'go test -count=1 "$@"'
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

# The persistent volume is the inner loop's alone: whatever a run leaves in
# it must never be an input to the full run, the gate's check.
gorun
check "go-test: the full run, locally: no persistent cache volume" not_called "type=volume"
check "go-test: the full run, locally: no volume is created" not_called "volume create"
LEM_GO_TEST_RACE=cp gorun -run TestFoo
check "go-test: LEM_GO_TEST_RACE=cp, even with a selection: no persistent cache volume" not_called "type=volume"
LEM_GO_TEST_TMUX=3.8a gorun -run TestFoo
check "go-test: LEM_GO_TEST_TMUX, even with a selection: no persistent cache volume" not_called "type=volume"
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
/work/bin/docker "$@"
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --env) export "${2?}"; shift 2 ;;
    sh) shift; break ;;
    *) shift ;;
  esac
done
exec sh "$@"
DOCKER
cat >"$GB/go" <<'GO'
#!/usr/bin/env bash
echo "go $*" >>/tmp/gocalls
case "$1 ${2:-}" in
  "list -f") echo example/ok; echo; echo example/also; [ -z "${GO_LINK_FAIL:-}" ] || echo example/bad ;;
  "test -c")
    [ "$5" = example/bad ] && { echo "link failed: $5" >&2; exit 1; }
    : >"$4"; echo "$4" >>/tmp/golinked ;;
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
    grep -qx "go test -count=1 ./..." /tmp/gocalls'
check "go-test: each darwin test binary is deleted once linked" \
  bash -c '[ -s /tmp/golinked ] && while read -r f; do [ ! -e "$f" ] || exit 1; done </tmp/golinked'
check "go-test: the darwin links run at most nproc at once" called 'xargs -P "$(nproc)"'
rc=0
gofull GO_LINK_FAIL=1 || rc=$?
check "go-test: a failing darwin link fails the run, before any test" \
  bash -c '[ "$1" != 0 ] && grep -q "link failed: example/bad" /tmp/gorun.out && ! grep -q "^go test -count=1" /tmp/gocalls' _ "$rc"
gorace() { gofull LEM_GO_TEST_RACE="$1" && sed -n 's/^go test -race -count=1 //p' /tmp/gocalls | tr ' ' '\n' | sort; }
GO_RACE_ALL="./cmd/lem/... ./internal/cp/... ./internal/engine/devstate/... ./internal/engine/display/... ./internal/engine/enroll/... ./internal/engine/host/... ./internal/engine/resources/... ./internal/engine/session/... ./internal/install/... ./internal/protocol/... ./internal/release/..."
race_split_ok() {
  local all cp engine
  all="$(gorace 1)" && cp="$(gorace cp)" && engine="$(gorace engine)" || return 1
  [ "$all" = "$(tr ' ' '\n' <<<"$GO_RACE_ALL" | sort)" ] && [ -n "$cp" ] && [ -n "$engine" ] &&
    [ -z "$(comm -12 <(echo "$cp") <(echo "$engine"))" ] && [ "$(sort <<<"$cp"$'\n'"$engine")" = "$all" ]
}
check "go-test: LEM_GO_TEST_RACE=cp and =engine split the full run's race pass, each package once" race_split_ok
