#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The harness scripts' own tests (scripts/test/harness-test.sh), in a
# container: the output-directory guard against planted values (HOME, /,
# .., a symlink to HOME, an unmarked directory), --stale's evidence that a
# checkout is gone, and every Docker listing failing closed, with a fake
# `docker`; and the checks built as scripts: the host guard hook
# (scripts/hooks/host-guard.sh), check-terms.sh, check-license-headers.sh,
# check-migration-pins.sh, check-citations.sh, check-doc-refs.sh.
# No network, no Docker socket, no bind mount, an unprivileged
# user. Nothing here touches the host's Docker objects except this
# checkout's own test image (lem-harness-test:local-<checkout id>).
#
#   scripts/harness-test.sh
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

docker run --rm --network none --security-opt no-new-privileges \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID"
