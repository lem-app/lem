#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Build, vet and test the Go module in Docker; nothing builds or runs on the host.
#
# The tests run on a fresh `--internal` network: a NIC but no route out. Not
# `--network none`: the pion e2e tests in internal/engine/client need a
# non-loopback interface to gather ICE candidates, and time out without one.
#
# A run is bounded, so that several at once cannot take the machine: at most
# LEM_GO_TEST_CPUS CPUs (16, or every core where there are fewer; down to 4
# of them while other suites have the machine; 4 for a selection) and
# LEM_GO_TEST_MEMORY of memory (32g, a whole number with b, k, m or g; 0 is
# no limit). GOMAXPROCS is the CPU bound, and what follows GOMAXPROCS follows
# it: how many packages the go command builds and tests at once, t.Parallel,
# a fuzz run's workers, and the tests' own limits on harnesses at once, which
# are sized from it. Out of memory, the kernel kills a process in the
# container, not one outside it: the run fails with "signal: killed". A
# limit that is not below the machine's memory bounds nothing and is not
# passed on: it would only take the container's swap away.
#
# /tmp is a tmpfs: the installer and SQLite fsync every write, and on a disk
# shared with other checkouts' runs each fsync waits on theirs. The build's
# scratch lands there too: t.TempDir follows GOTMPDIR.
#
# The inner loop (a test selection) keeps the Go build cache in a volume of
# this checkout's, lem-go-cache-<checkout id>. A run's tests can write anything
# into it and a later run would link it, so its result is never evidence: the
# full run, the race modes, CI and release builds mount no such volume.
# LEM_GO_BUILD_CACHE=<directory> keeps one there for a run with LEM_GO_TEST_RUN=0
# alone, in which nothing but the compiler writes to it (go-cache.yml).
#
# Only RACE_CP and RACE_ENGINE run under -race: the rest of the module,
# imported upstream code, is not race-clean.
#
# A package that fails in the full run or a race pass runs once more, whole, under
# the same flags, in a new container: nothing the first attempt left is there. A
# pass then is a record in LEM_RETRIED_OUT where LEM_RETRIED_PASS is report, and
# fails the run anywhere else. Never tried again: a data race, a panic, a build,
# vet or gofmt failure, and a package that ended before its last test
# (scripts/lib/go-tests.sh).
#
# The darwin/arm64 build, vet and test link keep Linux-only code out of the
# engine, installer and release code; macos.yml runs their tests natively.
#
#   scripts/go-test.sh              # the full run
#   scripts/go-test.sh -v           # the same; extra arguments go to `go test`
#   scripts/go-test.sh --gofmt      # rewrite every tracked Go file gofmt would change, then stop
#   scripts/go-test.sh -run Foo ./internal/cp/
#                                   # the inner loop: builds and runs only that selection
#                                   # (./... when no package is named; ./... alone is the full run)
#   scripts/go-test.sh ./internal/control/web/test/label-sw.test.mjs
#                                   # only the browser runtime's unit tests in that file, or in the
#                                   # directory; --test-name-pattern=<re> and --test-skip-pattern=<re>
#                                   # choose among them, and any other argument is refused, -v too
#   LEM_GO_TEST_RACE=0 scripts/go-test.sh     # without the race pass
#   LEM_GO_TEST_DARWIN=0 scripts/go-test.sh   # without the darwin cross-build
#   LEM_GO_TEST_RACE=cp scripts/go-test.sh    # only the race pass over RACE_CP (=engine: RACE_ENGINE
#                                             # but RACE_HOLDER; =holder: RACE_HOLDER)
#   LEM_GO_TEST_RUN=0 scripts/go-test.sh      # gofmt, build and vet, and the darwin tests linked: none runs
#   LEM_GO_TEST_CPUS=64 LEM_GO_TEST_MEMORY=96g scripts/go-test.sh
#                                             # a larger share of the machine for one run

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"
lem_retried_ready || exit

# The run uses the image by the ID just built: a build elsewhere moving the tag
# cannot change what runs.
RACE="${LEM_GO_TEST_RACE:-1}"
case "$RACE" in 0 | 1 | cp | engine | holder) ;; *) echo "LEM_GO_TEST_RACE is 0, 1, cp, engine or holder, not $RACE" >&2; exit 2 ;; esac
RACE_CP="./internal/protocol/... ./internal/cp/..."
RACE_ENGINE="./internal/agentsetup/... ./internal/engine/resources/... ./internal/engine/devstate/... ./internal/engine/dial/... ./internal/engine/display/... ./internal/engine/enroll/... ./internal/engine/gate/... ./internal/engine/host/... ./internal/engine/push/... ./internal/engine/session/... ./cmd/lem/... ./internal/release/... ./internal/install/..."
# The two packages whose tests run one after another for minutes, longest
# under -race, mostly waiting. The pass over ./... starts them first, and
# LEM_GO_TEST_RACE=holder runs each in two processes at once, half of its
# tests each, on a runner of their own; =engine runs the rest of RACE_ENGINE.
RACE_HOLDER="./internal/engine/resources/ptyholder ./internal/engine/resources/screen"
# Each test binary of the race pass, under go test's own limit: past it, the
# run fails with every goroutine's stack, well before CI's job limit (20
# minutes) kills it with none. The slowest binary takes about 6 minutes.
RACE_TIMEOUT=15m
# Each package of the other passes, under a limit of its own: go test's default of 10 minutes is
# shorter than the screen package takes on a slower machine (about 10 minutes on arm64 cores,
# under 4 on CI's), and a caller's own -timeout still comes later and wins.
TEST_TIMEOUT=30m
DARWIN="${LEM_GO_TEST_DARWIN:-1}"
case "$DARWIN" in 0 | 1) ;; *) echo "LEM_GO_TEST_DARWIN is 0 or 1, not $DARWIN" >&2; exit 2 ;; esac
RUN_TESTS="${LEM_GO_TEST_RUN:-1}"
case "$RUN_TESTS" in 0 | 1) ;; *) echo "LEM_GO_TEST_RUN is 0 or 1, not $RUN_TESTS" >&2; exit 2 ;; esac
# scripts/agents-test.sh's image has the coding agents too.
DOCKERFILE="${LEM_GO_TEST_DOCKERFILE:-docker/go.Dockerfile}"
case "$DOCKERFILE" in docker/go.Dockerfile | docker/agents.Dockerfile) ;; *) echo "LEM_GO_TEST_DOCKERFILE is docker/go.Dockerfile or docker/agents.Dockerfile, not $DOCKERFILE" >&2; exit 2 ;; esac
IMAGE="${LEM_GO_TEST_IMAGE:-lem-go-test:local-$LEM_CHECKOUT_ID}"
NETWORK="lem-go-test-$$"
CONTAINER="lem-go-test-$$"
SCRATCH=(--tmpfs /tmp:rw,exec,nosuid,nodev,size=4g)
CPUS="${LEM_GO_TEST_CPUS:-16}"
case "$CPUS" in '' | 0 | *[!0-9]*) echo "LEM_GO_TEST_CPUS is a number of CPUs, 1 or more, not $CPUS" >&2; exit 2 ;; esac
# The sizes Docker takes, less the fractions: refused here, before the build,
# not by the daemon after it.
MEMORY="${LEM_GO_TEST_MEMORY:-32g}"
MEMORY_BYTES=0
case "$MEMORY" in
  0) ;;
  '' | [!0-9]* | *[!0-9bkmgBKMG]* | *[bkmgBKMG]?*) echo "LEM_GO_TEST_MEMORY is a size such as 32g, or 0 for no limit, not $MEMORY" >&2; exit 2 ;;
  *)
    MEMORY_BYTES="${MEMORY%[bkmgBKMG]}"
    case "$MEMORY" in
      *[kK]) MEMORY_BYTES=$((10#$MEMORY_BYTES * 1024)) ;;
      *[mM]) MEMORY_BYTES=$((10#$MEMORY_BYTES * 1024 * 1024)) ;;
      *[gG]) MEMORY_BYTES=$((10#$MEMORY_BYTES * 1024 * 1024 * 1024)) ;;
      *) MEMORY_BYTES=$((10#$MEMORY_BYTES)) ;;
    esac
    if [ "$MEMORY_BYTES" -lt 6291456 ]; then
      echo "LEM_GO_TEST_MEMORY is $MEMORY, below the 6m Docker takes at least (0 is no limit)" >&2
      exit 2
    fi ;;
esac
# The owner of a network is the process named in its name, on the host named
# in this label: a run in a container of its own, on the same daemon, numbers
# its processes apart and usually has another host name. Two such with one
# host name are not told apart.
HOST_LABEL=org.lem.go-test.host
HOST_NAME="$(hostname 2>/dev/null || uname -n)"

# ./... names the whole module, which is no selection.
SELECT=0
PKGS=0
GOFMT_WRITE=0
NODE=()
args=()
for a in "$@"; do
  case "$a" in
    --gofmt) GOFMT_WRITE=1; continue ;;
    ./... | github.com/lem-app/lem/...) continue ;;
    ./internal/control/web/test | ./internal/control/web/test/ | ./internal/control/web/test/... | \
      internal/control/web/test | internal/control/web/test/ | internal/control/web/test/...)
      NODE+=("internal/control/web/test/*.test.mjs"); continue ;;
    ./internal/control/web/test/*.test.mjs | internal/control/web/test/*.test.mjs)
      NODE+=("${a#./}"); continue ;;
    -run | -run=* | -test.run | -test.run=*) SELECT=1 ;;
    . | ./* | ../* | github.com/lem-app/lem | github.com/lem-app/lem/*) SELECT=1 PKGS=1 ;;
  esac
  args+=("$a")
done
set -- ${args[@]+"${args[@]}"}
[ "$SELECT" = 0 ] || CPUS="${LEM_GO_TEST_CPUS:-4}"
if [ "${#NODE[@]}" != 0 ] && { [ "$SELECT" = 1 ] || [ "$GOFMT_WRITE" = 1 ]; }; then
  echo "go-test: name Go tests or the tests in internal/control/web/test, not both in one run" >&2
  exit 2
fi
# node takes some arguments for its own and then runs no test, and ends well: -v prints its version,
# and a --test-name-pattern with no = takes the file's name for the pattern.
if [ "${#NODE[@]}" != 0 ]; then
  for a in "$@"; do
    case "$a" in
      --test-name-pattern=?* | --test-skip-pattern=?*) ;;
      *) echo "go-test: $a does not go with the tests in internal/control/web/test, which take --test-name-pattern=<re> and --test-skip-pattern=<re>; each test is listed as it is" >&2; exit 2 ;;
    esac
  done
fi

CACHE=()
CACHE_VOLUME=
CACHE_MAX_MB="${LEM_GO_CACHE_MAX_MB:-8192}"
case "$CACHE_MAX_MB" in '' | *[!0-9]*) echo "LEM_GO_CACHE_MAX_MB is a number of MB, not $CACHE_MAX_MB" >&2; exit 2 ;; esac
if [ "$SELECT" = 1 ] && [ "$RACE" != cp ] && [ "$RACE" != engine ] && [ "$RACE" != holder ] && [ "${GITHUB_ACTIONS:-}" != true ]; then
  CACHE_VOLUME="lem-go-cache-$LEM_CHECKOUT_ID"
  docker volume create --label "$LEM_LABEL=go-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    "$CACHE_VOLUME" >/dev/null
# A volume of that name that is not this checkout's would become this run's
# compiled code.
  owner="$(docker volume inspect --format "{{index .Labels \"$LEM_CHECKOUT_LABEL\"}}" "$CACHE_VOLUME")"
  if [ "$owner" != "$LEM_CHECKOUT" ]; then
    echo "lem: volume $CACHE_VOLUME is not this checkout's (label $LEM_CHECKOUT_LABEL=$owner); remove it" >&2
    exit 1
  fi
  CACHE=(--mount "type=volume,src=$CACHE_VOLUME,dst=/home/lem/.cache/go-build")
fi
if [ -n "${LEM_GO_BUILD_CACHE:-}" ]; then
  [ "$RUN_TESTS:$SELECT" = 0:0 ] || { echo "go-test: LEM_GO_BUILD_CACHE is for LEM_GO_TEST_RUN=0: a test could write anything into it" >&2; exit 2; }
  # The container's user is not this one.
  mkdir -p "$LEM_GO_BUILD_CACHE" && chmod -R a+rwX "$LEM_GO_BUILD_CACHE"
  CACHE=(--mount "type=bind,src=$(realpath "$LEM_GO_BUILD_CACHE"),dst=/home/lem/.cache/go-build")
  echo "==> Go build cache: $(du -sm "$LEM_GO_BUILD_CACHE" | cut -f1) MB in $LEM_GO_BUILD_CACHE"
fi
PRELUDE='if [ -n "$CACHE_VOLUME" ]; then s="$(du -sm "$GOCACHE" | cut -f1)"
  if [ "${s:-0}" -gt "$CACHE_MAX_MB" ]; then echo "==> build cache $s MB, over $CACHE_MAX_MB MB: emptied (docker volume rm $CACHE_VOLUME removes it)"; go clean -cache
  else echo "==> build cache $s MB in volume $CACHE_VOLUME (bound $CACHE_MAX_MB MB)"; fi; fi
'
IIDFILE="$(mktemp)"

lem_builder
mapfile -t DEPS < <(lem_deps_contexts "$DOCKERFILE")
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  "${DEPS[@]}" \
  --file "$DOCKERFILE" --tag "$IMAGE" .
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
echo "==> image $IMAGE $IMAGE_ID"

# The daemon's count, which is what it holds --cpus to; a daemon that does
# not say gets this machine's.
read -r cores ram quota < <(docker info --format '{{.NCPU}} {{.MemTotal}} {{.CPUCfsQuota}}' 2>/dev/null || true) || true
case "${cores:-}" in '' | 0 | *[!0-9]*) cores="$(nproc)" ;; esac
case "${ram:-}" in '' | *[!0-9]*) ram=0 ;; esac
[ "$CPUS" -le "$cores" ] || CPUS="$cores"
# Its cores (lib/cores.sh), fewer than asked for where others have the most.
lem_cores_take go-test "$CPUS"
CPUS="$LEM_CORES_GOT"
# GOMAXPROCS is what the darwin links below, the tests' harness limits and a
# fuzz run's workers read. A daemon that cannot hold a container to a share
# of the CPUs (no cpu controller: some rootless ones) refuses --cpus, so
# there GOMAXPROCS is the whole bound: Go keeps to it, other programs do not.
LIMITS=(--env GOMAXPROCS="$CPUS")
cpu_bound="$CPUS of $cores CPUs"
if [ "${quota:-}" = false ]; then
  cpu_bound="GOMAXPROCS $CPUS of $cores CPUs, no --cpus (the daemon cannot limit CPU time)"
else
  LIMITS=(--cpus "$CPUS" "${LIMITS[@]}")
fi
# Swap is no way around the limit, so the limit takes the container's swap:
# worth it only where the limit is below the daemon's memory. A daemon that
# does not say how much it has gets the limit.
if [ "$MEMORY" = 0 ]; then
  memory_bound="no limit"
elif [ "$ram" != 0 ] && [ "$MEMORY_BYTES" -ge "$ram" ]; then
  memory_bound="no limit ($MEMORY is not below the daemon's $((ram / 1024 / 1024)) MiB)"
else
  LIMITS+=(--memory "$MEMORY" --memory-swap "$MEMORY")
  memory_bound="$MEMORY"
fi
echo "==> bounds: $cpu_bound (LEM_GO_TEST_CPUS), memory $memory_bound (LEM_GO_TEST_MEMORY)"

# They open no socket, so they need no network of this script's.
if [ "${#NODE[@]}" != 0 ]; then
  echo "==> node --test${*:+ $*} ${NODE[*]} (a selection: no Go build or test; run without one for all)"
  docker run --rm --init --network none --label "$LEM_LABEL=go-test" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --security-opt no-new-privileges \
    "${SCRATCH[@]}" "${LIMITS[@]}" "$IMAGE_ID" node --test "$@" "${NODE[@]}"
  exit 0
fi

# A run killed outright, or whose container was removed under it, leaves its
# network, and each is an interface of the machine's. Only this
# script's networks are looked at, and one goes only when it is empty and the
# process that made it is gone. A network is empty for a moment between its
# creation and its container's start, so emptiness alone would take a live
# run's; the process is what tells, and an age would have to outlast the
# slowest start. A number reused by another process only keeps a network
# until a later run.
sweep_networks() {
  local rows name host pid n
  rows="$(docker network ls --filter "label=$LEM_LABEL=go-test" \
    --format "{{.Name}}|{{.Label \"$HOST_LABEL\"}}" 2>/dev/null)" || return 0
  while IFS='|' read -r name host; do
    case "$name" in lem-go-test-*) ;; *) continue ;; esac
    pid="${name#lem-go-test-}"
    case "$pid" in '' | *[!0-9]*) continue ;; esac
    # No host label: a network of this script before it wrote one.
    [ -z "$host" ] || [ "$host" = "$HOST_NAME" ] || continue
    # A process of another user's is alive though it cannot be signalled.
    # This process's own number on a network it has not made yet is a gone
    # run's, and the name this run needs.
    if [ "$pid" != "$$" ] && { kill -0 "$pid" 2>/dev/null || [ -e "/proc/$pid" ]; }; then continue; fi
    n="$(docker network inspect --format '{{len .Containers}}' "$name" 2>/dev/null)" || continue
    [ "$n" = 0 ] || continue
    if docker network rm "$name" >/dev/null 2>&1; then
      echo "==> removed $name: the network of a run that is gone"
    fi
  done <<<"$rows"
}

# Only what this run made. A create refused because the name is taken leaves
# a network, and the container on it, that are another run's: one whose
# process has this one's number where processes are numbered apart. The
# container needs no mark of its own: it has the network's name and is started
# only on a network this run made, which is there for as long as it is.
NETWORK_MADE=0
FORMATTED=
GO_TESTS="$(cat scripts/lib/go-tests.sh)" GO_EVENTS="$(cat scripts/lib/go-events.pl)"
export GO_EVENTS
# shellcheck source=lib/go-tests.sh
. scripts/lib/go-tests.sh
# Where a test container leaves what is to run once more: not in /tmp, a tmpfs,
# which docker cp does not see.
GO_AGAIN=/home/lem/again
export GO_AGAIN
AGAIN="$(mktemp -d)"
cleanup() {
  trap '' INT TERM HUP
  rm -rf "$AGAIN" ${FORMATTED:+"$FORMATTED"}
  if [ "$NETWORK_MADE" = 1 ]; then
    lem_clean "$CONTAINER" -- "$NETWORK"
  fi
  lem_checkout_footprint
  [ -z "$CACHE_VOLUME" ] || echo "==> the inner loop's Go build cache: volume $CACHE_VOLUME; remove it with: docker volume rm $CACHE_VOLUME"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

# test_container ARG...: docker run's for the tests. It stays, for docker cp,
# until the next one or the end of the run.
test_container() {
  docker rm "$CONTAINER" >/dev/null 2>&1 || true
  docker run --init --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    --network "$NETWORK" \
    --security-opt no-new-privileges \
    "${SCRATCH[@]}" "${LIMITS[@]}" --env GO_EVENTS --env GO_AGAIN "$@"
}

# tests_end CODE: the run ends as its test container did. 90 is one that left
# packages to run once more, each go test's in a container of its own.
tests_end() {
  local d flags package name
  [ "$1" = 90 ] || exit "$1"
  docker cp "$CONTAINER:$GO_AGAIN" "$AGAIN/first" >/dev/null
  for d in "$AGAIN"/first/*; do
    mapfile -t flags <"$d/flags"
    echo "==> once more, in a new container: $(paste -sd' ' "$d/packages")"
    test_container --env PACKAGES="$(cat "$d/packages")" "$IMAGE_ID" \
      sh -c "$GO_TESTS"'
        set -e; mkdir "$GO_AGAIN"
        go_events "$GO_AGAIN/state" "$PACKAGES" "$@"' go-test "${flags[@]}" 2>&1 || exit 1
    docker cp "$CONTAINER:$GO_AGAIN/state" "$d/again" >/dev/null
    go_passed "$d/state" "$d/again" || exit 1
    go_named "$d/state" >>"$AGAIN/named"
  done
  while read -r package name; do
    printf '%s › %s\t==> %s %s failed:\n' "${package#github.com/lem-app/lem/}" "$name" "$package" "$name"
  done <"$AGAIN/named" | lem_retried "$([ "$RACE" = 0 ] || [ "$RACE" = 1 ] && echo go || echo "go -race")" "$AGAIN/log"
  exit
}

sweep_networks
lem_make_network go-test "$NETWORK" --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --label "$HOST_LABEL=$HOST_NAME"
NETWORK_MADE=1
echo "==> network $NETWORK $REPLY"

# The test containers run with --init: a shell that is process 1 ignores a
# TERM, so a killed run would go on to its last test before it ended.

# gofmt over every tracked Go file, the e2e and runtime harnesses' too, which
# the image does not hold: they go in as a tar stream. --gofmt sends back the
# files it rewrote. Every run but the race passes checks: those run beside a
# job that does.
if [ "$GOFMT_WRITE" = 1 ] || { [ "$RACE" != cp ] && [ "$RACE" != engine ] && [ "$RACE" != holder ]; }; then
  echo "==> gofmt -l (every tracked Go file)"
  # A container that ends before it has read the files leaves only the
  # writer's broken pipe (141), which says nothing: the failure is named here.
  gofmt_run() { # the script for the container's sh, on the tar of every tracked Go file
    local rc=0
    git ls-files -z -- '*.go' | tar --null -T - -cf - |
      docker run --rm -i --network none --label "$LEM_LABEL=go-test" \
        --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --security-opt no-new-privileges \
        "${SCRATCH[@]}" "$IMAGE_ID" sh -c "set -e; d=\"\$(mktemp -d)\"; tar -xf - -C \"\$d\"; cd \"\$d\"; $1" || rc=$?
    [ "$rc" = 0 ] || echo "go-test: gofmt's container failed, or never started (exit $rc); to see whether the image starts: docker run --rm $IMAGE_ID true" >&2
    return "$rc"
  }
  if [ "$GOFMT_WRITE" = 1 ]; then
    # Nothing to format is no archive at all, which tar refuses to read.
    FORMATTED="$(mktemp)"
    gofmt_run 'f="$(gofmt -l .)"; [ -z "$f" ] || { gofmt -w $f; tar -cf - $f; }' >"$FORMATTED"
    if [ -s "$FORMATTED" ]; then
      tar -xvf "$FORMATTED" -C "$REPO_ROOT"
    else
      echo "go-test: every tracked Go file is formatted already"
    fi
    exit 0
  fi
  unformatted="$(gofmt_run 'gofmt -l .')"
  if [ -n "$unformatted" ]; then
    echo "go-test: gofmt would change these files:" >&2
    printf '  %s\n' $unformatted >&2
    echo "go-test: format them with: scripts/go-test.sh --gofmt" >&2
    exit 1
  fi
fi

if [ "$RACE" = cp ] || [ "$RACE" = engine ] || [ "$RACE" = holder ]; then
  RACE_EXCLUDE=""
  case "$RACE" in
    cp) RACE_PKGS="$RACE_CP" ;;
    engine) RACE_PKGS="$RACE_ENGINE" RACE_EXCLUDE="$RACE_HOLDER" ;;
    holder) RACE_PKGS="$RACE_HOLDER" ;;
  esac
  rc=0
  test_container \
    --env RACE="$RACE" \
    --env RACE_PKGS="$RACE_PKGS" \
    --env RACE_EXCLUDE="$RACE_EXCLUDE" \
    --env RACE_TIMEOUT="$RACE_TIMEOUT" \
    "$IMAGE_ID" \
    sh -c "$GO_TESTS"'
      set -e; go_tests_begin
      if [ "$RACE" != holder ]; then
        pkgs="$RACE_PKGS"
        if [ -n "$RACE_EXCLUDE" ]; then
          ex="$(go list $RACE_EXCLUDE)"
          pkgs="$(go list $RACE_PKGS | grep -vxF "$ex")"
        fi
        echo "==> go test -race $RACE_PKGS${RACE_EXCLUDE:+, but $RACE_EXCLUDE} (LEM_GO_TEST_RACE=$RACE)"
        # No exec: go would be process 1, and the engine takes a process whose
        # parent is 1 for one whose parent has ended.
        go_tests "$pkgs" -race -count=1 -timeout "$RACE_TIMEOUT" "$@"
        exit 0
      fi
      # Each package in two processes at once, every other test of its list
      # in each: every test runs once. Each holder and screen is its own,
      # under its own directory; the one test that reads a machine-wide
      # account (TestReservationPromisesNothing, Committed_AS) allows half of
      # its 64 GiB of reservations for the rest of the machine, far more than
      # the terminals of the other half take.
      out="$(mktemp -d)" pids="" k=0
      for p in $RACE_PKGS; do
        # A line that is neither a test, fuzz target, example or benchmark
        # nor the closing ok line fails the run: no test is left out unseen.
        names="$(go test -race -list . "$p")"
        names="$(printf "%s\n" "$names" | grep -v "^ok " || true)"
        if printf "%s\n" "$names" | grep -Ev "^(Test|Fuzz|Example|Benchmark)[^[:space:]]*\$" | grep . >/dev/null; then
          echo "go-test: $p lists what is no test name:" >&2
          printf "%s\n" "$names" | grep -Ev "^(Test|Fuzz|Example|Benchmark)[^[:space:]]*\$" >&2
          exit 1
        fi
        names="$(printf "%s\n" "$names" | grep -v "^Benchmark" || true)"
        [ -n "$names" ] || { echo "go-test: $p lists no test" >&2; exit 1; }
        for half in 0 1; do
          re="$(printf "%s\n" "$names" | awk -v h="$half" "NR % 2 == h" | paste -sd "|" -)"
          [ -n "$re" ] || continue
          k=$((k + 1))
          echo "==> go test -race $p, half $((half + 1)) of its tests (LEM_GO_TEST_RACE=$RACE)"
          go_tests "$p" -race -count=1 -timeout "$RACE_TIMEOUT" "$@" -run "^($re)\$" >"$out/$k" 2>&1 &
          pids="$pids $!"
        done
      done
      fail=0 k=0
      for pid in $pids; do
        k=$((k + 1))
        wait "$pid" || fail=1
        cat "$out/$k"
      done
      exit "$fail"' \
    go-test "$@" 2>&1 | tee "$AGAIN/log" || rc=$?
  tests_end "$rc"
fi

if [ "$SELECT" = 1 ]; then
  # -count=1: the test cache cannot see inputs read outside the test process,
  # such as the JavaScript node runs for TestGoAndJSAgree.
  [ "$PKGS" = 1 ] || set -- "$@" ./...
  docker run --rm --init --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    --network "$NETWORK" \
    --security-opt no-new-privileges \
    "${SCRATCH[@]}" "${LIMITS[@]}" "${CACHE[@]}" --env CACHE_MAX_MB="$CACHE_MAX_MB" --env CACHE_VOLUME="$CACHE_VOLUME" \
    --env TEST_TIMEOUT="$TEST_TIMEOUT" \
    "$IMAGE_ID" \
    sh -c "$PRELUDE"'set -e
      echo "==> inner loop (a test selection): skipped go vet, darwin/arm64, node --test, the race and test-key passes; run without a selection for all"
      echo "==> go build ./..."; go build ./...
      echo "==> go test $*"; go test -count=1 -timeout "$TEST_TIMEOUT" "$@"' \
    go-test "$@"
  exit 0
fi

# The test-key pass keeps its own arguments: a `-tags` there would replace
# lem_testkeys.
rc=0
test_container "${CACHE[@]}" \
  --env RACE="$RACE" \
  --env DARWIN="$DARWIN" \
  --env RUN_TESTS="$RUN_TESTS" \
  --env RACE_PKGS="$RACE_CP $RACE_ENGINE" \
  --env RACE_TIMEOUT="$RACE_TIMEOUT" \
  --env TEST_TIMEOUT="$TEST_TIMEOUT" \
  --env SLOW_PKGS="$RACE_HOLDER" \
  "$IMAGE_ID" \
  sh -c "$GO_TESTS"'
    set -e; go_tests_begin
    echo "==> go build ./..."; go build ./...
    echo "==> go vet ./...";   go vet ./...
    go vet -tags lem_testkeys ./internal/release/... ./cmd/lem/...
    if [ "$DARWIN" = 1 ]; then
    echo "==> darwin/arm64: go build, go vet, go test -c"
    GOOS=darwin GOARCH=arm64 go build ./...
    darwin="./cmd/lem/... ./internal/engine/... ./internal/install/... ./internal/release/..."
    GOOS=darwin GOARCH=arm64 go vet $darwin
    # One go command a package, as many at once as the run has CPUs, rather
    # than one after another; a single command over all of them refuses two
    # test packages of one name (there are two main). Each binary goes as
    # soon as it links: they are written to /tmp, which is memory.
    tc="$(mktemp -d)"
    GOOS=darwin GOARCH=arm64 go list -f "{{if or .TestGoFiles .XTestGoFiles}}{{.ImportPath}}{{end}}" $darwin >"$tc/pkgs"
    GOOS=darwin GOARCH=arm64 xargs -P "$GOMAXPROCS" -n 1 sh -c '\''o="$0/$(echo "$1" | tr / _).test"; go test -c -o "$o" "$1" && rm -f "$o"'\'' "$tc" <"$tc/pkgs"
    echo "darwin/arm64 test binaries linked: $(grep -c . "$tc/pkgs") packages"; rm -rf "$tc"
    else
      echo "==> darwin/arm64: skipped (LEM_GO_TEST_DARWIN=0, a pull request: the merge queue runs it)"
    fi
    if [ "$RUN_TESTS" = 0 ]; then
      echo "==> no test runs (LEM_GO_TEST_RUN=0)"
      exit 0
    fi
    echo "==> node --test (internal/control/web/test: protocol, wire, labels, frame, worker)"
    node --test "internal/control/web/test/*.test.mjs"
    if [ "$RACE" = 1 ]; then
    echo "==> go test -race ./internal/protocol/... ./internal/cp/... and the engine"
    go_tests "$RACE_PKGS" -race -count=1 -timeout "$RACE_TIMEOUT" "$@"
    else
      echo "==> go test -race: skipped (LEM_GO_TEST_RACE=0, the pull-request gate)"
    fi
    echo "==> go test -tags lem_testkeys (the test-key build)"
    go_tests "./internal/release/... ./cmd/lem/..." -count=1 -timeout "$TEST_TIMEOUT" -tags lem_testkeys
    # The slowest packages first: go starts tests in the order named (each
    # package once), and one of these started last runs on alone, waiting.
    echo "==> go test ./...";  go_tests "$SLOW_PKGS ./..." -count=1 -timeout "$TEST_TIMEOUT" "$@"' \
  go-test "$@" 2>&1 | tee "$AGAIN/log" || rc=$?
tests_end "$rc"
