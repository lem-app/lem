#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# No shell script loses the status a check stands on.
#
#   scripts/check-lost-status.sh
#
# Of install.sh, every tracked shell script under scripts/, e2e/, deploy/,
# docker/ and web/, and every `run:` of a workflow, it refuses:
#
# - early: under pipefail, a pipeline whose status is read and one of whose
#   readers may leave before its input ends (grep -q, -m, -l; head; read; awk
#   with an exit outside END; sed with q), be it in a group, an if, or behind
#   sudo, timeout and their like. The writer then dies of SIGPIPE, and the
#   pipeline is false whatever the reader found.
# - bare: a `! command` with another command behind it and nothing that reads
#   its status, or one that ends the body of a loop, which gives the status of
#   its last pass alone. `set -e` does not stop at one.
#
# A status is read by && and ||, by if, while and until, by a $? or a plain
# `return` behind it, by `set -e`, and by whoever called, for the last command
# of a function or a script. A script is also what eval, `sh -c`, ssh and the
# input of a shell hold, and trap, whose status nobody reads; a string that
# does not parse is half a program or none, and is let be. No status is read
# where `|| true` follows, nor in $(...) and <(...), except in an assignment,
# which has its $(...)'s. A writer of the form `{ ... || true; }` is never
# false, however it ends.
# A file that sets no options is one that others source: it is held to pipefail
# and `set -e`, and a harness section to harness-test.sh's own.
# A file that does not parse is refused.
#
# The program is scripts/lost-status/, a Go module of its own so that its
# parser (mvdan.cc/sh, BSD-3-Clause) is no dependency of what Lem ships. It
# runs in a container that has no network and is given the files on its input.
# Exits 0, or 1 listing each.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

# Built once for each state of its source.
SOURCE="$(cat docker/harness-test.Dockerfile scripts/lost-status/* | sha256sum | cut -c1-12)"
IMAGE="lem-lost-status:$LEM_CHECKOUT_ID-$SOURCE"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  lem_builder
  lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress quiet \
    --label "$LEM_LABEL=lost-status" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
    --file docker/harness-test.Dockerfile --target lost-status --tag "$IMAGE" . >/dev/null
fi

named() { git grep -lzI "$@" || [ $? = 1 ]; } # 1: none
readonly -a PLACES=(install.sh scripts/ e2e/ deploy/ docker/ web/)
{
  named -E '^#!.*[/ ](ba|da)?sh( |$)' -- "${PLACES[@]}"
  named '' -- "${PLACES[@]/%/*.sh}" '.github/workflows/*.yml'
} | sort -zu | tar --null --files-from - --create |
  docker run --rm --interactive --network none --read-only --security-opt no-new-privileges \
    --label "$LEM_LABEL=lost-status" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE"
