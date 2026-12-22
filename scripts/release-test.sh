#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The release pipeline's tests (scripts/test/release-test.sh) in a container:
# no network, no bind mount, an unprivileged user, a throwaway key, a fake gh.
#
#   scripts/release-test.sh

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-release-test:local-$LEM_CHECKOUT_ID"
IIDFILE="$(mktemp)"
lem_builder
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BUILD_PROGRESS:-quiet}" \
  --label "$LEM_LABEL=release-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --iidfile "$IIDFILE" --file docker/release-test.Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
trap lem_checkout_footprint EXIT

docker run --rm --network none --security-opt no-new-privileges \
  --label "$LEM_LABEL=release-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID"
