#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The workspaces-and-panes browser measurements
# (web/tests-runtime/tests/measure-panes/). Not part of the merge gate.
#
#   scripts/panes-measure.sh                                 # all, every engine
#   scripts/panes-measure.sh --project=chromium
#   PANES_CPUS=8 PANES_MEMORY=16g scripts/panes-measure.sh
#   PANES_HEADLESS=1 scripts/panes-measure.sh               # no Xvfb
#   PANES_LABEL_SUFFIX=u.lem.test scripts/panes-measure.sh  # labels same-site with D
#
# The CPU and memory defaults are a mid-range laptop's share, not this
# machine's.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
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
