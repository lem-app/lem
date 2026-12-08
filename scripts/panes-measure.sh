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
# ADR-0015 step 0: the workspaces-and-panes browser measurements
# (web/tests-runtime/tests/measure-panes/, results in
# docs/adr/0015-measurements.md), on Chromium, Firefox and WebKit. Not part
# of the merge gate: they measure browsers, and the dashboard and terminal
# frame as built from this checkout, against the runtime harness's fakes.
#
#   scripts/panes-measure.sh                                 # all, every engine
#   scripts/panes-measure.sh --project=chromium -g M-4
#   PANES_CPUS=8 PANES_MEMORY=16g scripts/panes-measure.sh -g M-1
#   PANES_HEADLESS=1 scripts/panes-measure.sh               # no Xvfb
#   PANES_LABEL_SUFFIX=u.lem.test scripts/panes-measure.sh  # labels same-site with D
#
# One container from the runtime harness's Dockerfile (target
# panes-measure, its own tag lem-rt-panes:local-<checkout id>, run by the
# ID just built), holding the fake CP, the fake host, a resolver and the
# runner, on a fresh --internal network of its own (no route out), so it
# never waits for or touches the lem-rt topology. Limited to PANES_CPUS
# CPUs (default 4) and PANES_MEMORY (default 8g), a mid-range laptop's
# share rather than this machine's. No bind mounts, no published ports.
# Output: web/tests-runtime/panes-out/ (or $RT_PANES_OUT; deleted before a
# run only if these scripts made it, see lem_fresh_out in lib/build.sh).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="${RT_PANES_IMAGE:-lem-rt-panes:local-$LEM_CHECKOUT_ID}"
CONTAINER="lem-rt-panes-$LEM_CHECKOUT_ID-$$"
NETWORK="$CONTAINER"
DEFAULT_OUT="$REPO_ROOT/web/tests-runtime/panes-out"
OUT="$(lem_fresh_out "${RT_PANES_OUT:-$DEFAULT_OUT}" "$DEFAULT_OUT")" || exit 1
IIDFILE="$(mktemp)"

lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --target panes-measure --file web/tests-runtime/images/Dockerfile --tag "$IMAGE" .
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
  [ -d "$OUT/playwright/panes-measure" ] && echo "==> measurements: $OUT/playwright/panes-measure/<engine>.jsonl"
  lem_checkout_footprint
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

docker network create --internal --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$NETWORK" >/dev/null
docker run --name "$CONTAINER" --label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network "$NETWORK" --init --shm-size 1g --security-opt no-new-privileges \
  --cpus "${PANES_CPUS:-4}" --memory "${PANES_MEMORY:-8g}" \
  -e PANES_HEADLESS="${PANES_HEADLESS:-}" -e PANES_LABEL_SUFFIX="${PANES_LABEL_SUFFIX:-}" -e RT_TERM_RENDERER="${RT_TERM_RENDERER:-}" \
  "$IMAGE_ID" sh /rt/tests/measure-panes/entry.sh "$@"
