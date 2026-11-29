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
# Removes what the Lem harnesses (scripts/e2e.sh, runtime-e2e.sh,
# runtime-mutations.sh, go-test.sh) keep on this machine, and nothing else.
#
# By default, everything, from every checkout:
#   - every compose project named lem-e2e-* or lem-rt: containers, volumes,
#     networks (by their compose label), and go-test.sh's container and
#     network (label org.lem.harness);
#   - images by their exact Lem tags (lem-e2e/*, the older lem-e2e-*:local,
#     lem-rt-*, lem-go-test:*, lem-dashboard:*), never by ID, so another tag
#     on a Lem image stays with its image; and untagged images labelled
#     org.lem.harness (a rebuild's leftovers);
#   - Lem's builder (LEM_BUILDER, default "lem") with its whole cache, only
#     if these scripts created it (lem_builder's mark): a LEM_BUILDER naming
#     any other builder is kept.
# The next run rebuilds from scratch. It refuses, unless given --force, while
# anything of a harness is live, this checkout's or another's: a running
# container of a lem-e2e-* or lem-rt project, or one labelled org.lem.harness
# (go-test.sh, a dev container); or a build running on the lem builder.
#
# --mine: only this checkout's: its compose projects (lem-e2e-<checkout id>-*,
# or any whose containers were made from its e2e/ or web/tests-runtime/),
# go-test.sh's container and network, and its images (label
# org.lem.checkout=<this checkout's path>). Never the builder, never another
# checkout's. Refuses only while this checkout's own harness is live.
#
# --stale: the same, for every checkout that no longer exists: a path named
# by an org.lem.checkout label (or a compose working directory) that is no
# longer a git checkout (no .git), as a removed worktree leaves.
#
# Checked before the question and again right before removing. It prints
# exactly what it will remove (and what it keeps as not Lem's), and removes
# it only after a "yes" typed at a terminal, or with --yes.
#
#   scripts/e2e-clean.sh --dry-run      # list what would go, and what is live
#   scripts/e2e-clean.sh                # list, ask, remove, print the footprint
#   scripts/e2e-clean.sh --yes          # the same without asking
#   scripts/e2e-clean.sh --force --yes  # even while something is live
#   scripts/e2e-clean.sh --mine [--dry-run] [--yes]   # this checkout's only
#   scripts/e2e-clean.sh --stale [--dry-run] [--yes]  # removed checkouts' only
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

dry=0
force=0
yes=0
mode=all
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    --force) force=1 ;;
    --yes) yes=1 ;;
    --mine | --stale)
      [ "$mode" = all ] || { echo "$0: --mine and --stale are exclusive" >&2; exit 2; }
      mode="${a#--}" ;;
    *) echo "usage: $0 [--mine | --stale] [--dry-run] [--yes] [--force]" >&2; exit 2 ;;
  esac
done

harness='^(lem-e2e-[a-z0-9-]+|lem-rt)$'
# Lem's tags (lem-e2e/*, lem-e2e-*, lem-rt-*, lem-go-test, ...): images go by
# these exact tags, never by ID, so a Lem image someone also tagged with a
# name of their own keeps that tag and the image. An untagged image is
# removed by ID only if it carries the harness label (a rebuild's leftover).
lem_tag='^(lem-e2e/[a-z]+:[A-Za-z0-9_.-]+|lem-e2e-[a-z0-9-]+:local|lem-rt-[a-z]+:[A-Za-z0-9_.-]+|lem-go-test:[A-Za-z0-9_.-]+|lem-dashboard:[A-Za-z0-9_.-]+)$'

# Every harness container, as "name|state|project|checkout": a compose
# project's (by name) or one labelled org.lem.harness. Its checkout is its
# org.lem.checkout label (go-test.sh), else its compose project's directory
# less e2e/ or web/tests-runtime/; "-" when neither says.
scan_containers() {
  docker ps -a --format '{{.Names}}|{{.State}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "org.lem.checkout"}}|{{.Label "org.lem.harness"}}' |
    awk -F'|' -v re="$harness" '$3 ~ re || $6 != ""' |
    while IFS='|' read -r name state project wd co _; do
      if [ -z "$co" ] && [ -n "$wd" ]; then co="${wd%/e2e}"; co="${co%/web/tests-runtime}"; fi
      printf '%s|%s|%s|%s\n' "$name" "$state" "$project" "${co:--}"
    done
}
# Every harness image, as "id|checkout|tag tag ...".
scan_images() {
  docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u | while read -r id; do
    docker image inspect --format "{{.Id}}|{{range \$k, \$v := .Config.Labels}}{{if eq \$k \"$LEM_CHECKOUT_LABEL\"}}{{\$v}}{{end}}{{end}}|{{range .RepoTags}}{{.}} {{end}}" "$id" 2>/dev/null
  done
}
all_containers="$(scan_containers)"
all_images="$(scan_images)"
all_networks="$(docker network ls --filter "label=$LEM_LABEL" --format "{{.Name}}|{{.Label \"$LEM_CHECKOUT_LABEL\"}}")"

# The checkouts in scope (--mine, --stale), one path a line, and their ids.
scope=""
case "$mode" in
  mine) scope="$REPO_ROOT" ;;
  stale)
    scope="$({
      cut -d'|' -f4 <<<"$all_containers"
      cut -d'|' -f2 <<<"$all_images"
      cut -d'|' -f2 <<<"$all_networks"
    } | grep -v '^-\?$' | sort -u | while read -r p; do [ -e "$p/.git" ] || echo "$p"; done)" ;;
esac
scope_ids="$(while read -r p; do [ -n "$p" ] && printf '%s' "$p" | sha256sum | cut -c1-8; done <<<"$scope")"
in_scope() { [ "$mode" = all ] || { [ -n "$1" ] && grep -qxF -- "$1" <<<"$scope"; }; }

# Compose projects: by name, or by the checkout of their containers.
projects="$({
  cut -d'|' -f3 <<<"$all_containers"
  docker volume ls --format '{{.Label "com.docker.compose.project"}}'
  docker network ls --format '{{.Label "com.docker.compose.project"}}'
} | grep -E "$harness" | sort -u | while read -r p; do
  if [ "$mode" = all ]; then echo "$p"; continue; fi
  for id in $scope_ids; do
    case "$p" in "lem-e2e-$id-"*) echo "$p"; continue 2 ;; esac
  done
  awk -F'|' -v p="$p" '$3 == p {print $4}' <<<"$all_containers" | sort -u | while read -r co; do
    in_scope "$co" && { echo "$p"; break; }
  done
done | sort -u)"

# Outside compose (go-test.sh, dev containers): by the harness label.
labelled_containers="$(awk -F'|' '$3 == "" {print $1 "|" $4}' <<<"$all_containers" | grep . |
  while IFS='|' read -r n co; do in_scope "$co" && echo "$n"; done)"
labelled_networks="$(grep . <<<"$all_networks" | while IFS='|' read -r n co; do in_scope "$co" && echo "$n"; done)"

# Images: everything with a Lem tag, or, scoped, the checkout's own images.
if [ "$mode" = all ]; then
  tags="$(docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E "$lem_tag" | sort -u)"
  untagged="$(docker image ls --filter "label=$LEM_LABEL" --filter dangling=true --format '{{.ID}}' | sort -u)"
  chosen="$all_images"
else
  chosen="$(grep . <<<"$all_images" | while IFS='|' read -r id co t; do in_scope "$co" && echo "$id|$co|$t"; done)"
  tags="$(cut -d'|' -f3 <<<"$chosen" | tr ' ' '\n' | grep -E "$lem_tag" | sort -u)"
  untagged="$(awk -F'|' '$3 == "" {print $1}' <<<"$chosen" | grep . | sort -u)"
fi
others="$(cut -d'|' -f3 <<<"$chosen" | tr ' ' '\n' | grep . | grep -vE "$lem_tag" | sort -u)"

# LEM_BUILDER comes from the environment: only a builder these scripts
# created (lem_builder's mark) is removed, and only by the full clean.
builder=""
not_ours=""
if [ "$mode" = all ] && docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
  if lem_builder_is_ours; then builder="$LEM_BUILDER"; else not_ours="$LEM_BUILDER"; fi
fi

# Live: running containers in scope (a harness project's or labelled), each
# with its checkout; and, for the full clean, builds running on Lem's
# builder. Checked before the prompt, and again right before removing.
live_now() {
  live_containers="$(scan_containers | while IFS='|' read -r n state p co; do
    [ "$state" = running ] || continue
    if [ "$mode" = all ] || grep -qxF -- "$n" <<<"$labelled_containers" || { [ -n "$p" ] && grep -qxF -- "$p" <<<"$projects"; }; then
      case "$co" in
        "$REPO_ROOT") echo "$n (this checkout)" ;;
        -) echo "$n (checkout unknown)" ;;
        *) echo "$n (ANOTHER CHECKOUT: $co)" ;;
      esac
    fi
  done | sort -u)"
  live_builds=""
  if [ -n "$builder" ]; then
    live_builds="$(docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -w Running || true)"
  fi
  [ -n "$live_containers$live_builds" ]
}
live_now

list() { # name, items
  local n
  n="$(printf '%s\n' "$2" | grep -c . || true)"
  echo "$1 ($n):"
  [ "$n" = 0 ] || printf '%s\n' "$2" | grep . | sed 's/^/  /'
}
case "$mode" in
  all) echo "e2e-clean will remove (every checkout's):" ;;
  mine) echo "e2e-clean --mine will remove (this checkout's, $REPO_ROOT, id $LEM_CHECKOUT_ID):" ;;
  stale) echo "e2e-clean --stale will remove (checkouts that no longer exist):"
    list "stale checkouts" "$scope" ;;
esac
list "compose projects (containers, volumes, networks)" "$projects"
list "harness containers" "$labelled_containers"
list "harness networks" "$labelled_networks"
list "image tags" "$tags"
list "untagged harness images" "$untagged"
[ "$mode" = all ] && list "builder (with its whole cache)" "$builder"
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
    if grep -q 'ANOTHER CHECKOUT\|checkout unknown' <<<"$live_containers"; then
      echo "e2e-clean: ANOTHER CHECKOUT'S HARNESS MAY BE RUNNING (below); a full clean would remove what it is using, so refusing. Use --mine for this checkout's only, or wait; --force overrides." >&2
    else
      echo "e2e-clean: a harness run or build is live, possibly another checkout's; refusing. Stop it, or pass --force." >&2
    fi
    [ -n "$live_containers" ] && printf '%s\n' "$live_containers" | sed 's/^/  /' >&2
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
# Without --force: an image a container still uses (one that started since)
# is refused by Docker, and kept.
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
