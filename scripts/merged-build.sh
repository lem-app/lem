#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Whether this tree still fits together: gate.yml's build job, on the merged
# tree of a queue entry. Two changes that were each green can fail to build as
# one. The Go module is built and vetted with its tests, for Linux and macOS;
# the dashboard has its whole check, tests included; the browser suites are
# type-checked. No Go or browser test runs.
#
#   scripts/merged-build.sh

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"
# shellcheck source=../deploy/pins.env
. "$REPO_ROOT/deploy/pins.env"

LOGS="$(mktemp -d)"
trap 'rm -rf "$LOGS"' EXIT

# image DOCKERFILE [ARG...]: builds it and prints its ID.
image() {
  local file="$1" id deps=()
  shift
  id="$(mktemp -p "$LOGS")"
  mapfile -t deps < <(lem_deps_contexts "$file")
  lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --label "$LEM_LABEL=merged-build" \
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$id" "${deps[@]}" --file "$file" "$@" . >&2
  cat "$id"
}
dashboard() { local id; id="$(image web/dashboard/Dockerfile)" && lem_dashboard_run "$id"; }

lem_builder
names=(go dashboard runtime-specs e2e-specs) pids=()
LEM_GO_TEST_RUN=0 LEM_GO_TEST_RACE=0 scripts/go-test.sh >"$LOGS/go" 2>&1 & pids+=("$!")
dashboard >"$LOGS/dashboard" 2>&1 & pids+=("$!")
image web/tests-runtime/images/Dockerfile --target playwright >"$LOGS/runtime-specs" 2>&1 & pids+=("$!")
image e2e/images/Dockerfile --target playwright --build-arg COTURN_IMAGE="$COTURN_IMAGE" >"$LOGS/e2e-specs" 2>&1 & pids+=("$!")
rc=0
for i in "${!pids[@]}"; do
  if wait "${pids[i]}"; then echo "==> ${names[i]}: ok"; else
    rc=1
    echo "==> ${names[i]}: FAILED"
    cat "$LOGS/${names[i]}"
  fi
done
lem_after_build
exit "$rc"
