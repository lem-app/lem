#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Runs a script of checks, and once more if checks of it failed. A pass on the
# second run is a record in LEM_RETRIED_OUT where LEM_RETRIED_PASS is report,
# and fails anywhere else.
#
#   scripts/once-more.sh NAME SCRIPT
#
# Only a run that ended with status 1 and named what failed, on lines of FAIL,
# is tried again, whole: some of these stop at a failure, and the rest has to
# have run too.

set -euo pipefail

[ $# = 2 ] && [[ "$2" =~ ^\./scripts/[a-z-]+-test\.sh$ ]] || { echo "usage: scripts/once-more.sh NAME ./scripts/<checks>-test.sh" >&2; exit 2; }
name="$1" script="$2"
cd "$(git rev-parse --show-toplevel)"
# shellcheck source=lib/retried.sh
. scripts/lib/retried.sh
lem_retried_ready || exit

LOG="$(mktemp)"
trap 'rm -f -- "$LOG"' EXIT
rc=0
"$script" 2>&1 | tee "$LOG" || rc=$?
[ "$rc" != 0 ] || exit 0
# "[alma9] FAIL x" and "    FAIL: x". A number measured in the check's name
# would make each failure of it another test.
failed="$(sed -nE 's/^ *(\[[a-z0-9]+\] )?FAIL:? (.*[^ ]) *$/\2/p' "$LOG" | awk '
  !seen[$0]++ { line = $0; gsub(/(^|[^A-Za-z0-9.])[0-9]+(\.[0-9]+)?/, "&\001"); gsub(/[0-9]+(\.[0-9]+)?\001/, "N"); print $0 "\t" line }')"
if [ "$rc" != 1 ] || [ -z "$failed" ]; then
  echo "once-more: $name ended with status $rc and $([ -n "$failed" ] && echo "not by its checks" || echo "names no check that failed"): not tried again" >&2
  exit "$rc"
fi
echo "==> once more: $name, for $(grep -c . <<<"$failed") failed check(s)"
"$script"
sed "s/^/${name//\//\\/} › /" <<<"$failed" | lem_retried "script checks" "$LOG"
