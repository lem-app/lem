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
# The harness scripts' own tests (scripts/test/harness-test.sh), in a
# container: the output-directory guard against planted values (HOME, /,
# .., a symlink to HOME, an unmarked directory), --stale's evidence that a
# checkout is gone, and every Docker listing failing closed, with a fake
# `docker`; and the checks built as scripts: the host guard hook
# (scripts/hooks/host-guard.sh), check-terms.sh, check-license-headers.sh,
# check-migration-pins.sh.
# No network, no Docker socket, no bind mount, an unprivileged
# user. Nothing here touches the host's Docker objects except this
# checkout's own test image (lem-harness-test:local-<checkout id>).
#
#   scripts/harness-test.sh
#   scripts/harness-test.sh --mutation-lists   # scripts/check-mutations.sh in
#                                              # its image, for a host without jq
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-harness-test:local-$LEM_CHECKOUT_ID"
IIDFILE="$(mktemp)"
lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --progress quiet \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --iidfile "$IIDFILE" --file docker/harness-test.Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build

if [ "${1:-}" = --mutation-lists ]; then
  # scripts/check-mutations.sh in this image, which has jq, for a host that
  # has none (scripts/gate.sh): the files the check reads, as they are in
  # this checkout (committed or not), go in as a tar stream on stdin.
  git ls-files -z -co --exclude-standard -- scripts/check-mutations.sh web/dashboard \
    internal/control/web web/tests-runtime/fakecp/mutations.json web/tests-runtime/tests/specs |
    while IFS= read -r -d '' f; do if [ -f "$f" ]; then printf '%s\0' "$f"; fi; done |
    tar --null -T - -cf - |
    docker run --rm -i --network none --security-opt no-new-privileges \
      --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID" \
      bash -c 'mkdir /tmp/tree && tar -xf - -C /tmp/tree && bash /tmp/tree/scripts/check-mutations.sh /tmp/tree'
  exit
fi

docker run --rm --network none --security-opt no-new-privileges \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID"
