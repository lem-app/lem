#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Build, vet and test the Go module (engine + control plane) inside Docker.
#
# The Go code is never built or run on the host. The image is built with
# network access (module download only); the tests then run in a container
# attached to a fresh `--internal` Docker network: it has a NIC but no route
# out, so nothing under test can reach bitba.ng or anything else.
#
# Why `--internal` and not `--network none`: the pion in-process e2e tests in
# internal/engine/client need a non-loopback interface to gather ICE
# candidates. Under `--network none` (loopback only) those 14 tests time out
# after ~15 s each. That is expected, not a regression.
#
# The container gets no bind mounts, no Docker socket, no --privileged and no
# host network. The tests run as an unprivileged user, with tmux installed,
# so the permission and tmux share tests run instead of skipping.
#
# /tmp, where the tests' temporary directories live, is a tmpfs: the
# installer and the control plane's SQLite fsync every write, as they must,
# and on a disk shared with other checkouts' runs each fsync waits on the
# others (internal/install alone took over 10 minutes on a busy machine,
# 10 seconds on tmpfs). Durability is not what those tests check. The build's
# scratch (the linked test binaries) is there too: t.TempDir follows
# GOTMPDIR, so the two cannot be split that way.
#
# The image also carries a Node binary (no npm packages): the browser modules
# internal/control/web/lem-protocol.js and lem-wire.js are tested with
# `node --test` against the same protocol/ vector files as the Go code.
#
# Usage:
# internal/protocol (permit verification, leases, shared state) and the
# control core, internal/cp (sessions, enrollment, the database), and the
# engine's resource side, internal/engine/resources (tmux, state, app
# upstreams), and the engine's transport and identity side
# (internal/engine/devstate, enroll, host, the SWSP session it drives,
# and cmd/lem), and the installer (internal/release, internal/install)
# also run under the race detector; the rest of the module,
# imported upstream code, has not been made race-clean and is not run with
# -race here.
#
# The engine, the installer and the release code are also built, vetted and
# linked as test binaries for darwin/arm64, so Linux-only
# code cannot creep back in; their darwin tests run natively on the macOS
# job (.github/workflows/macos.yml).
#
#   scripts/go-test.sh              # go build, go vet, darwin cross-checks, node --test, go test -race (protocol, cp, engine), go test
#   scripts/go-test.sh -v -run Foo  # extra arguments go to `go test`
#   LEM_GO_TEST_RACE=0 scripts/go-test.sh
#                                   # the pull-request gate (scripts/gate.sh, gate.yml): the
#                                   # same, without the race-detector pass (about 8 of its 13
#                                   # minutes on CI); every package still runs once, without
#                                   # -race. The race pass runs on main, nightly and full-ci.
#   LEM_GO_TEST_DARWIN=0 LEM_GO_TEST_RACE=0 scripts/go-test.sh
#                                   # a pull request's Go job (gate.yml's fast tier): also
#                                   # without the darwin cross-build (about a minute), which
#                                   # the merge queue's Go job (gate.yml's or go.yml's) runs
#   LEM_GO_TEST_RACE=cp scripts/go-test.sh
#                                   # only the race pass over the control plane and protocol
#                                   # packages (about 5 minutes on CI): the merge queue runs it
#                                   # for a control-plane change, as a job beside the one above
#   LEM_GO_TEST_TMUX=3.8a scripts/go-test.sh
#                                   # the tmux provider's and the engine's terminal and
#                                   # sharing tests only, on that tmux release built from its
#                                   # pinned tarball (docker/go.Dockerfile TMUX): 3.8a the
#                                   # newest supported (the view guard's copy-mode rewraps
#                                   # need a 3.7+ server), 3.2a the oldest (Ubuntu 22.04's)
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# This checkout's tag (scripts/lib/build.sh); the run uses the image by the
# ID just built, so a build elsewhere moving a tag cannot change what runs.
TMUX_RELEASE="${LEM_GO_TEST_TMUX:-}"
RACE="${LEM_GO_TEST_RACE:-1}"
case "$RACE" in 0 | 1 | cp) ;; *) echo "LEM_GO_TEST_RACE is 0, 1 or cp, not $RACE" >&2; exit 2 ;; esac
DARWIN="${LEM_GO_TEST_DARWIN:-1}"
case "$DARWIN" in 0 | 1) ;; *) echo "LEM_GO_TEST_DARWIN is 0 or 1, not $DARWIN" >&2; exit 2 ;; esac
case "$TMUX_RELEASE" in
  "") IMAGE="${LEM_GO_TEST_IMAGE:-lem-go-test:local-$LEM_CHECKOUT_ID}" ;;
  3.2a|3.7a|3.8|3.8a) IMAGE="${LEM_GO_TEST_IMAGE:-lem-go-test:local-$LEM_CHECKOUT_ID-tmux$TMUX_RELEASE}" ;;
  *) echo "LEM_GO_TEST_TMUX: no pinned tarball for tmux $TMUX_RELEASE (docker/go.Dockerfile)" >&2; exit 2 ;;
esac
NETWORK="lem-go-test-$$"
CONTAINER="lem-go-test-$$"
# The tests' /tmp in memory (see above).
SCRATCH=(--tmpfs /tmp:rw,exec,nosuid,nodev,size=4g)
IIDFILE="$(mktemp)"

lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --build-arg TMUX="$TMUX_RELEASE" \
  --file docker/go.Dockerfile --tag "$IMAGE" .
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
echo "==> image $IMAGE $IMAGE_ID"

# The container and network are this run's, named and labelled for it, and
# go on any exit (an interrupted run included); scripts/e2e-clean.sh finds
# any a killed run left by the label.
cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  lem_checkout_footprint
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

docker network create --internal --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$NETWORK" >/dev/null

if [ -n "$TMUX_RELEASE" ]; then
  # The tmux provider whole, and the engine's terminal and sharing tests
  # (view attachments, guests, typists), under the race detector.
  docker run --rm --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    --network "$NETWORK" \
    --security-opt no-new-privileges \
    "${SCRATCH[@]}" \
    "$IMAGE_ID" \
    sh -c 'set -e
      echo "==> $(tmux -V)"
      echo "==> go vet ./internal/engine/resources/..."; go vet ./internal/engine/resources/...
      echo "==> go test -race ./internal/engine/resources/internal/tmux/..."
      go test -race -count=1 "$@" ./internal/engine/resources/internal/tmux/...
      echo "==> go test -race ./internal/engine/resources/ (terminals, views, sharing)"
      go test -race -count=1 -run "Terminal|View|Guest|Typist|Share|Presence|Scroll|Follow|Copies|ProgramCopy" "$@" ./internal/engine/resources/' \
    go-test "$@"
  exit 0
fi

if [ "$RACE" = cp ]; then
  docker run --rm --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    --network "$NETWORK" \
    --security-opt no-new-privileges \
    "${SCRATCH[@]}" \
    "$IMAGE_ID" \
    sh -c 'set -e
      echo "==> go test -race ./internal/protocol/... ./internal/cp/... (LEM_GO_TEST_RACE=cp)"
      go test -race -count=1 "$@" ./internal/protocol/... ./internal/cp/...' \
    go-test "$@"
  exit 0
fi

# Each step prints its name so a failure in CI says which gate went red.
# Extra script arguments become `go test` arguments ("$@" inside sh -c) of
# the race pass and the full pass, so `-run TestFoo` runs only TestFoo in
# both. The test-key pass keeps its own: a `-tags` there would replace
# lem_testkeys.
docker run --rm --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network "$NETWORK" \
  --security-opt no-new-privileges \
  "${SCRATCH[@]}" \
  --env RACE="$RACE" \
  --env DARWIN="$DARWIN" \
  "$IMAGE_ID" \
  sh -c 'set -e
    echo "==> gofmt -l (installer)"; out="$(gofmt -l cmd/lem internal/release internal/install)"; echo "$out"; test -z "$out"
    echo "==> go build ./..."; go build ./...
    echo "==> go vet ./...";   go vet ./...
    go vet -tags lem_testkeys ./internal/release/... ./cmd/lem/...
    if [ "$DARWIN" = 1 ]; then
    echo "==> darwin/arm64: go build, go vet, go test -c"
    GOOS=darwin GOARCH=arm64 go build ./...
    darwin="./cmd/lem/... ./internal/engine/... ./internal/install/... ./internal/release/..."
    GOOS=darwin GOARCH=arm64 go vet $darwin
    tc="$(mktemp -d)"; n=0
    for p in $(GOOS=darwin GOARCH=arm64 go list -f "{{if or .TestGoFiles .XTestGoFiles}}{{.ImportPath}}{{end}}" $darwin); do
      GOOS=darwin GOARCH=arm64 go test -c -o "$tc/t.test" "$p"; n=$((n + 1))
    done
    rm -rf "$tc"; echo "darwin/arm64 test binaries linked: $n packages"
    else
      echo "==> darwin/arm64: skipped (LEM_GO_TEST_DARWIN=0, a pull request: the merge queue runs it)"
    fi
    echo "==> node --test (internal/control/web/test: protocol, wire, labels, frame, worker)"
    node --test "internal/control/web/test/*.test.mjs"
    if [ "$RACE" = 1 ]; then
    echo "==> go test -race ./internal/protocol/... ./internal/cp/... and the engine"
    go test -race -count=1 "$@" ./internal/protocol/... ./internal/cp/... ./internal/engine/resources/... \
      ./internal/engine/devstate/... ./internal/engine/display/... ./internal/engine/enroll/... \
      ./internal/engine/host/... ./internal/engine/session/... ./cmd/lem/... \
      ./internal/release/... ./internal/install/...
    else
      echo "==> go test -race: skipped (LEM_GO_TEST_RACE=0, the pull-request gate)"
    fi
    echo "==> go test -tags lem_testkeys (the test-key build)"
    go test -count=1 -tags lem_testkeys ./internal/release/... ./cmd/lem/...
    echo "==> go test ./...";  go test -count=1 "$@" ./...' \
  go-test "$@"
