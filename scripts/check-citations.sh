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
# The repository keeps no decision log and no review or requirement ids:
# code, tests and the documents for people are the record. This check fails
# on, in a tracked text file: a decision-record id, a path into the removed
# decision-record folders, the old security-assertion tags, and a section
# sign before a number unless the same line names the external standard or
# licence it cites (RFC 8489 §6, OIDC Core §2, AGPL §13).
#
# Only the unambiguous forms: shorter ids collide with real names (tmux's
# M-1, the P-256 curve). The patterns are built from pieces so this file
# does not match itself. There is no allowlist.
#
# Usage:
#   ./scripts/check-citations.sh        the repository's tracked files
#   ./scripts/check-citations.sh DIR    every file under DIR (the harness
#                                       test's planted tree)
#
# Exits 0 when nothing is found, 1 otherwise. In GitHub Actions it also
# emits ::error annotations.
# ---------------------------------------------------------------------------

set -euo pipefail

DIR_MODE=0
if [ $# -gt 0 ]; then
  cd "$1"
  DIR_MODE=1
else
  cd "$(git rev-parse --show-toplevel)"
fi

list_files() {
  if [ "$DIR_MODE" = 1 ]; then
    find . -type f -print0 | sed -z 's|^\./||'
  else
    git ls-files -z
  fi
}

record_id='A''DR-[0-9]'
record_dir='docs/(a''dr|des''ign|reorien''tation)(/|[^-[:alnum:]_/]|$)'
tags='SEC''URE:|\[sec''ure\]'
section='§ ?[0-9]'
standard='RFC|W3C|WHATWG|IETF|OIDC|OpenID|AGPL|GPL|Apache'

found="$(
  list_files | xargs -0 -r grep -n -I -H -E -- "$record_id|$record_dir|$tags" 2>/dev/null || true
  list_files | xargs -0 -r grep -n -I -H -E -- "$section" 2>/dev/null |
    awk -v std="$standard" '{ i = index($0, ":"); r = substr($0, i + 1); j = index(r, ":"); if (substr(r, j + 1) !~ std) print }' || true
)"

[ -n "$found" ] || {
  echo "check-citations: no pointers into a decision log, review or tag."
  exit 0
}

n=0
while IFS= read -r m; do
  n=$((n + 1))
  p="${m%%:*}"
  r="${m#*:}"
  ln="${r%%:*}"
  echo "$p:$ln: ${r#*:}" | cut -c1-200 >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=Pointer to a record::Say it in the code'"'"'s or document'"'"'s own words (scripts/check-citations.sh)\n' "$p" "$ln"
done < <(sort -u <<<"$found")
echo "check-citations: $n line(s). Say what matters in the code's or document's own words: there is no decision log, review id or assertion tag to point at, and a section sign cites only a named external standard (RFC 8489 §6)." >&2
exit 1
