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
# The dashboard's inner loop: the dashboard check image (the dashboard
# check's own, web/dashboard/Dockerfile), run with no network on the
# dashboard files this checkout changes, in seconds: tsc -b over the whole
# dashboard, eslint and prettier on those files, and the vitest files that
# import them (vitest related), at once (web/dashboard/scripts/check.sh
# --quick). Not the dashboard check: scripts/gate.sh runs that before a PR.
#
#   scripts/dev.sh                                  # what this checkout changes against origin/main
#   scripts/dev.sh web/dashboard/src/tab/TabApp.tsx # these files
#
# Changed: committed since the merge base with origin/main, staged,
# unstaged and untracked, under web/dashboard/, deleted files left out.
# Pictures of UI states: scripts/preview.sh.
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [ "$#" -gt 0 ]; then
  files=("$@")
else
  base="$(git merge-base HEAD origin/main)"
  mapfile -t files < <({
    git diff --name-only --diff-filter=d "$base" -- web/dashboard
    git ls-files --others --exclude-standard -- web/dashboard
  } | sort -u)
fi

rel=()
for f in "${files[@]}"; do
  case "$f" in
    web/dashboard/*) [ -e "$f" ] && rel+=("${f#web/dashboard/}") ;;
    *) echo "dev: $f is not under web/dashboard/; skipped" >&2 ;;
  esac
done
if [ "${#rel[@]}" -eq 0 ]; then
  echo "dev: no dashboard files changed; nothing to check"
  exit 0
fi
echo "==> ${#rel[@]} file(s): ${rel[*]}"

# This checkout's tag and label (lib/build.sh): e2e-clean.sh --mine and
# --stale find it, and no other checkout's build moves it.
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
id="$(docker build -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)"
exec docker run --rm --network none "$id" sh scripts/check.sh --quick "${rel[@]}"
