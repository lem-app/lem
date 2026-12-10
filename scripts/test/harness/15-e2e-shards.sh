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
# Harness tests, section 15: e2e-shards.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 15. scripts/e2e.sh's shards drop nothing (review pr-280 verification) -----
# deal, deal_check and spec_list, from the script itself.
eval "$(sed -n '/^deal() {/,/^}/p; /^deal_check() {/,/^}/p; /^spec_list() {/,/^}/p' scripts/e2e.sh)"
ITEMS="$(printf 'T%02d\n' $(seq 1 41))"
W="T01=332 T02=316 T03=180 T04=77"
dealt() { deal_check "$1" "$W" <<<"$ITEMS"; }
not_dealt() { ! dealt "$@" 2>/dev/null; }
for n in 1 2 3 4 7 41; do
  check "e2e shards: $n shards of 41 items hold each exactly once" dealt "$n"
done
check "e2e shards: more shards than items fails" not_dealt 42
# Planted: a deal that loses an item, then one that repeats one.
eval "real_$(declare -f deal)"
deal() { real_deal "$@" | grep -vx T41; }
check "e2e shards: a deal that drops an item fails the check" not_dealt 3
deal() { real_deal "$@"; [ "$1" != 2 ] || echo T01; }
check "e2e shards: a deal that repeats an item fails the check" not_dealt 3
eval "$(declare -f real_deal | sed '1s/^real_//')"
SL=/tmp/sl
mkdir -p "$SL"
{
  echo 'Listing tests:'
  echo '  [chromium] › admin.spec.ts:140:1 › every admin page loads'
  echo '  [chromium] › admin.spec.ts:260:1 › the public listener serves no admin path'
  echo '  [chromium] › own-tabs.spec.ts:10:1 › OT-E01 a terminal in its own tab'
  echo 'Total: 3 tests in 2 files'
} >"$SL/good"
check "e2e shards: Playwright's list read whole" bash -c '[ "$1" = "admin own-tabs " ]' _ "$(spec_list "$SL/good" | tr '\n' ' ')"
unread() { ! spec_list "$1" >/dev/null 2>&1; }
sed 's#own-tabs.spec.ts#tabs/own.spec.ts#' "$SL/good" >"$SL/subdir"
check "e2e shards: a listed file the script cannot read fails, not dropped" unread "$SL/subdir"
sed '/:260:/d' "$SL/good" >"$SL/short"
check "e2e shards: fewer tests read than Playwright's Total fails" unread "$SL/short"
grep -v '^Total' "$SL/good" >"$SL/nototal"
check "e2e shards: a list with no Total line fails" unread "$SL/nototal"

