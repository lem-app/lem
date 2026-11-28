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
# The next run rebuilds from scratch.
#
# It refuses, unless given --force, while anything of a harness is live: a
# running container of a lem-e2e-* or lem-rt project, or one labelled
# org.lem.harness (go-test.sh, a dev container), possibly another checkout's;
# or a build running on the lem builder. It prints exactly what it will
# remove, and removes it only after a "yes" typed at a terminal, or with
# --yes.
#
#   scripts/e2e-clean.sh --dry-run      # list what would go, and what is live
#   scripts/e2e-clean.sh                # list, ask, remove, print the footprint
#   scripts/e2e-clean.sh --yes          # the same without asking
#   scripts/e2e-clean.sh --force --yes  # even while something is live
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

dry=0
force=0
yes=0
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    --yes) yes=1 ;;
    *) echo "usage: $0 [--dry-run] [--yes] [--force]" >&2; exit 2 ;;
  esac
done

harness='^(lem-e2e-[a-z0-9-]+|lem-rt)$'
projects="$({
  docker ps -a --format '{{.Label "com.docker.compose.project"}}'
  docker volume ls --format '{{.Label "com.docker.compose.project"}}'
  docker network ls --format '{{.Label "com.docker.compose.project"}}'
} | grep -E "$harness" | sort -u)"

# Live: running containers of a harness project or with the harness label,
# and builds running on Lem's builder.
live_containers="$({
  docker ps --format '{{.Names}} {{.Label "com.docker.compose.project"}}' | awk -v re="$harness" '$2 ~ re {print $1}'
  docker ps --filter "label=$LEM_LABEL" --format '{{.Names}}'
} | sort -u)"
live_builds="$(docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -w Running || true)"

images="$({
  docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}'
  docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' |
    grep -E '^(lem-e2e-[a-z0-9-]+:local|lem-rt-[a-z]+:local|lem-go-test:[A-Za-z0-9_.-]+) ' | awk '{print $2}'
} | sort -u)"
labelled_containers="$(docker ps -a --filter "label=$LEM_LABEL" --format '{{.Names}}')"
labelled_networks="$(docker network ls --filter "label=$LEM_LABEL" --format '{{.Name}}')"
builder="$(docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1 && echo "$LEM_BUILDER")"

list() { # name, items
  local n
  n="$(printf '%s\n' "$2" | grep -c . || true)"
  echo "$1 ($n):"
  [ "$n" = 0 ] || printf '%s\n' "$2" | grep . | sed 's/^/  /'
}
echo "e2e-clean will remove:"
list "compose projects (containers, volumes, networks)" "$projects"
list "harness containers" "$labelled_containers"
list "harness networks" "$labelled_networks"
list "images" "$(for id in $images; do docker image inspect --format '{{.ID}} {{join .RepoTags ","}}' "$id" 2>/dev/null | sed -E 's/^sha256:(.{12})[^ ]*/\1/'; done)"
list "builder (with its whole cache)" "$builder"
if [ -n "$live_containers$live_builds" ]; then
  echo "live now:"
  list "running containers" "$live_containers"
  list "running builds on $LEM_BUILDER" "$live_builds"
fi
[ "$dry" = 1 ] && exit 0

if [ -n "$live_containers$live_builds" ] && [ "$force" = 0 ]; then
  echo "e2e-clean: a harness run or build is live (above), possibly another checkout's; refusing. Stop it, or pass --force." >&2
  exit 1
fi
if [ "$yes" = 0 ]; then
  if [ -t 0 ]; then
    read -r -p "Remove all of the above? Type yes: " answer
    [ "$answer" = yes ] || { echo "e2e-clean: nothing removed" >&2; exit 1; }
  else
    echo "e2e-clean: not a terminal; pass --yes to remove the above" >&2
    exit 1
  fi
fi

# E2E_CLEAN_NOOP=1 (scripts/e2e-clean-test.sh): every check above, nothing
# removed, so a broken guard in a test cannot remove anything.
if [ -n "${E2E_CLEAN_NOOP:-}" ]; then
  echo "e2e-clean: would remove the above (E2E_CLEAN_NOOP)"
  exit 0
fi

rc=0
for p in $projects; do
  lem_teardown_project "$p" || rc=1
done
# What go-test.sh and dev containers run outside compose.
for c in $labelled_containers; do docker rm -f "$c" >/dev/null 2>&1; done
for n in $labelled_networks; do docker network rm "$n" >/dev/null 2>&1; done
for id in $images; do
  docker image rm --force "$id" >/dev/null 2>&1 || true
done
if [ -n "$builder" ]; then
  docker buildx rm --force "$LEM_BUILDER" >/dev/null 2>&1 || rc=1
fi
lem_footprint
exit "$rc"
