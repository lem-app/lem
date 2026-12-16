#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tmux canary: is the view guard's audit table (viewaudit.go) still the
# truth for every tmux release and master? The sources are fetched in a build
# (the only step with network); TestViewerAuditCanary compares them with no
# network. Weekly, not a merge gate: its answer changes when tmux releases,
# not when a pull request does.
#
#   scripts/tmux-canary.sh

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
# GH_TOKEN only lifts the API rate limit; a build secret, in no layer.
secret=()
if [ -n "${GH_TOKEN:-}" ]; then secret=(--secret id=github_token,env=GH_TOKEN); fi
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --build-arg STAMP="$(date -u +%Y%m%dT%H%M%S)" \
  "${secret[@]}" --file docker/tmux-canary.Dockerfile --output "type=local,dest=$OUT" .
test -s "$OUT/readonly.txt"

echo "==> go-test image"
lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=go-test" \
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
