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
# Harness tests, section 25: migration-pins.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 25. the migration-pins check ----------------------------------------------------
# A scratch repository with real git (the fake one is first on PATH).
P=/tmp/ht/pins
rm -rf "$P"
mkdir -p "$P/scripts" "$P/internal/cp/store"
cp scripts/check-migration-pins.sh "$P/scripts/"
pgit() { (cd "$P" && PATH=/usr/bin:/bin git -c user.name=t -c user.email=t@example.invalid "$@") >/dev/null 2>&1; }
pins() { (cd "$P" && PATH=/usr/bin:/bin bash scripts/check-migration-pins.sh "$@") 2>&1; }
export P
export -f pins
a1=1111111111111111111111111111111111111111111111111111111111111111
a2=2222222222222222222222222222222222222222222222222222222222222222
b1=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
b2=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
migrations() { # the shipped values of steps 1 and 2
  printf 'var migrations = []migration{\n\t{1, "one", `\nCREATE TABLE a (x INTEGER);\n`, "%s"},\n' "$1"
  printf '\t{2, "two", `\nCREATE TABLE b (x INTEGER);\n`, "%s"},\n}\n' "$2"
}
pinfile() { # shippedChecksums 1 and 2, statementPins 1 and 2, then any extra line
  printf 'var shippedChecksums = map[int]string{\n\t1: "%s",\n\t2: "%s",\n}\n\n' "$a1" "$a2"
  printf 'var statementPins = map[int]string{\n\t1: "%s",\n\t2: "%s",\n%s}\n' "$1" "$b2" "${2:-}"
}
migrations "$a1" "$a2" >"$P/internal/cp/store/migrations.go"
pinfile "$b1" >"$P/internal/cp/store/migrations_checksum_test.go"
pgit init -q -b main && pgit add -A && pgit commit -q -m base && pgit tag base
out="$(pins base)"
check "migration pins: unchanged, passes, all six pins read" \
  bash -c '[ "$1" = 0 ] && grep -q "(6 checked)" <<<"$2"' _ "$?" "$out"
pinfile "$b1" "$(printf '\t3: "%s",' "$a1")" >"$P/internal/cp/store/migrations_checksum_test.go"
check "migration pins: a new pin added passes" bash -c 'pins base >/dev/null'
pinfile "$a1" >"$P/internal/cp/store/migrations_checksum_test.go"
out="$(pins base)"
check "migration pins: a statement pin modified (uncommitted) fails, naming it, saying what to do" \
  bash -c '[ "$1" != 0 ] && grep -q "^  statementPins 1 $3$" <<<"$2" && grep -q "is a new migration" <<<"$2"' _ "$?" "$out" "$b1"
pgit commit -q -am pin
check "migration pins: committed, still fails" bash -c '! pins base >/dev/null'
pgit checkout -q -f -b drop base
migrations "$a1" "" >"$P/internal/cp/store/migrations.go"
pgit commit -q -am drop
out="$(pins base)"
check "migration pins: a shipped value removed fails, naming it" \
  bash -c '[ "$1" != 0 ] && grep -q "^  shipped 2 $3$" <<<"$2"' _ "$?" "$out" "$a2"
pgit checkout -q -f base
rm "$P/internal/cp/store/migrations_checksum_test.go"
check "migration pins: the pin file removed fails" bash -c '! pins base >/dev/null'
check "migration pins: no base fails, never passes by default" bash -c '! pins nosuchrev >/dev/null'
check "migration pins: no origin/main to merge with fails" bash -c '! pins >/dev/null'
