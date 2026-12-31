#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Writes the files that are made from the wire protocol's schema
# (internal/protocol/wire/gen): docs/protocol/messages.md, the browser runtime's
# lem-wire-frame.js and protocol/vectors/wire/. The generator runs in the Go
# tests' container, with no network, and nothing is written here unless it ends
# well. In a merge these files are never put together by hand: settle
# schema.json and the generator, then run this. The vectors of Lock and of the
# signatures are not among them: those are made anew only on purpose.
#
#   scripts/generate.sh

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

lem_builder
mapfile -t DEPS < <(lem_deps_contexts docker/go.Dockerfile)
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$WORK/image" \
  "${DEPS[@]}" \
  --file docker/go.Dockerfile --tag "lem-go-test:local-$LEM_CHECKOUT_ID" .
lem_after_build

docker run --rm --init --network none --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --security-opt no-new-privileges \
  --tmpfs /tmp:rw,exec,nosuid,nodev,size=2g "$(cat "$WORK/image")" \
  sh -c 'set -e; d="$(mktemp -d)"; go run ./internal/protocol/wire/gen -root "$d" >&2; tar -cf - -C "$d" docs internal protocol' >"$WORK/files"
tar -xf "$WORK/files" --no-same-permissions
git --no-pager diff --stat -- docs/protocol internal/control/web/lem-wire-frame.js protocol/vectors/wire
