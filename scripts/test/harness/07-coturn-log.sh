#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 7: coturn-log.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- the relay meter's coturn log: bounded by size ----
# lem_rotate_coturn_log, as lem-selfcheck runs it every 5 minutes: over the
# bound, turn.log becomes turn.log.1 (the previous one goes) and coturn is
# told to reopen; under it, nothing moves. coturn is not running here.
R=/tmp/ht/coturn-log
mkdir -p "$R"
rot() { (LEM_COTURN_LOG_DIR="$R" && . deploy/bin/lem-common.sh && lem_running() { return 1; } && lem_rotate_coturn_log "$@"); }
head -c 3000000 /dev/zero >"$R/turn.log"
echo old >"$R/turn.log.1"
rot 5 >/dev/null
check "coturn log: under the size bound, left alone" test -s "$R/turn.log" -a "$(cat "$R/turn.log.1")" = old
rot 2 >/dev/null
check "coturn log: over the size bound, rotated (the previous turn.log.1 gone)" \
  test ! -e "$R/turn.log" -a "$(stat -c %s "$R/turn.log.1")" = 3000000

