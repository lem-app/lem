#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The harness scripts' own tests (scripts/test/harness-test.sh), in a
# container with no network, no Docker socket and no bind mount.
#
#   scripts/harness-test.sh [PATTERN...]   # only the sections whose file name holds one
#
# A section may use an earlier one's helpers: a partial run names those too
# (12- and 13- define not and is_all; 48-main-only.sh's header names its own).

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# A pattern no section has would end green over nothing.
for p in "$@"; do
  compgen -G "scripts/test/harness/[0-9][0-9]-*.sh" | sed 's#.*/##' | grep -F -e "$p" >/dev/null || { echo "harness-test: no section's file name holds '$p'" >&2; exit 2; }
done
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-harness-test:local-$LEM_CHECKOUT_ID"
IIDFILE="$(mktemp)"
lem_builder
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --progress quiet \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --iidfile "$IIDFILE" --file docker/harness-test.Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build

docker run --rm --network none --security-opt no-new-privileges \
  --label "$LEM_LABEL=harness-test" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$IMAGE_ID" bash scripts/test/harness-test.sh "$@"
