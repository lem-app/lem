#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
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

