#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The coding agents' own programs, pinned in docker/agents, with Lem's plugins
# in the engine's real terminals: TestReal* in internal/engine/host. Only the
# model is a script, so they need no key and no network. scripts/go-test.sh
# runs them, in docker/agents.Dockerfile's image and with its own bounds; there
# a missing agent fails the tests, which skip without one everywhere else.
#
#   scripts/agents-test.sh                    # all of them
#   scripts/agents-test.sh -run OpenCodeAsks  # those whose name has it; other arguments go to `go test`

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# shellcheck source=lib/build.sh
. scripts/lib/build.sh

only=
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -run) only="${2:?-run takes a name}"; shift ;;
    -run=*) only="${1#-run=}" ;;
    *) args+=("$1") ;;
  esac
  shift
done

export LEM_GO_TEST_DOCKERFILE=docker/agents.Dockerfile
export LEM_GO_TEST_IMAGE="lem-agents-test:local-$LEM_CHECKOUT_ID"
exec scripts/go-test.sh -run "^TestReal.*($only)" ${args[@]+"${args[@]}"} ./internal/engine/host/
