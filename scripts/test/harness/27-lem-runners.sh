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
# ---------------------------------------------------------------------------
# Harness tests, section 27: lem-runners.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 27. lem_runners (lib/build.sh): the local runtime suite's runner count ----
# A fake nproc first on PATH: a quarter of the cores, at least 1, at most 32.
NP=/tmp/ht/nproc
mkdir -p "$NP"
runners_at() {
  printf '#!/bin/sh\necho %s\n' "$1" >"$NP/nproc"
  chmod +x "$NP/nproc"
  PATH="$NP:$PATH" bash -c '. scripts/lib/build.sh; lem_runners'
}
check "lem_runners: 128 cores, 32 runners" test "$(runners_at 128)" = 32
check "lem_runners: 256 cores, capped at 32" test "$(runners_at 256)" = 32
check "lem_runners: 16 cores, 4 runners" test "$(runners_at 16)" = 4
check "lem_runners: 2 cores, still 1 runner" test "$(runners_at 2)" = 1
