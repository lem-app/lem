#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 8: check-terms.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 8. scripts/check-terms.sh: Lem's vocabulary ---------------------------------------
# DIR mode over a planted tree (git here is the fake). The old word is
# built at run time, so this file never contains it.
T=/tmp/ht/terms
w="ag""ent"
W="Ag""ent"
terms() { mkdir -p "$T/$(dirname "$1")" && printf '%s\n' "$2" >>"$T/$1"; }
rm -rf "$T"
terms internal/cp/store/store.go "	created_$w TEXT NOT NULL"
terms docs/macos.md "the two Launch${W}s in gui/<uid>"
terms web/dashboard/pnpm-lock.yaml "  https-proxy-$w@7.0.6:"
printf 'x\0lem %s run\n' "$w" >"$T/binary.bin"
check "check-terms: the other meanings it allows, and a binary file, pass" bash scripts/check-terms.sh "$T"
terms cmd/lem/run.go "// lem $w run"
out="$(bash scripts/check-terms.sh "$T" 2>&1)"
check "check-terms: the engine's old name fails, naming the file and line" \
  bash -c '[ "$1" != 0 ] && grep -q "^cmd/lem/run.go:1: " <<<"$2"' _ "$?" "$out"
rm -f "$T/cmd/lem/run.go"
terms internal/cp/store/store.go "created_$w of the $w"
check "check-terms: an allowed spelling does not cover another on its line" \
  bash -c '! bash scripts/check-terms.sh "$1" 2>/dev/null' _ "$T"
rm -rf "$T"
terms internal/install/run.go "\"$(tr a-z A-Z <<<"$w")_LOG\""
check "check-terms: any case, inside any word, fails" bash -c '! bash scripts/check-terms.sh "$1" 2>/dev/null' _ "$T"

