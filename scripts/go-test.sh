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
# Build, vet and test the Go module (agent + control plane) inside Docker.
#
# The Go code is never built or run on the host. The image is built with
# network access (module download only); the tests then run in a container
# attached to a fresh `--internal` Docker network: it has a NIC but no route
# out, so nothing under test can reach bitba.ng or anything else.
#
# Why `--internal` and not `--network none`: the pion in-process e2e tests in
# internal/agent/client need a non-loopback interface to gather ICE
# candidates. Under `--network none` (loopback only) those 14 tests time out
# after ~15 s each. That is expected, not a regression.
#
# The container gets no bind mounts, no Docker socket, no --privileged and no
# host network. The tests run as an unprivileged user, with tmux installed,
# so the permission and tmux share tests run instead of skipping.
#
# The image also carries a Node binary (no npm packages): the browser modules
# internal/control/web/lem-protocol.js and lem-wire.js are tested with
# `node --test` against the same protocol/ vector files as the Go code.
#
# Usage:
# internal/protocol (permit verification, leases, shared state) and the
# control core, internal/cp (sessions, enrollment, the database), and the
# agent's resource side, internal/agent/resources (tmux, state, app
# upstreams), and the host agent's transport and identity side
# (internal/agent/devstate, enroll, hostagent, the SWSP session it drives,
# and cmd/lem) also run under the race detector; the rest of the module,
# imported upstream code, has not been made race-clean and is not run with
# -race here.
#
#   scripts/go-test.sh              # go build, go vet, node --test, go test -race (protocol, cp, agent), go test
#   scripts/go-test.sh -v -run Foo  # extra arguments go to `go test`
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

IMAGE="${LEM_GO_TEST_IMAGE:-lem-go-test:local}"
NETWORK="lem-go-test-$$"

docker build --file docker/go.Dockerfile --tag "$IMAGE" .

cleanup() {
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create --internal "$NETWORK" >/dev/null

# Each step prints its name so a failure in CI says which gate went red.
# Extra script arguments become `go test` arguments ("$@" inside sh -c).
docker run --rm \
  --network "$NETWORK" \
  --security-opt no-new-privileges \
  "$IMAGE" \
  sh -c 'set -e
    echo "==> go build ./..."; go build ./...
    echo "==> go vet ./...";   go vet ./...
    echo "==> node --test (lem-protocol.js, lem-wire.js, lem-label.js)"
    node --test internal/control/web/test/lem-protocol.test.mjs internal/control/web/test/lem-wire.test.mjs internal/control/web/test/lem-label.test.mjs
    echo "==> go test -race ./internal/protocol/... ./internal/cp/... and the agent"
    go test -race -count=1 ./internal/protocol/... ./internal/cp/... ./internal/agent/resources/... \
      ./internal/agent/devstate/... ./internal/agent/display/... ./internal/agent/enroll/... \
      ./internal/agent/hostagent/... ./internal/agent/session/... ./cmd/lem/...
    echo "==> go test ./...";  go test -count=1 "$@" ./...' \
  go-test "$@"
