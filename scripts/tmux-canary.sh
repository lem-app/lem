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
# The tmux canary: is the view guard's audit table (viewerAudit,
# internal/engine/resources/internal/tmux/viewaudit.go) still the truth?
#
# 1. docker/tmux-canary.Dockerfile, built with network access (the only
#    step that has any), downloads the source of every tmux release from 3.2
#    and of master and lists the commands each marks CMD_READONLY
#    (scripts/tmux-readonly.sh) in readonly.txt. Output only, no image.
# 2. TestViewerAuditCanary, in the go-test image (scripts/go-test.sh's, by
#    the ID just built) with no network, compares readonly.txt with the
#    table: it fails when tmux has released a version that is not in it
#    (view attachments are refused on it until then), when a release's set
#    differs, or when master's differs from the newest, and says what to
#    audit.
#
# Run weekly and by hand (.github/workflows/tmux-canary.yml), not as a merge
# gate: its answer changes when tmux releases, not when a pull request does.
#
#   scripts/tmux-canary.sh
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

OUT="$(mktemp -d)"
IIDFILE="$(mktemp)"
CONTAINER="lem-tmux-canary-$$"
IMAGE="${LEM_GO_TEST_IMAGE:-lem-go-test:local-$LEM_CHECKOUT_ID}"
cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$OUT" "$IIDFILE"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP

lem_builder
echo "==> tmux sources: CMD_READONLY per release and master (network: this build only)"
# GH_TOKEN (CI's token), if set, only lifts the API rate limit for the
# release list; it is a build secret, in no layer.
secret=()
if [ -n "${GH_TOKEN:-}" ]; then secret=(--secret id=github_token,env=GH_TOKEN); fi
docker buildx build --builder "$LEM_BUILDER" --build-arg STAMP="$(date -u +%Y%m%dT%H%M%S)" \
  "${secret[@]}" --file docker/tmux-canary.Dockerfile --output "type=local,dest=$OUT" .
test -s "$OUT/readonly.txt"

echo "==> go-test image"
docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$IIDFILE" \
  --file docker/go.Dockerfile --tag "$IMAGE" .
IMAGE_ID="$(cat "$IIDFILE")"
lem_after_build

echo "==> TestViewerAuditCanary (no network)"
docker run --rm -i --name "$CONTAINER" --label "$LEM_LABEL=go-test" \
  --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --network none --security-opt no-new-privileges \
  "$IMAGE_ID" \
  sh -c 'cat > /tmp/readonly.txt && LEM_TMUX_READONLY=/tmp/readonly.txt \
    go test -count=1 -v -run "^TestViewerAuditCanary$" ./internal/engine/resources/internal/tmux/' \
  < "$OUT/readonly.txt"
