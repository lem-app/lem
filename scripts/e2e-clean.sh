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
# Removes everything the Lem harnesses (scripts/e2e.sh, runtime-e2e.sh,
# runtime-mutations.sh, go-test.sh) keep on this machine, and nothing else:
#   - every compose project named lem-e2e-* or lem-rt: containers, volumes,
#     networks (by their compose label), and go-test.sh's container and
#     network (label org.lem.harness);
#   - every image labelled org.lem.harness, and the harness's older per-run
#     tags (lem-e2e-*:local, lem-rt-*:local, lem-go-test:*);
#   - Lem's builder (LEM_BUILDER, default "lem") with its whole cache.
# The next run rebuilds from scratch. It refuses while a harness run is in
# progress (a runner container is up) unless given --force.
#
#   scripts/e2e-clean.sh            # remove it all, print the footprint
#   scripts/e2e-clean.sh --dry-run  # only list what would go
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

dry=0
force=0
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    *) echo "usage: $0 [--dry-run] [--force]" >&2; exit 2 ;;
  esac
done

projects="$({
  docker ps -a --format '{{.Label "com.docker.compose.project"}}'
  docker volume ls --format '{{.Label "com.docker.compose.project"}}'
  docker network ls --format '{{.Label "com.docker.compose.project"}}'
} | grep -E '^(lem-e2e-[a-z0-9-]+|lem-rt)$' | sort -u)"

running="$(docker ps --format '{{.Names}}' | grep -E '^(lem-e2e-[a-z0-9-]+-run|lem-rt-playwright-run)$' || true)"
if [ -n "$running" ] && [ "$force" = 0 ] && [ "$dry" = 0 ]; then
  echo "e2e-clean: a harness run is in progress ($running); stop it or pass --force" >&2
  exit 1
fi

images="$({
  docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}'
  docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' |
    grep -E '^(lem-e2e-[a-z0-9-]+:local|lem-rt-[a-z]+:local|lem-go-test:[A-Za-z0-9_.-]+) ' | awk '{print $2}'
} | sort -u)"

echo "projects: ${projects:-none}" | tr '\n' ' '
echo
echo "images: $(echo "$images" | grep -c . || true)"
echo "builder: $(docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1 && echo "$LEM_BUILDER" || echo none)"
[ "$dry" = 1 ] && exit 0

rc=0
for p in $projects; do
  lem_teardown_project "$p" || rc=1
done
# What go-test.sh runs outside compose: its container and network.
docker ps -aq --filter "label=$LEM_LABEL" | xargs -r docker rm -f >/dev/null 2>&1
docker network ls -q --filter "label=$LEM_LABEL" | xargs -r docker network rm >/dev/null 2>&1
for id in $images; do
  docker image rm --force "$id" >/dev/null 2>&1 || true
done
if docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
  docker buildx rm --force "$LEM_BUILDER" >/dev/null 2>&1 || rc=1
fi
lem_footprint
exit "$rc"
