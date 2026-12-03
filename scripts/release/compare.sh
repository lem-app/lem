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
# Sourced by scripts/release-build.sh, scripts/release-publish.sh and the
# release tests: R-08's comparison of two builds, and its record.
#
# release_compare OURS THEIRS: OURS and THEIRS are directories holding a
# build's SHA256SUMS and lem-release.txt (THEIRS: the release-hashes
# artifact of the tag's release-check.yml run). It fails unless every
# asset has the same hash in both and neither lists one the other lacks.
# One exception, stated honestly: the control-plane tarball carries the
# dashboard, whose build is not yet proven reproducible (ADR-0005 §13). Its
# hash, and therefore the manifest's, may differ; the control-plane tarball
# is then only reported, and the manifests are compared without their
# lem-control line, which must be the only difference. Everything an engine
# installs is compared strictly.
#
# release_record OURS THEIRS: release_compare, then the record
# OURS/R-08-COMPARED, naming the SHA-256 of both SHA256SUMS.
# release-publish.sh refuses a directory without a record that matches its
# SHA256SUMS, and uploads only files whose hashes SHA256SUMS lists.
# ---------------------------------------------------------------------------

release_compare() {
  local ours="$1" theirs="$2" bad=0 sum name want n
  for f in "$ours/SHA256SUMS" "$theirs/SHA256SUMS" "$ours/lem-release.txt" "$theirs/lem-release.txt"; do
    [ -s "$f" ] || { echo "release_compare: $f is missing or empty" >&2; return 1; }
  done
  while read -r sum name; do
    want="$(awk -v n="$name" '$2 == n {print $1}' "$theirs/SHA256SUMS")"
    [ "$want" = "$sum" ] && continue
    case "$name" in
      lem-control_*)
        echo "note: $name differs from the other build (informational: the dashboard is not yet proven reproducible, ADR-0005 §13)"
        ;;
      lem-release.txt)
        if [ -n "$want" ] && cmp -s <(grep -v ' lem-control_' "$ours/lem-release.txt") <(grep -v ' lem-control_' "$theirs/lem-release.txt"); then
          echo "note: lem-release.txt differs from the other build only in its lem-control line"
        else
          echo "MISMATCH: lem-release.txt differs from the other build beyond the lem-control line" >&2
          bad=1
        fi
        ;;
      *)
        echo "MISMATCH: $name is $sum here and ${want:-absent} in the other build" >&2
        bad=1
        ;;
    esac
  done <"$ours/SHA256SUMS"
  while read -r _ n; do
    if ! awk -v n="$n" '$2 == n {f = 1} END {exit !f}' "$ours/SHA256SUMS"; then
      echo "MISMATCH: the other build has $n, this one does not" >&2
      bad=1
    fi
  done <"$theirs/SHA256SUMS"
  return "$bad"
}

release_record() {
  local ours="$1" theirs="$2"
  release_compare "$ours" "$theirs" || return 1
  {
    echo "R-08: compared with another build of the same commit; every engine asset matched"
    echo "ours $(sha256sum <"$ours/SHA256SUMS" | cut -c1-64)"
    echo "theirs $(sha256sum <"$theirs/SHA256SUMS" | cut -c1-64)"
  } >"$ours/R-08-COMPARED"
}

# release_recorded DIR succeeds if DIR/R-08-COMPARED exists and names
# DIR/SHA256SUMS as it is now.
release_recorded() {
  local dir="$1"
  [ -f "$dir/R-08-COMPARED" ] && [ -f "$dir/SHA256SUMS" ] &&
    grep -qx "ours $(sha256sum <"$dir/SHA256SUMS" | cut -c1-64)" "$dir/R-08-COMPARED"
}
