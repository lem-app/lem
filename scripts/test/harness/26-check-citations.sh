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
# Harness tests, section 26: check-citations.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 26. scripts/check-citations.sh: no pointers into a decision log -------------------
# DIR mode over a planted tree. Each refused form is built at run time, so
# this file never contains it.
T=/tmp/ht/citations
s='§'
cites() { rm -rf "$T" && mkdir -p "$T/$(dirname "$1")" && printf '%s\n' "$2" >"$T/$1"; }
refused() { # name, path, line
  cites "$2" "$3"
  local out rc=0
  out="$(bash scripts/check-citations.sh "$T" 2>&1)" || rc=$?
  check "check-citations: $1 fails, naming the file and line" \
    bash -c '[ "$1" = 1 ] && grep -q "^$2:1: " <<<"$3"' _ "$rc" "$2" "$out"
}
refused "a decision-record id" internal/cp/auth/auth.go "// see A""DR-0007 for why"
refused "a path into the decision records" README.md "[why](docs/a""dr/0001-x.md)"
refused "a path into the design notes" docs/x.md "as docs/des""ign/notes.md says"
refused "a path into the plan" scripts/x.sh "# docs/reorien""tation/PLAN.md"
refused "the Go probe's old assertion tag" e2e/probe/main.go "	t.Fatal(\"SEC""URE: a stranger reads it\")"
refused "the tests' old assertion tag" web/x.test.ts "test('[sec""ure] no reach', () => {});"
refused "a section sign into a project document" docs/y.md "as ${s}4 below says"
refused "a section sign with a space" docs/y.md "see ${s} 2.1"
cites internal/cp/enroll/enroll.go "	// RFC 8628 ${s}3.5: polling faster than the interval adds 5 s."
printf '%s\n' "// OIDC Discovery ${s}3 compares the issuer exactly." "docs/designer.md and docs/adr-free.md are other names" \
  "the P-256 curve, tmux's M-1 and a lone ${s} sign" >>"$T/internal/cp/enroll/enroll.go"
printf 'x\0A''DR-0001\n' >"$T/binary.bin"
check "check-citations: a named standard's section, look-alike names and a binary file pass" \
  bash scripts/check-citations.sh "$T"
rm -rf "$T"
