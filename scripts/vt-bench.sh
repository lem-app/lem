#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What it costs to keep terminals in libghostty-vt, for each way to run its
# wasm module in pure Go: parse throughput, memory a terminal, snapshot size
# and time (internal/vtfidelity, TestBench). Prints a table; about ten
# minutes, one thread. Not in the gate: the figures are of the machine it
# runs on.
#
#   scripts/vt-bench.sh
#
# Network: the image build only (Zig, the signed libghostty-vt source and
# modules, wasm2go). The first build compiles the module without SIMD for
# wasm2go, a few minutes.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

IIDFILE="$(mktemp)"
CONTAINER="lem-vt-bench-$$"
cleanup() {
  trap '' INT TERM HUP
  lem_clean_alone "$CONTAINER"
  rm -f "$IIDFILE"
}
trap cleanup EXIT
trap 'trap "" INT TERM HUP; exit 143' INT TERM HUP

lem_builder
docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=vt" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --target bench --file docker/vt.Dockerfile --tag "lem-vt-bench:local-$LEM_CHECKOUT_ID" .
IMAGE_ID="$(cat "$IIDFILE")"
lem_after_build

docker run --rm --name "$CONTAINER" --label "$LEM_LABEL=vt" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network none --security-opt no-new-privileges \
  "$IMAGE_ID" \
  go test -count=1 -v -tags vtw2g -timeout 60m -run '^TestBench$' ./internal/vtfidelity/
lem_checkout_footprint
