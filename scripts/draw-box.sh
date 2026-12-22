#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The row renderer (internal/control/web/draw*.js) in a sealed box: its node
# tests, its cells held to the decoder over every recording, its tests in
# Chromium, WebKit and Firefox, and its bench against xterm.js. Not the merge
# gate. The box has no network; the frames it draws are made at build time by
# the engine's own screen package (web/tests-draw/record).
#
#   scripts/draw-box.sh                         # unit, cells and test: what a change needs
#   scripts/draw-box.sh test chromium seams     # browsers, and a part of a test's name
#   scripts/draw-box.sh bench chromium xterm-dom,rows-webgl [sections]
#
# Output (screenshots, results, bench JSON) lands in web/tests-draw/out/.
# There is no GPU in the box: WebGL is the browsers' software GL, and the
# bench's figures are of this machine.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args passed "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IMAGE="lem-draw-box:local-$LEM_CHECKOUT_ID"
OUT="$REPO_ROOT/web/tests-draw/out"
LABELS=(--label "$LEM_LABEL=draw" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT")
IIDFILE="$(mktemp)"
lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --progress "${LEM_BAKE_PROGRESS:-quiet}" "${LABELS[@]}" \
  --iidfile "$IIDFILE" --target box --file web/tests-draw/Dockerfile --tag "$IMAGE" . >/dev/null
IMAGE_ID="$(cat "$IIDFILE")"
rm -f "$IIDFILE"
lem_after_build

NAME="lem-draw-box-$LEM_CHECKOUT_ID-$$"
cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  mkdir -p "$OUT"
  lem_ended 60 cp "$NAME:/out/." "$OUT/" >/dev/null 2>&1 || true
  lem_clean_alone "$NAME"
  exit "$rc"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

if [ "$#" -eq 0 ]; then
  cmd=(sh -c 'node run.mjs unit && node run.mjs cells && node run.mjs test')
else
  cmd=(node run.mjs "$@")
fi
docker run --name "$NAME" "${LABELS[@]}" --network none --init --shm-size 1g \
  --security-opt no-new-privileges "$IMAGE_ID" "${cmd[@]}"
