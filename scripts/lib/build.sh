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
# Sourced by the harness scripts (e2e.sh, runtime-e2e.sh, go-test.sh,
# e2e-clean.sh). How Lem's images are built without filling the disk:
#
# - one BuildKit builder of Lem's own, LEM_BUILDER (default "lem", the
#   docker-container driver), so its cache is Lem's alone: BuildKit's
#   garbage collection keeps it under LEM_BUILD_CACHE_MAX (default 12 GiB),
#   and after every build the scripts prune it to that bound, on that
#   builder only. Nothing here prunes the default builder, other builders,
#   or anything not Lem's (no `docker builder prune`, no `system prune`);
# - stable image tags (lem-e2e/*:dev, lem-rt-*:local, lem-go-test:local),
#   shared by every lane and run, each labelled org.lem.harness=<suite>; a
#   rebuild leaves the previous image dangling, and the scripts remove the
#   dangling images carrying that label, and only those.
# ---------------------------------------------------------------------------

LEM_BUILDER="${LEM_BUILDER:-lem}"
LEM_BUILD_CACHE_MAX="${LEM_BUILD_CACHE_MAX:-12884901888}" # 12 GiB
LEM_LABEL=org.lem.harness

# lem_builder creates Lem's builder if it does not exist yet.
# The mark a builder created here carries (an environment variable of its
# BuildKit container): LEM_BUILDER comes from the environment, so nothing
# prunes or removes a builder without it.
LEM_BUILDER_MARK=LEM_HARNESS_BUILDER=1

# lem_builder_is_ours succeeds if $1 (default LEM_BUILDER) is a
# docker-container builder these scripts created.
lem_builder_is_ours() {
  local name="${1:-$LEM_BUILDER}"
  [ "$(docker buildx inspect "$name" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker-container ] || return 1
  docker inspect "buildx_buildkit_${name}0" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null |
    grep -qx "$LEM_BUILDER_MARK"
}

# lem_builder creates Lem's builder if it does not exist yet, and refuses a
# builder of that name that is not Lem's.
lem_builder() {
  if docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
    lem_builder_is_ours && return 0
    echo "lem: builder $LEM_BUILDER exists and is not one these scripts created; set LEM_BUILDER to another name" >&2
    return 1
  fi
  local conf
  conf="$(mktemp)"
  cat >"$conf" <<EOF
[worker.oci]
  gc = true
  [[worker.oci.gcpolicy]]
    all = true
    keepBytes = $LEM_BUILD_CACHE_MAX
EOF
  docker buildx create --name "$LEM_BUILDER" --driver docker-container \
    --driver-opt "env.$LEM_BUILDER_MARK" --buildkitd-config "$conf" --bootstrap >/dev/null
  local rc=$?
  rm -f "$conf"
  return "$rc"
}

# lem_after_build removes the dangling images a rebuild left (Lem's label
# only) and prunes Lem's builder to its bound.
lem_after_build() {
  docker image prune --force --filter "label=$LEM_LABEL" >/dev/null 2>&1 || true
  lem_builder_is_ours || return 0
  docker buildx prune --builder "$LEM_BUILDER" --force --max-used-space "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 ||
    docker buildx prune --builder "$LEM_BUILDER" --force --keep-storage "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 || true
}

# lem_footprint prints the disk Lem's images and its builder's cache take.
lem_footprint() {
  local images cache
  images="$(docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u |
    xargs -r docker image inspect --format '{{.Size}}' | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  cache="$(docker buildx du --builder "$LEM_BUILDER" 2>/dev/null | awk '/^Total:/ {print $2}')"
  echo "lem images: ${images:-0} GB (sum of image sizes, shared base layers counted in each); builder $LEM_BUILDER cache: ${cache:-0}"
}

# lem_teardown_project removes everything Docker holds for compose project
# $1, by its label, so it works whatever state the run (or the compose
# file's interpolation) is in: compose's own down by project name, then
# whatever still carries the label. Fails if anything is left.
lem_teardown_project() {
  local p="$1" label="label=com.docker.compose.project=$1" left
  docker compose --project-name "$p" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  docker ps -aq --filter "$label" | xargs -r docker rm -f >/dev/null 2>&1
  docker volume ls -q --filter "$label" | xargs -r docker volume rm -f >/dev/null 2>&1
  docker network ls -q --filter "$label" | xargs -r docker network rm >/dev/null 2>&1
  left="$({ docker ps -aq --filter "$label"; docker volume ls -q --filter "$label"; docker network ls -q --filter "$label"; } | wc -l)"
  if [ "$left" != 0 ]; then
    echo "lem: $left containers, volumes or networks of $p are left" >&2
    return 1
  fi
}
