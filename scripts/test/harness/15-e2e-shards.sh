#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# deal, deal_check and spec_list, from the script itself.
eval "$(sed -n '/^deal() {/,/^}/p; /^deal_check() {/,/^}/p; /^spec_list() {/,/^}/p; /^spec_args() {/p' scripts/e2e.sh)"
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
  echo '  [chromium] › own-tabs.spec.ts:10:1 › the owner opens a terminal in its own tab'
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

{
  echo 'Listing tests:'
  echo '  [chromium] › admin.spec.ts:140:1 › every admin page loads'
  echo '  [chromium] › own-tabs.spec.ts:10:3 › the owner opens a terminal in its own tab'
  echo '  [chromium] › own-tabs.spec.ts:30:5 › an app the relay reaches (owner)'
  echo '  [chromium] › own-tabs.spec.ts:30:5 › an app the relay reaches (guest)'
  echo '  [chromium] › own-tabs.spec.ts:52:3 › a guest opens it in his own tab'
  echo 'Total: 5 tests in 2 files'
} >"$SL/split"
listed() { [ "$(spec_list "$SL/split" ${2:+"$2"} | tr '\n' ' ')" = "$1" ]; }
check "e2e shards: a split spec listed test by test, the others whole" listed "admin own-tabs:10 own-tabs:30 own-tabs:52 " own-tabs
check "e2e shards: no split named: every spec whole" listed "admin own-tabs "
split_dealt() { local n; for n in 1 2 3 4; do deal_check "$n" "own-tabs=300 admin=100" <<<"$(spec_list "$SL/split" own-tabs)" || return 1; done; }
check "e2e shards: a spec's tests dealt across shards hold each exactly once" split_dealt
split_weight() { [ "$(deal 1 4 "own-tabs=300 admin=100" <<<"$(spec_list "$SL/split" own-tabs)")" = admin ]; }
check "e2e shards: each test of a split spec weighs its spec's seconds over its tests" split_weight
split_own() { [ "$(deal 1 4 "own-tabs=50,20,500 admin=100" <<<"$(spec_list "$SL/split" own-tabs)")" = own-tabs:52 ]; }
check "e2e shards: each test of a split spec with its tests' seconds weighs its own, in the order of the file" split_own
split_stale() { [ "$(deal 1 4 "own-tabs=10,390 admin=130" <<<"$(spec_list "$SL/split" own-tabs)")" = own-tabs:10 ]; }
check "e2e shards: ... and its share of them all where a test came or went" split_stale
beside() { [ "$(for i in 1 2; do deal "$i" 2 "a=90 b=60 c=50" "$1" <<<$'a\nb\nc' | paste -sd,; done | paste -sd' ')" = "$2" ]; }
check "e2e shards: what the last shard has besides counts" eval 'beside 0 "a b,c" && beside 98 "a,b c"'
args_ok() { [ "$(printf 'admin\nown-tabs:30\n' | spec_args | tr '\n' ' ')" = "specs/admin.spec.ts specs/own-tabs.spec.ts:30 " ]; }
check "e2e shards: Playwright's arguments, a file or a file:line" args_ok
sed '/:52:/d' "$SL/split" >"$SL/split-short"
check "e2e shards: a split spec's test not read fails, not dropped" unread "$SL/split-short"
check "e2e shards: the Chromium lane deals own-tabs test by test" grep -qx 'SPEC_SPLIT_chromium="own-tabs"' scripts/e2e.sh

# The lanes a run starts, from the script itself.
eval "$(sed -n '/^lanes_dealt() {/,/^}/p' scripts/e2e.sh)"
lanes_are() { [ "$(lanes_dealt "${@:2}")" = "$1 " ]; }
check "e2e shards: a whole probe lane is two topologies" lanes_are "chromium probe:1/2 probe:2/2 allowance" "chromium probe allowance"
check "e2e shards: ... a part of it, or its chosen tests, one" lanes_are "probe:1/4" "probe:1/4"
check "e2e shards: ... (chosen tests)" lanes_are "probe samesite" "probe samesite" -test.run '^TestApp$'
full_only() { local E2E_FULL_ONLY=1; lanes_are "probe samesite" "probe samesite"; }
check "e2e shards: ... and so are the full-size tests alone" full_only
check "e2e shards: the lanes started are those" grep -qxF '  for tok in $(lanes_dealt "$LANES" "$@"); do' scripts/e2e.sh
