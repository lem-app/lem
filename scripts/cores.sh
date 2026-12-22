#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Who has this machine's cores, and who waits for them (scripts/lib/cores.sh).
#
#   scripts/cores.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
# shellcheck source=lib/cores.sh
. "$REPO_ROOT/scripts/lib/cores.sh"

rc=0
lem_cores_on || rc=$?
case "$rc" in
  1) echo "cores: nothing is counted here"; exit 0 ;;
  2) exit 1 ;;
esac
d="$(lem_machine_dir)"
{ cat "$d"/part.* 2>/dev/null || true; } | sort -t'|' -k1,1 -k2,2n | awk -F'|' -v now="${EPOCHREALTIME//[!0-9]/}" -v all="$LEM_CORES_ALL" -v have="$LEM_CORES" '
  {
    k = $1 "|" $6 "|" $7 "|" $5
    if (!(k in n)) {o[++c] = k; since[k] = $2}
    n[k]++; cores[k] += $3; t[$1] += $3; p[$1]++
  }
  END {
    printf "%d of %d cores are taken (the machine has %d); %d parts wait\n", t["held"], all, have, p["waiting"]
    for (i = 1; i <= c; i++) {
      split(o[i], f, "|"); split(f[4], r, "/")
      printf "  %-8s %4d cores  %-14s x%-3d %5d s  %s (process %s)\n", f[1], cores[o[i]], f[2], n[o[i]], (now - since[o[i]]) / 1000000, f[3], r[3]
    }
  }'
