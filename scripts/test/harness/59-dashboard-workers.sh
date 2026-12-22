#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The dashboard check on a machine of many cores leaves most of them alone.
DW="$(mktemp -d /tmp/ht-dw.XXXXXX)"
printf '#!/bin/sh\necho "$DW_CORES"\n' >"$DW/nproc"
printf '#!/bin/sh\ncase "$*" in *vitest*) echo "${VITEST_MAX_WORKERS:-its own}" >"$DW/workers" ;; esac\n' >"$DW/pnpm"
printf '#!/bin/sh\n' >"$DW/node"
chmod +x "$DW/nproc" "$DW/pnpm" "$DW/node"
dw_workers() { # SCRIPT CORES WORKERS [ARGS...]: how many vitest is given
  rm -f "$DW/workers"
  DW="$DW" DW_CORES="$2" PATH="$DW:$PATH" sh "$1" "${@:4}" >/dev/null && [ "$(cat "$DW/workers")" = "$3" ]
}
DW_CHECK=web/dashboard/scripts/check.sh
check "dashboard check: 15 workers on 128 cores, the quick check" dw_workers "$DW_CHECK" 128 15 --quick src/a.ts
check "dashboard check: ... and the whole one" dw_workers "$DW_CHECK" 128 15
check "dashboard check: on a runner's 4 cores vitest's own count" dw_workers "$DW_CHECK" 4 "its own"
check "dashboard check: a count asked for is kept" env VITEST_MAX_WORKERS=40 bash -c "$(declare -p DW DW_CHECK; declare -f dw_workers); dw_workers \"\$DW_CHECK\" 128 40"
sed '/VITEST_MAX_WORKERS/d' "$DW_CHECK" >"$DW/check.sh"
check "dashboard check guard: without its limit it takes them all" dw_workers "$DW/check.sh" 128 "its own"
rm -rf "$DW"
