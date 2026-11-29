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
# The release pipeline's tests (scripts/test/release-test.sh), in a
# container built from docker/release-test.Dockerfile: reproducibility
# (R-08), the ceremony's guards (R-09, R-11), the tarballs as built (R-13),
# and the verification gate and release-publish.sh with a throwaway key and
# a fake gh. No network (--network none), no bind mount, an unprivileged
# user; the image is this checkout's (lem-release-test:local-<id>).
#
#   scripts/release-test.sh
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-release-test:local-$LEM_CHECKOUT_ID"
IIDFILE="$(mktemp)"
lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BUILD_PROGRESS:-quiet}" \
  --label "$LEM_LABEL=release-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --iidfile "$IIDFILE" --file docker/release-test.Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
trap lem_checkout_footprint EXIT

docker run --rm --network none --security-opt no-new-privileges \
  --label "$LEM_LABEL=release-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID"
