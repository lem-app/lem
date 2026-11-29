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
#
# ---------------------------------------------------------------------------
# Sourced by scripts/release-build.sh and the release tests: R-08's
# comparison of two builds' SHA256SUMS.
#
# release_compare OURS THEIRS fails unless every asset in OURS has the same
# hash in THEIRS and THEIRS lists no asset OURS lacks. The control-plane
# tarball (it carries the dashboard, whose reproducibility is informational
# until proven, ADR-0005 §13) is only reported.
# ---------------------------------------------------------------------------

release_compare() {
  local ours="$1" theirs="$2" bad=0 sum name want n
  [ -s "$ours" ] && [ -s "$theirs" ] || { echo "release_compare: an empty or missing SHA256SUMS" >&2; return 1; }
  while read -r sum name; do
    want="$(awk -v n="$name" '$2 == n {print $1}' "$theirs")"
    case "$name" in
      lem-control_*)
        [ "$want" = "$sum" ] || echo "note: $name differs from the other build (informational: the dashboard is not yet proven reproducible, ADR-0005 §13)"
        ;;
      *)
        if [ "$want" != "$sum" ]; then
          echo "MISMATCH: $name is $sum here and ${want:-absent} in the other build" >&2
          bad=1
        fi
        ;;
    esac
  done <"$ours"
  while read -r _ n; do
    if ! awk -v n="$n" '$2 == n {f = 1} END {exit !f}' "$ours"; then
      echo "MISMATCH: the other build has $n, this one does not" >&2
      bad=1
    fi
  done <"$theirs"
  return "$bad"
}
