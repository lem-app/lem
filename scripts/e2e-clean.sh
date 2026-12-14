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
# Removes what the Lem harnesses (scripts/e2e.sh, runtime-e2e.sh, go-test.sh,
# installer-test.sh, release-test.sh) keep on this machine, and nothing else.
#
# By default, everything, from every checkout:
#   - every compose project named lem-e2e-* or lem-rt(-*): containers, volumes,
#     networks (by their compose label), and go-test.sh's container and
#     network (label org.lem.harness);
#   - images by their exact Lem tags (lem-e2e/*, the older lem-e2e-*:local,
#     lem-rt-*, lem-go-test:*, lem-installer-test:*, lem-release-test:*,
#     lem-dashboard:*), matched by name alone,
#     label or not (Lem's own namespace), never by ID, so another tag on a
#     Lem image stays with its image; and untagged images labelled
#     org.lem.harness (a rebuild's leftovers);
#   - Lem's builder (LEM_BUILDER, default "lem") with its whole cache, only
#     if these scripts created it (lem_builder's mark): a LEM_BUILDER naming
#     any other builder is kept.
# The next run rebuilds from scratch. It refuses, unless given --force, while
# anything of a harness is live, this checkout's or another's: a running
# container of a lem-e2e-* or lem-rt(-*) project, or one labelled org.lem.harness
# (go-test.sh, a dev container); or a build running on the lem builder.
#
# --mine: only this checkout's: its compose projects (lem-e2e-<checkout id>-*,
# lem-rt-<checkout id>-*, or any whose containers were made from its e2e/ or
# web/tests-runtime/),
# go-test.sh's container and network, and its images (label
# org.lem.checkout=<this checkout's path>). Never the builder, never another
# checkout's. Refuses only while this checkout's own harness is live.
#
# --stale: the same, for every checkout that no longer exists, on positive
# evidence only: a path named by an org.lem.checkout label (or a compose
# working directory) whose parent is a searchable directory without it, or
# that is a searchable directory without .git (lem_checkout_gone in
# lib/build.sh). A path it cannot tell about (parent missing or unreadable:
# another mount namespace, an unmounted volume) is kept, and listed.
# `--stale --dry-run` is read-only and cheap (a few listings, one inspect):
# run it any time.
#
# Every Docker listing is checked: if one fails, nothing is removed and the
# script exits 1. --mine and --stale refuse, even with --force, when a
# chosen project has running containers of another checkout.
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

# lem-rt alone: the fixed project of the runtime harness before its runs
# got projects of their own.
harness='^(lem-e2e-[a-z0-9-]+|lem-rt|lem-rt-[a-z0-9-]+)$'
# Lem's tags (lem-e2e/*, lem-e2e-*, lem-rt-*, lem-go-test, ...): images go by
# these exact tags, never by ID, so a Lem image someone also tagged with a
# name of their own keeps that tag and the image. An untagged image is
# removed by ID only if it carries the harness label (a rebuild's leftover).
lem_tag='^(lem-e2e/[a-z]+:[A-Za-z0-9_.-]+|lem-e2e-[a-z0-9-]+:local|lem-rt-[a-z]+:[A-Za-z0-9_.-]+|lem-go-test:[A-Za-z0-9_.-]+|lem-harness-test:[A-Za-z0-9_.-]+|lem-installer-test:[A-Za-z0-9_.-]+|lem-release-test:[A-Za-z0-9_.-]+|lem-dashboard:[A-Za-z0-9_.-]+)$'

# Every Docker listing goes through dl: one that fails ends the script
# (exit 1) before anything is chosen or removed. A failed listing must never
# read as "nothing there": that would hide a live run, or leave projects
# chosen from the listings that did succeed.
dl() {
  local out
  if ! out="$(docker "$@")"; then
    echo "e2e-clean: \`docker $1 $2\` failed; refusing (a failed listing could hide a live harness). Nothing removed." >&2
    return 1
  fi
  printf '%s\n' "$out"
}

# Every harness container, as "name|state|project|checkout": a compose
# project's (by name) or one labelled org.lem.harness. Its checkout is its
# compose project's directory less e2e/ or web/tests-runtime/, else its
# org.lem.checkout label (go-test.sh); "-" when neither says.
scan_containers() {
  local raw
  raw="$(dl ps -a --format '{{.Names}}|{{.State}}|{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "org.lem.checkout"}}|{{.Label "org.lem.harness"}}')" || return 1
  awk -F'|' -v re="$harness" '$3 ~ re || $6 != ""' <<<"$raw" |
    while IFS='|' read -r name state project wd co _; do
      # The compose directory first: org.lem.checkout is also inherited
      # from the image, which may be another checkout's.
      # (scripts/bundle-test.sh's projects run from deploy/test,
      # deploy/control and deploy/turn.)
      if [ -n "$wd" ]; then co="${wd%/e2e}"; co="${co%/web/tests-runtime}"; co="${co%/deploy/*}"; fi
      printf '%s|%s|%s|%s\n' "$name" "$state" "$project" "${co:--}"
    done
}
# Every harness image, as "id|checkout|tag tag ...", in one inspect.
scan_images() {
  local ids
  ids="$(dl image ls --filter "label=$LEM_LABEL" --format '{{.ID}}')" || return 1
  ids="$(grep . <<<"$ids" | sort -u)"
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086 # image IDs, no spaces
  dl image inspect --format "{{.Id}}|{{range \$k, \$v := .Config.Labels}}{{if eq \$k \"$LEM_CHECKOUT_LABEL\"}}{{\$v}}{{end}}{{end}}|{{range .RepoTags}}{{.}} {{end}}" $ids
}
all_containers="$(scan_containers)" || exit 1
all_images="$(scan_images)" || exit 1
all_networks="$(dl network ls --filter "label=$LEM_LABEL" --format "{{.Name}}|{{.Label \"$LEM_CHECKOUT_LABEL\"}}")" || exit 1

# The checkouts in scope (--mine, --stale), one path a line, and their ids.
# --stale takes a path only on positive evidence that it is gone
# (lem_checkout_gone); one it cannot tell about is kept, and listed.
scope=""
undetermined=""
case "$mode" in
  mine) scope="$REPO_ROOT" ;;
  stale)
    while read -r p; do
      [ -n "$p" ] || continue
      lem_checkout_gone "$p"
      case $? in
        0) scope="$scope$p"$'\n' ;;
        2) undetermined="$undetermined$p"$'\n' ;;
      esac
    done < <({
      cut -d'|' -f4 <<<"$all_containers"
      cut -d'|' -f2 <<<"$all_images"
      cut -d'|' -f2 <<<"$all_networks"
    } | grep -v '^-\?$' | sort -u) ;;
esac
scope_ids="$(while read -r p; do [ -n "$p" ] && printf '%s' "$p" | sha256sum | cut -c1-8; done <<<"$scope")"
in_scope() { [ "$mode" = all ] || { [ -n "$1" ] && grep -qxF -- "$1" <<<"$scope"; }; }

# Compose projects: by name, or by the checkout of their containers.
volume_projects="$(dl volume ls --format '{{.Label "com.docker.compose.project"}}')" || exit 1
network_projects="$(dl network ls --format '{{.Label "com.docker.compose.project"}}')" || exit 1
projects="$(printf '%s\n%s\n%s\n' "$(cut -d'|' -f3 <<<"$all_containers")" "$volume_projects" "$network_projects" |
  grep -E "$harness" | sort -u | while read -r p; do
  if [ "$mode" = all ]; then echo "$p"; continue; fi
  for id in $scope_ids; do
    case "$p" in "lem-e2e-$id-"* | "lem-rt-$id-"*) echo "$p"; continue 2 ;; esac
  done
  awk -F'|' -v p="$p" '$3 == p {print $4}' <<<"$all_containers" | sort -u | while read -r co; do
    in_scope "$co" && { echo "$p"; break; }
  done
done | sort -u)"

# Outside compose (go-test.sh, dev containers): by the harness label.
labelled_containers="$(awk -F'|' '$3 == "" {print $1 "|" $4}' <<<"$all_containers" | grep . |
  while IFS='|' read -r n co; do in_scope "$co" && echo "$n"; done)"
labelled_networks="$(grep . <<<"$all_networks" | while IFS='|' read -r n co; do in_scope "$co" && echo "$n"; done)"

# Images: everything with a Lem tag (by name alone, label or not: Lem's own
# namespace), or, scoped, the checkout's own images.
if [ "$mode" = all ]; then
  tags="$(dl image ls --format '{{.Repository}}:{{.Tag}}')" || exit 1
  tags="$(grep -E "$lem_tag" <<<"$tags" | sort -u)"
  untagged="$(dl image ls --filter "label=$LEM_LABEL" --filter dangling=true --format '{{.ID}}')" || exit 1
  untagged="$(grep . <<<"$untagged" | sort -u)"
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
# builder. Checked before the prompt, and again right before removing. A
# listing that fails ends the script (dl); builds that cannot be listed
# count as live.
live_now() {
  local raw
  raw="$(scan_containers)" || exit 1
  live_containers="$(grep . <<<"$raw" | while IFS='|' read -r n state p co; do
    [ "$state" = running ] || continue
    if [ "$mode" = all ] || grep -qxF -- "$n" <<<"$labelled_containers" || { [ -n "$p" ] && grep -qxF -- "$p" <<<"$projects"; }; then
      case "$co" in
        "$REPO_ROOT") echo "$n (this checkout)" ;;
        -) echo "$n (checkout unknown)" ;;
        *) if [ "$mode" != all ] && in_scope "$co"; then echo "$n (in scope: $co)"; else echo "$n (ANOTHER CHECKOUT: $co)"; fi ;;
      esac
    fi
  done | sort -u)"
  live_builds=""
  if [ -n "$builder" ]; then
    if raw="$(docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null)"; then
      live_builds="$(grep -w Running <<<"$raw" || true)"
    else
      live_builds="(cannot list the builds on $LEM_BUILDER: counted as live)"
    fi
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
    list "stale checkouts" "$scope"
    [ -z "$undetermined" ] || list "kept: cannot tell whether these checkouts exist (parent missing or unreadable)" "$undetermined" ;;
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
  # Scoped (--mine, --stale): another checkout's running container in a
  # chosen project (the older runtime harness's lem-rt was one name for
  # every checkout) refuses even with --force.
  if live_now && [ "$mode" != all ] && grep -q 'ANOTHER CHECKOUT\|checkout unknown' <<<"$live_containers"; then
    echo "e2e-clean: a chosen project has running containers of another checkout; refusing, even with --force." >&2
    printf '%s\n' "$live_containers" | sed 's/^/  /' >&2
    exit 1
  fi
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
# e2e-clean-test.sh only, and only together with E2E_CLEAN_NOOP.
if [ -n "${E2E_CLEAN_AFTER_CONFIRM:-}" ] && [ -n "${E2E_CLEAN_NOOP:-}" ]; then eval "$E2E_CLEAN_AFTER_CONFIRM"; fi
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
