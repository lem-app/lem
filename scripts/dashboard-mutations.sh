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
# Removes each control in web/dashboard/mutations.json in turn and runs the
# vitest files that guard it: every run must FAIL, on a [secure] test
# (web/dashboard/scripts/mutations.mjs). Builds the dashboard check image
# (the same one as the dashboard check) and runs in it with no network.
#
#   scripts/dashboard-mutations.sh [name ...]
# ---------------------------------------------------------------------------

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# This checkout's tag and label (lib/build.sh): e2e-clean.sh --mine and
# --stale find it, and no other checkout's build moves it.
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
id="$(docker build -q --label org.lem.harness=dashboard --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  -f web/dashboard/Dockerfile -t "lem-dashboard:local-$LEM_CHECKOUT_ID" .)"
exec docker run --rm --network none "$id" node scripts/mutations.mjs "$@"
