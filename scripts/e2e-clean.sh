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
#   - images by their exact Lem tags (lem-e2e/*, the older lem-e2e-*:local,
#     lem-rt-*:local, lem-go-test:*), never by ID, so another tag on a Lem
#     image stays with its image; and untagged images labelled
#     org.lem.harness (a rebuild's leftovers);
#   - Lem's builder (LEM_BUILDER, default "lem") with its whole cache, only
#     if these scripts created it (lem_builder's mark): a LEM_BUILDER naming
#     any other builder is kept.
# The next run rebuilds from scratch.
#
# It refuses, unless given --force, while anything of a harness is live: a
# running container of a lem-e2e-* or lem-rt project, or one labelled
# org.lem.harness (go-test.sh, a dev container), possibly another checkout's;
# or a build running on the lem builder; checked before the question and
# again right before removing. It prints exactly what it will remove (and
# what it keeps as not Lem's), and removes it only after a "yes" typed at a
# terminal, or with --yes.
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
# and builds running on Lem's builder. Checked before the prompt, and again
# right before anything is removed.
live_now() {
  live_containers="$({
    docker ps --format '{{.Names}} {{.Label "com.docker.compose.project"}}' | awk -v re="$harness" '$2 ~ re {print $1}'
    docker ps --filter "label=$LEM_LABEL" --format '{{.Names}}'
  } | sort -u)"
  live_builds=""
  if [ -n "$builder" ]; then
    live_builds="$(docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -w Running || true)"
  fi
  [ -n "$live_containers$live_builds" ]
}

# Lem's tags (lem-e2e/*, lem-e2e-*, lem-rt-*, lem-go-test, ...): images go by
# these exact tags, never by ID, so a Lem image someone also tagged with a
# name of their own keeps that tag and the image. An untagged image is
# removed by ID only if it carries the harness label (a rebuild's leftover).
lem_tag='^(lem-e2e/[a-z]+:[A-Za-z0-9_.-]+|lem-e2e-[a-z0-9-]+:local|lem-rt-[a-z]+:local|lem-go-test:[A-Za-z0-9_.-]+)$'
tags="$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "$lem_tag" | sort -u)"
untagged="$(docker image ls --filter "label=$LEM_LABEL" --filter dangling=true --format '{{.ID}}' | sort -u)"
others="$(for id in $(docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u); do
  docker image inspect --format '{{range .RepoTags}}{{println .}}{{end}}' "$id" 2>/dev/null
done | grep . | grep -vE "$lem_tag" | sort -u)"
labelled_containers="$(docker ps -a --filter "label=$LEM_LABEL" --format '{{.Names}}')"
labelled_networks="$(docker network ls --filter "label=$LEM_LABEL" --format '{{.Name}}')"
# LEM_BUILDER comes from the environment: only a builder these scripts
# created (lem_builder's mark) is removed.
builder=""
not_ours=""
if docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
  if lem_builder_is_ours; then builder="$LEM_BUILDER"; else not_ours="$LEM_BUILDER"; fi
fi
live_now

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
list "image tags" "$tags"
list "untagged harness images" "$untagged"
list "builder (with its whole cache)" "$builder"
if [ -n "$others$not_ours" ]; then
  echo "and keeps, as not Lem's:"
  list "other tags on Lem images" "$others"
  list "builder $not_ours (LEM_BUILDER), not created by these scripts" "$not_ours"
fi
if [ -n "$live_containers$live_builds" ]; then
  echo "live now:"
  list "running containers" "$live_containers"
  list "running builds on $LEM_BUILDER" "$live_builds"
fi
[ "$dry" = 1 ] && exit 0

refuse_if_live() {
  if live_now && [ "$force" = 0 ]; then
    echo "e2e-clean: a harness run or build is live, possibly another checkout's; refusing. Stop it, or pass --force." >&2
    [ -n "$live_containers" ] && printf '  %s\n' $live_containers >&2
    [ -n "$live_builds" ] && printf '%s\n' "$live_builds" | sed 's/^/  /' >&2
    exit 1
  fi
}
refuse_if_live
if [ "$yes" = 0 ]; then
  if [ -t 0 ]; then
    read -r -p "Remove all of the above? Type yes: " answer
    [ "$answer" = yes ] || { echo "e2e-clean: nothing removed" >&2; exit 1; }
  else
    echo "e2e-clean: not a terminal; pass --yes to remove the above" >&2
    exit 1
  fi
fi
# Something may have started while the question was open.
[ -n "${E2E_CLEAN_AFTER_CONFIRM:-}" ] && eval "$E2E_CLEAN_AFTER_CONFIRM" # e2e-clean-test.sh only
refuse_if_live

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
for t in $tags; do
  docker image rm "$t" >/dev/null 2>&1 || { echo "e2e-clean: could not remove $t" >&2; rc=1; }
done
for id in $untagged; do
  docker image rm "$id" >/dev/null 2>&1 || true
done
if [ -n "$builder" ]; then
  docker buildx rm --force "$builder" >/dev/null 2>&1 || rc=1
fi
lem_footprint
exit "$rc"
