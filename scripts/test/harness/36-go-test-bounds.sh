#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# go-test.sh's hold on the machine: the CPUs and memory of its container, the
# networks its dead runs left, and the addresses its own network takes. The
# docker below answers what the shared fake does not: the daemon's CPUs, memory and whether
# it can limit CPU time ($FAKE/ncpu), go-test's networks ($FAKE/gonets, "name|host label"), how many
# containers each holds ($FAKE/gonet_containers, "name count"), and a network
# create, refused as overlapping $FAKE/overlaps times or with
# $FAKE/create_error's words.
printf '#!/bin/sh\necho 128\n' >"$BIN/nproc"
chmod +x "$BIN/nproc"
GT=/work/bin-gobounds
mkdir -p "$GT"
cat >"$GT/docker" <<'DOCKER'
#!/usr/bin/env bash
F=/work/fake
case "$1 ${2:-}" in
  "info "*) echo "$*" >>"$F/calls"; cat "$F/ncpu" 2>/dev/null; exit 0 ;;
  "network ls")
    case "$*" in *"label=org.lem.harness=go-test"*) echo "$*" >>"$F/calls"; cat "$F/gonets" 2>/dev/null; exit 0 ;; esac ;;
  "network inspect")
    case "$*" in *.Containers*)
      echo "$*" >>"$F/calls"
      awk -v n="${!#}" '$1 == n {print $2; f = 1} END {exit !f}' "$F/gonet_containers" 2>/dev/null
      exit ;;
    esac ;;
  "network create")
    echo "$*" >>"$F/calls"
    [ ! -f "$F/create_error" ] || { cat "$F/create_error" >&2; exit 1; }
    left="$(cat "$F/overlaps" 2>/dev/null || echo 0)"
    if [ "$left" -gt 0 ]; then
      echo $((left - 1)) >"$F/overlaps"
      echo "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space" >&2
      exit 1
    fi
    exit 0 ;;
esac
exec /work/bin/docker "$@"
DOCKER
chmod +x "$GT/docker"
gb() { # environment assignments, then go-test.sh's arguments after --
  local -a envs=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  [ $# -eq 0 ] || shift
  : >"$FAKE/calls"
  echo "$REPO" >"$FAKE/volume_checkout"
  env PATH="$GT:$PATH" "${envs[@]}" bash scripts/go-test.sh "$@" >/tmp/gb.out 2>&1
}
gb_runs() { grep '^run ' "$FAKE/calls"; }
gb_run_has() { gb_runs | grep -F -- "$1" >/dev/null; }
gb_creates() { grep '^network create ' "$FAKE/calls"; }

# The bounds.
fake_reset
echo "128 269232209920 true" >"$FAKE/ncpu"
gb
check "go-test bounds: on 128 cores, 16 CPUs and 32g, swap no way around it" \
  gb_run_has '--cpus 16 --env GOMAXPROCS=16 --memory 32g --memory-swap 32g'
gb LEM_GO_TEST_CPUS=64 LEM_GO_TEST_MEMORY=96g
check "go-test bounds: LEM_GO_TEST_CPUS and LEM_GO_TEST_MEMORY override them" \
  gb_run_has '--cpus 64 --env GOMAXPROCS=64 --memory 96g --memory-swap 96g'
gb LEM_GO_TEST_MEMORY=0
check "go-test bounds: LEM_GO_TEST_MEMORY=0 is no memory limit, the CPUs still bounded" \
  bash -c 'r="$(grep "^run " "$1")" && grep -qF -- "--cpus 16" <<<"$r" && ! grep -qF -- "--memory" <<<"$r"' _ "$FAKE/calls"
echo "4 16772579328 true" >"$FAKE/ncpu"
gb
check "go-test bounds: on 4 cores, all 4 (a hosted runner loses none)" gb_run_has '--cpus 4 --env GOMAXPROCS=4 '
gb_no_memory_limit() { ! gb_runs | grep -F -- "--memory" >/dev/null && grep -q "memory no limit (32g is not below" /tmp/gb.out; }
check "go-test bounds: 32g on a 16 GB machine bounds nothing: no limit passed, so the container keeps its swap" \
  gb_no_memory_limit
gb LEM_GO_TEST_MEMORY=8G
check "go-test bounds: a limit below the machine's memory is passed on, an upper-case suffix as Docker takes it" \
  gb_run_has '--memory 8G --memory-swap 8G'
gb LEM_GO_TEST_CPUS=64
check "go-test bounds: more CPUs asked for than there are: all there are" gb_run_has '--cpus 4 --env GOMAXPROCS=4 '
rm -f "$FAKE/ncpu"
mkdir -p /tmp/ht/gb-nproc
printf '#!/bin/sh\necho 2\n' >/tmp/ht/gb-nproc/nproc
chmod +x /tmp/ht/gb-nproc/nproc
gb PATH="/tmp/ht/gb-nproc:$GT:$PATH"
check "go-test bounds: a daemon that names no CPU count: this machine's, and the memory limit" \
  gb_run_has '--cpus 2 --env GOMAXPROCS=2 --memory 32g --memory-swap 32g'
echo "128 269232209920 false" >"$FAKE/ncpu"
gb
check "go-test bounds: a daemon that cannot limit CPU time: no --cpus it would refuse, GOMAXPROCS and memory still" \
  bash -c 'r="$(grep "^run " "$1")" && ! grep -qF -- "--cpus" <<<"$r" && grep -qF -- "--env GOMAXPROCS=16 --memory 32g" <<<"$r" &&
    grep -q "no --cpus" /tmp/gb.out' _ "$FAKE/calls"
mkdir -p /tmp/ht/gb-nohost
printf '#!/bin/sh\nexit 127\n' >/tmp/ht/gb-nohost/hostname
chmod +x /tmp/ht/gb-nohost/hostname
gb PATH="/tmp/ht/gb-nohost:$GT:$PATH"
check "go-test bounds: no hostname command: the run goes on, its network under uname's name" \
  bash -c 'grep "^network create " "$1" | grep -qF -- "--label org.lem.go-test.host=$(uname -n) "' _ "$FAKE/calls"
echo "128 269232209920 true" >"$FAKE/ncpu"
gb_modes_bounded() {
  gb LEM_GO_TEST_RACE=cp && gb_run_has '--cpus 16 --env GOMAXPROCS=16 --memory 32g' &&
    gb -- -run '^$' -fuzz '^FuzzStream$' ./internal/engine/resources/screen/ &&
    gb_run_has '--cpus 4 --env GOMAXPROCS=4 --memory 32g'
}
check "go-test bounds: the race runs are bounded too, and an inner-loop run (a fuzz run is one) to 4 CPUs" gb_modes_bounded
gb_more() { gb LEM_GO_TEST_CPUS=16 -- -run Foo ./internal/cp/ && gb_run_has '--cpus 16 --env GOMAXPROCS=16 '; }
check "go-test bounds: ... or to what LEM_GO_TEST_CPUS says" gb_more
gb_refused() { # the assignment
  local rc=0
  gb "$1" || rc=$?
  [ "$rc" = 2 ] && [ ! -s "$FAKE/calls" ]
}
gb_all_refused() { # the variable, then values
  local name="$1" v
  shift
  for v in "$@"; do gb_refused "$name=$v" || return 1; done
}
check "go-test bounds: LEM_GO_TEST_CPUS=0, a fraction or a word is refused before any docker call" \
  gb_all_refused LEM_GO_TEST_CPUS 0 1.5 many
check "go-test bounds: LEM_GO_TEST_MEMORY that is no size is refused before any docker call" \
  gb_all_refused LEM_GO_TEST_MEMORY lots 32gb g -1 1.5g 5m 6291455 1k
gb_sizes_taken() {
  local v
  for v in 6m 6291456 16G 2048M 64g; do
    gb "LEM_GO_TEST_MEMORY=$v" && gb_run_has "--memory $v --memory-swap $v" || return 1
  done
}
check "go-test bounds: Docker's least (6m), bytes and upper-case suffixes are taken" gb_sizes_taken
check "go-test bounds: the darwin links run as many at once as the run has CPUs, not the machine's" \
  bash -c 'grep -qF "xargs -P \"\$GOMAXPROCS\"" scripts/go-test.sh && ! grep -qF "\$(nproc)\" -n 1" scripts/go-test.sh'

# The networks of runs that are gone.
gb_dead=()
for _ in 1 2 3 4; do
  true &
  gb_dead+=("$!")
  wait "$!"
done
sleep 300 &
gb_live=$!
gb_host="$(hostname)"
fake_reset
echo "128 269232209920 true" >"$FAKE/ncpu"
cat >"$FAKE/gonets" <<NETS
lem-go-test-${gb_dead[0]}|$gb_host
lem-go-test-${gb_dead[1]}|
lem-go-test-$gb_live|$gb_host
lem-go-test-${gb_dead[2]}|$gb_host
lem-go-test-${gb_dead[3]}|another-host
lem-go-test-|$gb_host
lem-go-test-box|$gb_host
lem-rt-box-1|$gb_host
NETS
for n in "${gb_dead[0]}" "${gb_dead[1]}" "$gb_live" "${gb_dead[3]}"; do echo "lem-go-test-$n 0"; done >"$FAKE/gonet_containers"
printf '%s\n' "lem-go-test-${gb_dead[2]} 1" "lem-go-test-box 0" "lem-rt-box-1 0" >>"$FAKE/gonet_containers"
gb
gb_removed() { grep -qxF "REMOVAL: network rm $1" "$FAKE/calls"; }
gb_kept() { ! gb_removed "$1"; }
check "go-test networks: an empty one whose process is gone is removed at the next start" gb_removed "lem-go-test-${gb_dead[0]}"
check "go-test networks: one from before the host label, empty and its process gone, is removed too" \
  gb_removed "lem-go-test-${gb_dead[1]}"
check "go-test networks: a live run's, empty before its container starts, is kept" \
  gb_kept "lem-go-test-$gb_live"
check "go-test networks: one with a container attached is kept" gb_kept "lem-go-test-${gb_dead[2]}"
check "go-test networks: another host's, where the number names another process, is kept" \
  gb_kept "lem-go-test-${gb_dead[3]}"
# The run's own network, by its exit trap, is the third removal.
check "go-test networks: nothing not named for a process is removed, and only go-test's are listed" \
  bash -c '[ "$(grep -c "^REMOVAL: network rm" "$1")" = 3 ] && ! grep -q "^REMOVAL: network rm lem-\(rt\|go-test-box\)" "$1" &&
    grep -q "^network ls --filter label=org.lem.harness=go-test " "$1"' _ "$FAKE/calls"
fake_reset
echo "128 269232209920 true" >"$FAKE/ncpu"
echo "$REPO" >"$FAKE/volume_checkout"
# exec: the script runs as the process whose number the network carries.
env PATH="$GT:$PATH" bash -c 'echo "lem-go-test-$$|$(hostname)" >"$1/gonets"; echo "lem-go-test-$$ 0" >"$1/gonet_containers"
  exec bash scripts/go-test.sh -run TestFoo' _ "$FAKE" >/tmp/gb.out 2>&1
check "go-test networks: a gone run's that carries this run's own process number is removed, then made anew" \
  bash -c 'n="$(cut -d"|" -f1 "$1/gonets")" && [ "$(grep -n -m1 -xF "REMOVAL: network rm $n" "$1/calls" | cut -d: -f1)" -lt \
    "$(grep -n -m1 "^network create .* $n\$" "$1/calls" | cut -d: -f1)" ]' _ "$FAKE"
kill "$gb_live" 2>/dev/null
wait "$gb_live" 2>/dev/null

# The addresses are lem_pick_subnet's (23-subnet-reservations.sh). One that a
# run in another container took first is passed over.
fake_reset
echo "128 269232209920 true" >"$FAKE/ncpu"
export LEM_SUBNET_DIR=/tmp/ht/gb-subnets
gb_subnets() { gb_creates | sed -n 's/.* --subnet \([^ ]*\) .*/\1/p'; }
gb_named() { gb -- -run TestFoo && [[ "$(gb_subnets)" =~ ^10\.(4[89]|5[0-9]|6[0-3])\.[0-9]+\.0/24$ ]] && gb_run_has "--network lem-go-test-"; }
check "go-test subnet: its network is a /24 of the harnesses' range" gb_named
gb_passed_over() { # the first two asked for overlap
  echo 2 >"$FAKE/overlaps"
  gb -- -run TestFoo && [ "$(gb_subnets | sort -u | wc -l)" = 3 ] && gb_run_has "--network lem-go-test-"
}
check "go-test subnet: one that is taken after all: another" gb_passed_over
echo 99 >"$FAKE/overlaps"
rc=0
gb -- -run TestFoo || rc=$?
check "go-test subnet: ... and not for ever: it fails with the daemon's words, and no container runs" \
  bash -c '[ "$1" != 0 ] && grep -q "Pool overlaps" /tmp/gb.out && ! grep -q "^run " "$2" && [ "$(grep -c "^network create " "$2")" = 5 ]' _ "$rc" "$FAKE/calls"
echo 0 >"$FAKE/overlaps"
echo "Error response from daemon: network with name lem-go-test-1 already exists" >"$FAKE/create_error"
rc=0
gb -- -run TestFoo || rc=$?
check "go-test subnet: a create refused for another reason fails at once with the daemon's words" \
  bash -c '[ "$1" != 0 ] && grep -q "already exists" /tmp/gb.out && [ "$(grep -c "^network create " "$2")" = 1 ] && ! grep -q "^run " "$2"' _ "$rc" "$FAKE/calls"
unset LEM_SUBNET_DIR
check "go-test networks: a name another run holds: its network and container are not removed on the way out" \
  test "$(removals)" = 0
rm -f "$FAKE/create_error"

# Every go test go-test.sh runs names its own limit: go test's default of 10 minutes is shorter
# than the screen package takes on slower cores.
check "go-test limits: every go test it runs passes -timeout" \
  bash -c '! grep -nE "go test (-race )?-count=1" "$1" | grep -v -- "-timeout"' _ scripts/go-test.sh
rm -f "$BIN/nproc"
