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
    --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --iidfile "$id" "${deps[@]}" --file "$file" "$@" . >&2 || return
  cat "$id"
}
dashboard() { local id; id="$(image web/dashboard/Dockerfile)" && lem_dashboard_run "$id"; }

lem_builder
rc=0
ended() { # NAME STATUS
  if [ "$2" = 0 ]; then echo "==> $1: ok"; return; fi
  rc=1
  echo "==> $1: FAILED"
  cat "$LOGS/$1"
}
names=(go runtime-specs e2e-specs) pids=()
LEM_GO_TEST_RUN=0 LEM_GO_TEST_RACE=0 scripts/go-test.sh >"$LOGS/go" 2>&1 & pids+=("$!")
image web/tests-runtime/images/Dockerfile --target playwright >"$LOGS/runtime-specs" 2>&1 & pids+=("$!")
image e2e/images/Dockerfile --target playwright --build-arg COTURN_IMAGE="$COTURN_IMAGE" >"$LOGS/e2e-specs" 2>&1 & pids+=("$!")
for i in "${!pids[@]}"; do
  status=0
  wait "${pids[i]}" || status=$?
  ended "${names[i]}" "$status"
done
# Alone: its tests have limits of seconds, which they miss beside the builds.
status=0
dashboard >"$LOGS/dashboard" 2>&1 || status=$?
ended dashboard "$status"
lem_after_build
exit "$rc"
