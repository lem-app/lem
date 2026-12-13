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
#
# ---------------------------------------------------------------------------
# An applied migration's pins never change. This fails when a pin that was
# there at BASE is modified or removed in the working tree (committed,
# staged or unstaged): an entry of shippedChecksums or statementPins in
# internal/cp/store/migrations_checksum_test.go, or a migration's shipped
# value in internal/cp/store/migrations.go. New pins may be added. Without
# this, a statement edit to a shipped migration passes its test once its pin
# is edited with it, and existing databases silently keep the old schema.
#
#   scripts/check-migration-pins.sh        BASE: the merge base with
#                                          origin/$GITHUB_BASE_REF on a pull
#                                          request, else with origin/main
#   scripts/check-migration-pins.sh REV    BASE: REV
#
# Needs the history back to BASE (in CI: actions/checkout fetch-depth: 0).
# No base found fails; it never passes by default.
# ---------------------------------------------------------------------------

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

readonly MIGRATIONS='internal/cp/store/migrations.go'
readonly PINS='internal/cp/store/migrations_checksum_test.go'

if [ $# -gt 0 ]; then
  base_ref="$1"
  base="$(git rev-parse --verify --quiet "$base_ref^{commit}")" || {
    echo "check-migration-pins: no such revision: $base_ref" >&2
    exit 1
  }
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
    echo "check-migration-pins: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
    exit 1
  }
fi

# pins reads the two files on stdin (each preceded by a "#file <path>" line)
# and prints one line per pin: "<map> <version> <hex>" for the test's maps,
# "shipped <version> <hex>" for a migration's shipped value.
pins() {
  awk '
    /^#file / { file = $2; map = ""; next }
    file ~ /_test\.go$/ {
      if ($0 ~ /^var (shippedChecksums|statementPins) = map\[int\]string\{/) {
        map = $2; next
      }
      if (map != "" && $0 ~ /^}/) { map = ""; next }
      if (map != "" && match($0, /^[ \t]*[0-9]+:[ \t]*"[0-9a-f]+"/)) {
        s = substr($0, RSTART, RLENGTH); gsub(/[ \t:"]+/, " ", s); sub(/^ /, "", s); sub(/ $/, "", s)
        print map, s
      }
      next
    }
    {
      if (match($0, /^\t[{][0-9]+, "/)) { v = substr($0, 3, RLENGTH - 5) + 0 }
      if (match($0, /^`, "[0-9a-f]+"[}],/)) { print "shipped", v, substr($0, RSTART + 4, RLENGTH - 7) }
    }
  ' | sort -u
}

at_base() {
  for f in "$MIGRATIONS" "$PINS"; do
    echo "#file $f"
    git show "$base:$f" 2>/dev/null || true
  done | pins
}
now() {
  for f in "$MIGRATIONS" "$PINS"; do
    echo "#file $f"
    [ ! -f "$f" ] || cat "$f"
  done | pins
}

before="$(at_base)"
after="$(now)"
short="$(git rev-parse --short "$base")"
gone="$(comm -23 <(printf '%s\n' "$before" | sed '/^$/d') <(printf '%s\n' "$after" | sed '/^$/d'))"
if [ -z "$gone" ]; then
  echo "check-migration-pins: every pin of $short holds ($(printf '%s\n' "$before" | sed '/^$/d' | wc -l) checked)."
  exit 0
fi

echo "check-migration-pins: pin(s) of $short modified or removed:" >&2
while IFS= read -r p; do
  echo "  $p" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=1,title=Migration pins::%s was modified or removed\n' "$PINS" "$p"
done <<<"$gone"
echo "A change to an applied migration is a new migration: restore the pins and add one." >&2
exit 1
