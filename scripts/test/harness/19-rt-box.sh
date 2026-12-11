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
# Harness tests, section 19: rt-box.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 19. scripts/rt-box.sh: which spec files a filter names, and refusals ------
# spec_files and refused_why, from the script itself, over a planted tree.
eval "$(sed -n '/^spec_files() {/,/^}/p; /^refused_why() {/,/^}/p' scripts/rt-box.sh)"
SPEC_DIR=/tmp/rb/specs
mkdir -p "$SPEC_DIR"
for s in own-tab own-tab-shell-bar own-tab-shell-copy baseline; do touch "$SPEC_DIR/$s.spec.ts"; done
files_of() { spec_files "$1" | paste -sd' '; }
check "rt-box: own-tab-shell names its split files" test "$(files_of own-tab-shell)" = "own-tab-shell-bar.spec.ts own-tab-shell-copy.spec.ts"
check "rt-box: a file:line names that file" test "$(files_of own-tab-shell-bar.spec.ts:40)" = own-tab-shell-bar.spec.ts
check "rt-box: specs/own-tab.spec.ts names that file alone" test "$(files_of specs/own-tab.spec.ts)" = own-tab.spec.ts
check "rt-box: a filter matching nothing names nothing" test -z "$(files_of nosuch)"
BOX_REFUSED=("baseline.spec.ts=planted")
check "rt-box: a refused spec is refused, with why" test "$(refused_why baseline.spec.ts)" = planted
check "rt-box: another spec is not" not refused_why own-tab.spec.ts
# Firefox (no WebRTC connection in a box) is refused before anything is built.
out="$(bash scripts/rt-box.sh --project firefox own-tab 2>&1)"
check "rt-box: Firefox is refused, pointing at runtime-e2e.sh" \
  test "$?" = 2 -a -n "$(grep -F 'scripts/runtime-e2e.sh --project=firefox' <<<"$out")"
check "rt-box: --shards 0 is refused" not bash scripts/rt-box.sh --shards 0 own-tab 2>/dev/null

