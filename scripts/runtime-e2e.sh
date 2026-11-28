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
# The browser runtime harness (web/tests-runtime/README.md): the real
# resource-frame runtime and dashboard against a fake control plane and a
# fake host, in Docker, driven by Playwright.
#
#   scripts/runtime-e2e.sh                          # every spec, every engine
#   scripts/runtime-e2e.sh --project=chromium -g O-08
#   RT_MUTATE=sw-toplevel-network scripts/runtime-e2e.sh --project=chromium -g O-08
#
# RT_MUTATE names entries of web/tests-runtime/fakecp/mutations.json: the
# fake CP serves the runtime (or the dashboard) with that control removed, so
# a run shows the spec that guards it failing.
#
# Its own compose project (lem-rt), network and subnet (172.30.232.0/24):
# it never touches the e2e harness. Images are built with network access;
# the run itself has none. Output: web/tests-runtime/out/ (or $RT_OUT).
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

PROJECT=lem-rt
COMPOSE=(docker compose --file web/tests-runtime/compose.yaml --project-name "$PROJECT")
RUNNER="$PROJECT-playwright-run"
OUT="${RT_OUT:-$REPO_ROOT/web/tests-runtime/out}"

say() { printf '==> %s\n' "$*"; }

cleanup() {
  local rc=$?
  set +e
  "${COMPOSE[@]}" --profile run logs --no-color fakecp fakehost >"$OUT/compose.log" 2>&1
  docker cp "$RUNNER:/rt/tests/results" "$OUT/playwright" >/dev/null 2>&1
  docker rm -f "$RUNNER" >/dev/null 2>&1
  "${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  exit "$rc"
}

check_containment() {
  local net="${PROJECT}_rt" id
  [ "$(docker network inspect --format '{{.Internal}}' "$net")" = "true" ] || { echo "containment: $net is not internal" >&2; return 1; }
  for id in $("${COMPOSE[@]}" ps --all --quiet); do
    docker inspect --format '{{.Name}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}} {{end}}' "$id" | {
      read -r name privileged mode ports mounts || true
      case "$mode" in "$net" | none) ;; *) echo "containment: $name uses $mode" >&2; exit 1 ;; esac
      [ "$privileged" = "false" ] && [ "$ports" = "0" ] || { echo "containment: $name is privileged or publishes ports" >&2; exit 1; }
      for m in $mounts; do [ "$m" = "volume" ] || { echo "containment: $name has a $m mount" >&2; exit 1; }; done
    }
  done
}

rm -rf "$OUT"
mkdir -p "$OUT"

say "building images (lem-rt-*:local, builder $LEM_BUILDER)"
lem_builder
"${COMPOSE[@]}" --profile run build --quiet --builder "$LEM_BUILDER"
lem_after_build
"${COMPOSE[@]}" --profile run down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1 || true
docker rm -f "$RUNNER" >/dev/null 2>&1 || true
trap cleanup EXIT

say "starting (mutations: ${RT_MUTATE:-none})"
"${COMPOSE[@]}" up --detach --quiet-pull fakecp fakehost
check_containment

say "running the suite"
"${COMPOSE[@]}" run --name "$RUNNER" playwright pnpm exec playwright test "$@"
