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
# ADR-0014 step 0: the own-tab browser measurements
# (web/tests-runtime/tests/measure/, results in docs/adr/0014-measurements.md),
# on Chromium, Firefox and WebKit. Not part of the merge gate: they measure
# browsers against static fixture pages, not Lem code.
#
#   scripts/own-tab-measure.sh                       # every measurement, every engine
#   scripts/own-tab-measure.sh --project=webkit -g M-1
#
# One container from the runtime harness's Playwright image (its own tag,
# lem-rt-measure:local-<checkout id>, run by the ID just built), on a fresh
# --internal network of its own (no route out; not --network none, where
# WebKit resolves no name: GLib asks with AI_ADDRCONFIG, which wants an
# interface besides loopback). The fixture server runs in the test process
# on 127.0.0.1:443 under the fixture's names (/etc/hosts), with a
# certificate made in the container. No bind mounts, no published ports. Output:
# web/tests-runtime/measure-out/ (or $RT_MEASURE_OUT; deleted before a run
# only if these scripts made it, see lem_fresh_out in lib/build.sh).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="${RT_MEASURE_IMAGE:-lem-rt-measure:local-$LEM_CHECKOUT_ID}"
CONTAINER="lem-rt-measure-$LEM_CHECKOUT_ID-$$"
NETWORK="$CONTAINER"
DEFAULT_OUT="$REPO_ROOT/web/tests-runtime/measure-out"
OUT="$(lem_fresh_out "${RT_MEASURE_OUT:-$DEFAULT_OUT}" "$DEFAULT_OUT")" || exit 1
IIDFILE="$(mktemp)"

lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --target playwright --file web/tests-runtime/images/Dockerfile --tag "$IMAGE" .
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
echo "==> image $IMAGE $IMAGE_ID"

cleanup() {
  local rc=$?
  set +e
  docker cp "$CONTAINER:/rt/tests/results" "$OUT/playwright" >/dev/null 2>&1
  docker rm -f "$CONTAINER" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
  [ -d "$OUT/playwright/measure" ] && echo "==> measurements: $OUT/playwright/measure/<engine>.jsonl"
  lem_checkout_footprint
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

docker network create --internal --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$NETWORK" >/dev/null
docker run --name "$CONTAINER" --label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network "$NETWORK" --init --shm-size 1g --security-opt no-new-privileges \
  --entrypoint sh "$IMAGE_ID" /rt/tests/measure/entry.sh "$@"
