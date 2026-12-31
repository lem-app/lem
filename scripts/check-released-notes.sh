#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A release's notes never change once CHANGELOG.md dates them: fails when a
# line under a heading `## [x.y.z] - date` that BASE has is added, altered or
# removed in the working tree. Without this, a line written under Unreleased
# lands in a release cut from there in the meantime, and git merges it without
# a conflict. A heading BASE does not have is a release being cut, and passes.
#
#   scripts/check-released-notes.sh        BASE: the merge base with origin/$GITHUB_BASE_REF, else origin/main
#   scripts/check-released-notes.sh REV    BASE: REV
#
# In the merge queue BASE is the entry before, which may be the one that cut
# the release: held against main, that release would be new and pass.
#
# Exits 0; 1 naming each line and its release; 2 when it cannot tell.

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [ $# -gt 0 ]; then
  base="$(git rev-parse --verify --quiet "$1^{commit}")" || { echo "check-released-notes: no such revision: $1" >&2; exit 2; }
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
    echo "check-released-notes: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
    exit 2
  }
fi

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
git show "$base:CHANGELOG.md" >"$T/base.md" 2>/dev/null || { echo "check-released-notes: no CHANGELOG.md in ${base:0:12}" >&2; exit 2; }
if [ -f CHANGELOG.md ]; then cp CHANGELOG.md "$T/now.md"; else : >"$T/now.md"; fi

sed -nE 's/^## \[([0-9]+\.[0-9]+\.[0-9]+)\] - [0-9].*/\1/p' "$T/base.md" >"$T/released"
[ -s "$T/released" ] || { echo "check-released-notes: no dated release in the CHANGELOG.md of ${base:0:12}" >&2; exit 2; }

# "NUMBER<tab>RELEASE<tab>LINE" for each line of those releases. Blank lines
# and the link definitions at the end of the file are no release's notes.
notes() {
  awk '
    FILENAME == ARGV[1] { released[$0] = 1; next }
    /^## / { v = $0; sub(/^## \[?/, "", v); sub(/[] ].*/, "", v) }
    /^[[:space:]]*$/ || /^\[[^]]+\]: / { next }
    v in released { print FNR "\t" v "\t" $0 }
  ' "$T/released" "$1"
}
notes "$T/base.md" >"$T/base"
notes "$T/now.md" >"$T/now"

rc=0
diff --unchanged-line-format='' --old-line-format='- %dn %L' --new-line-format='+ %dn %L' \
  <(cut -f2- "$T/base") <(cut -f2- "$T/now") >"$T/changed" || rc=$?
[ "$rc" -le 1 ] || exit 2
if [ "$rc" = 0 ]; then
  echo "check-released-notes: the notes of all $(wc -l <"$T/released") releases are as in ${base:0:12}"
  exit 0
fi

echo "check-released-notes: CHANGELOG.md changes the notes of a release that is out:" >&2
while read -r sign n rest; do
  release="${rest%%$'\t'*}" line="${rest#*$'\t'}"
  if [ "$sign" = + ]; then
    at="$(sed -n "${n}p" "$T/now" | cut -f1)"
    echo "  under $release, added at line $at: $line" >&2
    [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error file=CHANGELOG.md,line=$at,title=Released notes::under $release, which is out: move it under ## [Unreleased]"
  else
    echo "  under $release, gone: $line" >&2
    [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error file=CHANGELOG.md,title=Released notes::a line of $release, which is out, is altered or gone: put it back"
  fi
done <"$T/changed"
echo "What is new goes in the next release: move it under ## [Unreleased]. Put back a line that was altered or is gone." >&2
exit 1
