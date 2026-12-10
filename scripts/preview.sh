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
# Pictures of UI states, for design review before tests are written: the
# own-tab bar and the Workspace header in named states (owner, guest roles,
# long names, connecting, failed) at 320, 390, 768 and 1280 px
# (web/tests-runtime/tests/specs/screens-tab-bar.spec.ts), from the dashboard
# and runtime as built from this checkout, against the runtime harness's fakes.
#
#   scripts/preview.sh                       # every state
#   scripts/preview.sh -g guest              # the states whose name matches
#   RT_PREVIEW_WIDTHS=360,1440 scripts/preview.sh
#   scripts/preview.sh screens -g workspace  # another RT_SCREENS spec
#
# Arguments go to `playwright test --project=chromium`; with no spec named
# first (no argument, or options only), the screens-tab-bar spec. Output: web/tests-runtime/preview-out/*.png (or
# $RT_PREVIEW_OUT; deleted before a run only if these scripts made it, see
# lem_fresh_out in lib/build.sh).
#
# One container (a box, as scripts/rt-box.sh runs: the runtime harness
# Dockerfile's target box, tag lem-rt-box:local-<checkout id>, run by the ID
# just built) holding the fake CP, the fake host, a resolver and the runner,
# on a fresh --internal
# network of its own (no route out): it never waits for or touches the
# lem-rt topology, so it runs beside any checkout's runtime-e2e.sh. No bind
# mounts, no published ports. Not part of the merge gate.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-rt-box:local-$LEM_CHECKOUT_ID"
CONTAINER="lem-rt-preview-$LEM_CHECKOUT_ID-$$"
NETWORK="$CONTAINER"
DEFAULT_OUT="$REPO_ROOT/web/tests-runtime/preview-out"
OUT="$(lem_fresh_out "${RT_PREVIEW_OUT:-$DEFAULT_OUT}" "$DEFAULT_OUT")" || exit 1
IIDFILE="$(mktemp)"
# No spec named (no argument, or only options such as -g): the preview spec.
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
  set +e
  docker cp "$CONTAINER:/rt/tests/results/." "$OUT/playwright" >/dev/null 2>&1
  docker rm -f "$CONTAINER" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
  if [ -d "$OUT/playwright/screens" ]; then
    find "$OUT/playwright/screens" -name '*.png' -exec cp {} "$OUT/" \;
    echo "==> $(find "$OUT" -maxdepth 1 -name '*.png' | wc -l) images in $OUT"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

docker network create --internal --label "$LEM_LABEL=runtime" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" "$NETWORK" >/dev/null
docker run --name "$CONTAINER" --label "$LEM_LABEL=runtime" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network "$NETWORK" --init --shm-size 1g --security-opt no-new-privileges \
  -e RT_PREVIEW_WIDTHS="${RT_PREVIEW_WIDTHS:-}" -e RT_TERM_RENDERER="${RT_TERM_RENDERER:-}" \
  "$IMAGE_ID" sh /usr/local/bin/preview-entry.sh "$@"
