#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Pictures of UI states for design review: the own-tab bar and the Workspace
# header in named states at 320 to 1280 px (screens-tab-bar.spec.ts), in an
# rt-box container. Output: web/tests-runtime/preview-out/*.png.
#
#   scripts/preview.sh                       # every state
#   scripts/preview.sh -g guest              # the states whose name matches
#   RT_PREVIEW_WIDTHS=360,1440 scripts/preview.sh
#   scripts/preview.sh screens -g workspace  # another RT_SCREENS spec

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

IMAGE="lem-rt-box:local-$LEM_CHECKOUT_ID"
CONTAINER="lem-rt-preview-$LEM_CHECKOUT_ID-$$"
NETWORK="$CONTAINER"
DEFAULT_OUT="$REPO_ROOT/web/tests-runtime/preview-out"
OUT="$(lem_fresh_out "${RT_PREVIEW_OUT:-$DEFAULT_OUT}" "$DEFAULT_OUT")" || exit 1
IIDFILE="$(mktemp)"
case "${1:--}" in -*) set -- screens-tab-bar "$@" ;; esac

lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BAKE_PROGRESS:-quiet}" \
  --label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --target box --file web/tests-runtime/images/Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build
echo "==> image $IMAGE $IMAGE_ID"

cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  set +e
  lem_ended 60 cp "$CONTAINER:/rt/tests/results/." "$OUT/playwright" >/dev/null 2>&1
  lem_clean "$CONTAINER" -- "$NETWORK"
  if [ -d "$OUT/playwright/screens" ]; then
    find "$OUT/playwright/screens" -name '*.png' -exec cp {} "$OUT/" \;
    echo "==> $(find "$OUT" -maxdepth 1 -name '*.png' | wc -l) images in $OUT"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

lem_cores_take preview
docker network create --internal --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$NETWORK" >/dev/null
docker run --name "$CONTAINER" --label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network "$NETWORK" --init --shm-size 1g --cpus "$LEM_CORES_CAP" --security-opt no-new-privileges \
  -e RT_PREVIEW_WIDTHS="${RT_PREVIEW_WIDTHS:-}" -e RT_TERM_RENDERER="${RT_TERM_RENDERER:-}" \
  "$IMAGE_ID" sh /usr/local/bin/preview-entry.sh "$@"
