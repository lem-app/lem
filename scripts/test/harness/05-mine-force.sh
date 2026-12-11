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
# Harness tests, section 5: mine-force.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 5. --mine --force and another checkout's container in lem-rt ----------
fake_reset
cat >"$FAKE/ps" <<'EOF'
lem-rt-fakecp-1|exited|lem-rt|/work/repo/web/tests-runtime||runtime
lem-rt-dns-1|running|lem-rt|/other/checkout/web/tests-runtime||runtime
EOF
out="$(clean --mine --force --yes)"
code=$?
check "mine: another checkout running in a chosen project refuses, even with --force" \
  test "$code" -ne 0 -a "$(removals)" = 0

