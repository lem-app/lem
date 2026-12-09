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
# The patch-ledger rule (docs/fork/UPSTREAM.md): a change to a file imported
# from BitBang comes with a ledger entry. This fails when an imported file
# changed between BASE and the working tree (committed, staged, unstaged or
# untracked) and docs/fork/UPSTREAM.md did not.
#
#   scripts/check-patch-ledger.sh          BASE: the merge base with
#                                          origin/$GITHUB_BASE_REF on a pull
#                                          request, else with origin/main
#   scripts/check-patch-ledger.sh REV      BASE: REV
#
# Imported files: every Lem path `scripts/fork-upstream.sh map` prints when
# the upstream checkouts are present; always third_party/bitbang/
# imported-paths.txt as it is now and as it was at BASE (a removed import is
# a change too). check-license-headers.sh keeps that list equal to the map.
# Needs the history back to BASE (in CI: actions/checkout fetch-depth: 0).
# No base found fails; it never passes by default.
# ---------------------------------------------------------------------------

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

readonly LEDGER='docs/fork/UPSTREAM.md'
readonly LIST='third_party/bitbang/imported-paths.txt'

if [ $# -gt 0 ]; then
  base_ref="$1"
  base="$(git rev-parse --verify --quiet "$base_ref^{commit}")" || {
    echo "check-patch-ledger: no such revision: $base_ref" >&2
    exit 1
  }
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
    echo "check-patch-ledger: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
    exit 1
  }
fi

imported="$(
  {
    [ -f "$LIST" ] && cat "$LIST"
    git show "$base:$LIST" 2>/dev/null || true
    if [ -x scripts/fork-upstream.sh ] && scripts/fork-upstream.sh map >/dev/null 2>&1; then
      scripts/fork-upstream.sh map | cut -f4
    fi
  } | sed '/^$/d' | sort -u
)"
[ -n "$imported" ] || { echo "check-patch-ledger: no imported files listed ($LIST)" >&2; exit 1; }

changed="$(
  {
    git diff --name-only --no-renames "$base" --
    git ls-files --others --exclude-standard
  } | sort -u
)"

touched="$(comm -12 <(printf '%s\n' "$imported") <(printf '%s\n' "$changed"))"
short="$(git rev-parse --short "$base")"
if [ -z "$touched" ]; then
  echo "check-patch-ledger: no imported file changed since $short."
  exit 0
fi
if grep -qxF "$LEDGER" <<<"$changed"; then
  echo "check-patch-ledger: $(wc -l <<<"$touched") imported file(s) changed since $short, and $LEDGER with them."
  exit 0
fi

echo "check-patch-ledger: imported file(s) changed since $short without an entry in $LEDGER:" >&2
while IFS= read -r f; do
  echo "  $f" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=1,title=Patch ledger::%s is imported from BitBang: record the change and its reason in %s\n' "$f" "$f" "$LEDGER"
done <<<"$touched"
echo "Record each change and its reason in $LEDGER (Patch-ledger rule), in the same change." >&2
exit 1
