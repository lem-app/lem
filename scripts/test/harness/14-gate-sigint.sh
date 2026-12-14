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
# Harness tests, section 14: gate-sigint.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 14. scripts/gate.sh: Ctrl-C stops every check and its teardown runs
# A fake check (gate.sh's test seam): it starts a "harness" child that
# ignores TERM, as compose would outlive a signal to its parent alone, and
# on TERM tears it down (KILL) and records it.
GT=/tmp/gt
mkdir -p "$GT"
cat >"$GT/check" <<'EOF'
#!/usr/bin/env bash
bash -c 'trap "" TERM; exec sleep 300' &
child=$!
echo "$child" >"/tmp/gt/child-$1"
trap 'kill -KILL "$child"; echo torn-down >"/tmp/gt/cleaned-$1"; exit 143' TERM
echo started >"/tmp/gt/started-$1"
wait
EOF
chmod +x "$GT/check"
set -m # so the backgrounded gate.sh takes SIGINT, as one in a terminal does
GATE_TEST_CHECK="$GT/check" GATE_LOGS="$GT/logs" bash scripts/gate.sh --all >"$GT/gate.log" 2>&1 &
gp=$!
set +m
n=0
until [ "$(ls "$GT"/started-* 2>/dev/null | wc -l)" -ge 6 ] || [ "$n" -ge 100 ]; do sleep 0.1; n=$((n + 1)); done
check "gate: six checks started (dashboard go harness runtime e2e e2e_cp)" test "$(ls "$GT"/started-* 2>/dev/null | wc -l)" = 6
kill -INT "$gp"
n=0
while kill -0 "$gp" 2>/dev/null && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done
check "gate: Ctrl-C ends it" bash -c '! kill -0 "$1" 2>/dev/null' _ "$gp"
check "gate: every check got the stop and ran its teardown before gate.sh exited" test "$(ls "$GT"/cleaned-* 2>/dev/null | wc -l)" = 6
alive=0
for f in "$GT"/child-*; do kill -0 "$(cat "$f")" 2>/dev/null && alive=$((alive + 1)); done
check "gate: nothing a check started is left running" test "$alive" = 0
check "gate: it says it stopped" grep -q 'gate: stopped' "$GT/gate.log"

