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
# Harness tests, section 11: patch-ledger.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 11. the patch-ledger check --------------------------------------------------------
# A scratch repository with real git (the fake one is first on PATH).
L=/tmp/ht/ledger
rm -rf "$L"
mkdir -p "$L/scripts" "$L/third_party/bitbang" "$L/docs/fork"
cp scripts/check-patch-ledger.sh "$L/scripts/"
lgit() { (cd "$L" && PATH=/usr/bin:/bin git -c user.name=t -c user.email=t@example.invalid "$@") >/dev/null 2>&1; }
ledger() { (cd "$L" && PATH=/usr/bin:/bin bash scripts/check-patch-ledger.sh "$@") 2>&1; }
export L
export -f ledger
printf '%s\n' imported.go gone.go >"$L/third_party/bitbang/imported-paths.txt"
echo a >"$L/imported.go"
echo a >"$L/gone.go"
echo a >"$L/lem.go"
echo ledger >"$L/docs/fork/UPSTREAM.md"
lgit init -q -b main && lgit add -A && lgit commit -q -m base && lgit tag base
echo b >"$L/lem.go"
check "patch ledger: a Lem file changed, no entry needed" ledger base
echo b >"$L/imported.go"
out="$(ledger base)"
check "patch ledger: an imported file changed (uncommitted) without the ledger fails, naming it" \
  bash -c '[ "$1" != 0 ] && grep -q "^  imported.go$" <<<"$2"' _ "$?" "$out"
lgit commit -q -am change
check "patch ledger: committed, still fails" bash -c '! ledger base >/dev/null'
echo entry >>"$L/docs/fork/UPSTREAM.md"
lgit commit -q -am entry
check "patch ledger: with the ledger changed in the range, passes" ledger base
lgit checkout -q -b drop base
rm "$L/gone.go"
echo imported.go >"$L/third_party/bitbang/imported-paths.txt"
lgit commit -q -am drop
out="$(ledger base)"
check "patch ledger: an import removed (and unlisted) without the ledger fails" \
  bash -c '[ "$1" != 0 ] && grep -q "^  gone.go$" <<<"$2"' _ "$?" "$out"
check "patch ledger: no base fails, never passes by default" bash -c '! ledger nosuchrev >/dev/null'
check "patch ledger: no origin/main to merge with fails" bash -c '! ledger >/dev/null'

