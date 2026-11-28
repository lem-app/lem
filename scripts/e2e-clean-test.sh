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
# The guards of scripts/e2e-clean.sh, each with E2E_CLEAN_NOOP=1 so that even
# a broken guard removes nothing:
#   1. a running container of a lem-e2e-* project (as another checkout's
#      live topology would be): refused, even with --yes;
#   2. a build running on the lem builder: refused, even with --yes;
#   3. nothing live but no --yes and no terminal: refused;
#   4. a container of a project that is not Lem's is never listed.
# It needs an image to run (any Lem harness image, e.g. after a run) and
# Lem's builder; it removes what it starts.
# ---------------------------------------------------------------------------

set -uo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

image="$(docker image ls --filter "label=$LEM_LABEL" --format '{{.Repository}}:{{.Tag}}' | grep -v '<none>' | head -1)"
if [ -z "$image" ]; then
  echo "clean-test: no Lem harness image to run; run a harness first" >&2
  exit 2
fi
suffix="$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
# The alpine the harness Dockerfiles pin: in Lem's builder cache after a run.
base='alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc'
buildkit='moby/buildkit:buildx-stable-1'
fake="lem-e2e-cleantest$suffix"
other="notlem-cleantest$suffix"
rc=0
pass() { echo "clean-test: $1: ok"; }
fail() { echo "clean-test: $1: FAILED" >&2; rc=1; }
clean() { E2E_CLEAN_NOOP=1 scripts/e2e-clean.sh "$@" </dev/null 2>&1; }

cleanup() {
  docker rm -f "$fake-c" "$other-c" >/dev/null 2>&1
  [ -n "${build:-}" ] && kill "$build" 2>/dev/null
}
trap cleanup EXIT

# 1. Another checkout's live topology.
docker run -d --name "$fake-c" --label "com.docker.compose.project=$fake" --entrypoint sleep "$image" 300 >/dev/null
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q "$fake-c" <<<"$out"; then pass "live harness container refused"; else fail "live harness container refused"; fi
docker rm -f "$fake-c" >/dev/null 2>&1

# 4. A project that is not Lem's is never listed: a container of an image
# that is not Lem's (BuildKit's own, there since the builder runs).
if docker image inspect "$buildkit" >/dev/null 2>&1; then
  docker run -d --name "$other-c" --label "com.docker.compose.project=$other" --entrypoint sleep "$buildkit" 300 >/dev/null
  out="$(clean --dry-run)"
  if grep -q "$other" <<<"$out"; then fail "a non-Lem project is left alone"; else pass "a non-Lem project is left alone"; fi
  docker rm -f "$other-c" >/dev/null 2>&1
else
  echo "clean-test: a non-Lem project: skipped, no $buildkit image"
fi

# 2. A build running on Lem's builder.
lem_builder
printf 'FROM %s\nRUN sleep 60\n' "$base" |
  docker buildx build --builder "$LEM_BUILDER" --no-cache --progress=quiet -t "lem-cleantest$suffix" - >/dev/null 2>&1 &
build=$!
for _ in $(seq 1 60); do
  docker buildx history ls --builder "$LEM_BUILDER" 2>/dev/null | grep -qw Running && break
  sleep 1
done
out="$(clean --yes)"
code=$?
if [ "$code" -ne 0 ] && grep -q refusing <<<"$out" && grep -q Running <<<"$out"; then pass "running build refused"; else fail "running build refused"; fi
kill "$build" 2>/dev/null
wait "$build" 2>/dev/null
build=

# 3. No --yes, no terminal (only when nothing else is live here).
out="$(clean)"
code=$?
if grep -q refusing <<<"$out"; then
  echo "clean-test: no --yes: skipped, something else is live on this machine"
elif [ "$code" -ne 0 ] && grep -q 'pass --yes' <<<"$out"; then
  pass "no --yes, no terminal: refused"
else
  fail "no --yes, no terminal: refused"
fi
exit "$rc"
