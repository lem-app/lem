#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 2: stale-evidence.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 2. --stale's evidence --------------------------------------------------
G=/tmp/gone
mkdir -p "$G/parent" "$G/nogit" "$G/withgit/.git" "$G/locked/wt" "$G/pathlocked"
chmod 000 "$G/locked" "$G/pathlocked"
gone() { lem_checkout_gone "$1"; echo $?; }
check "gone: parent searchable, path absent" test "$(gone "$G/parent/wt")" = 0
check "gone: exists without .git" test "$(gone "$G/nogit")" = 0
check "gone: exists with .git: not gone" test "$(gone "$G/withgit")" = 1
check "gone: parent unsearchable: cannot tell" test "$(gone "$G/locked/wt")" = 2
check "gone: path unsearchable: cannot tell" test "$(gone "$G/pathlocked")" = 2
check "gone: parent missing: cannot tell" test "$(gone "$G/no-such-parent/wt")" = 2
check "gone: relative: cannot tell" test "$(gone "relative/wt")" = 2
check "gone: empty: cannot tell" test "$(gone "")" = 2

