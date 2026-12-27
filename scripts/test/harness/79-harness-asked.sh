#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# needs: 13-
# needs: 40-
# Sourced by scripts/test/harness-test.sh; not run alone.

# What these tests read, they read before the merge: every file that
# docker/harness-test.Dockerfile copies is of a class that asks for them.
ha_ok() ( # the table, the files as they are in the image
  local f i n=0 rc=0 kinds=() names=() asks=() res=()
  sf_table "$1"
  while read -r f; do
    n=$((n + 1))
    sf_row "$f" && [[ "${asks[i]}" =~ ,(harness|every), ]] ||
      { echo "the harness tests read $f, and its class in scripts/ci-table.txt does not ask for them: add harness to its suites" >&2; rc=1; }
  done < <(sed -E 's#^/work/e2e-src/#e2e/#; s#^/work/[^/]+/##' "$2")
  [ "$n" -gt 0 ] && return "$rc"
)
check "harness asked: a change to a lock spec alone asks for the harness tests" has harness e2e/tests/specs/lock-journeys.spec.ts
check "harness asked: ... and so does one to any file they read" ha_ok scripts/ci-table.txt /copied
ha_caught() { # sed script on the table, a file it is caught for
  sed -E "$1" scripts/ci-table.txt >"$CP/ha-table"
  ! cmp -s scripts/ci-table.txt "$CP/ha-table" && ! ha_ok "$CP/ha-table" /copied 2>"$CP/ha-why" && grep -qF "read $2," "$CP/ha-why"
}
check "harness asked guard: the lock specs' class without them is caught" ha_caught '/specs\/lock-/s/,harness//' e2e/tests/specs/lock-journeys.spec.ts
check "harness asked guard: ... and go.mod's" ha_caught '/^class deps /s/,harness//' go.mod
echo /work/new-src/x.sh >"$CP/ha-new"
check "harness asked guard: a copied file of no class is caught" not ha_ok scripts/ci-table.txt "$CP/ha-new"
