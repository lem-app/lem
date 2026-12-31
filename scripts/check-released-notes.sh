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
# the release: held against main, that release would be new and pass. So a
# merge_group run without that commit is refused.
#
# Exits 0; 1 naming each line and its release; 2 when it cannot tell.

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

cannot() { echo "check-released-notes: $*" >&2; exit 2; }

if [ "${GITHUB_EVENT_NAME:-}" = merge_group ] && ! [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]]; then
  cannot "in the merge queue BASE is merge_group.base_sha, the full commit of the entry before, not \"${1:-}\""
fi
if [ $# -gt 0 ]; then
  base="$(git rev-parse --verify --quiet "$1^{commit}")" || cannot "no such revision: $1"
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || cannot "no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)"
fi

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
git show "$base:CHANGELOG.md" >"$T/base.md" 2>/dev/null || cannot "no CHANGELOG.md in ${base:0:12}"
now=CHANGELOG.md
[ -f "$now" ] || now=/dev/null

sed -nE 's/^## \[([0-9]+\.[0-9]+\.[0-9]+)\] - [0-9].*/\1/p' "$T/base.md" >"$T/released" || cannot "sed failed"
[ -s "$T/released" ] || cannot "no dated release in the CHANGELOG.md of ${base:0:12}"

# notes FILE OUT: "RELEASE<tab>LINE" for each line of those releases, and its
# number in OUT.at. Blank lines and the link definitions at the end of the file
# are no release's notes.
notes() {
  : >"$2" && : >"$2.at" && awk -v out="$2" '
    FILENAME == ARGV[1] { released[$0] = 1; next }
    /^## / { v = $0; sub(/^## \[?/, "", v); sub(/[] ].*/, "", v) }
    /^[[:space:]]*$/ || /^\[[^]]+\]: / { next }
    v in released { print v "\t" $0 >out; print FNR >(out ".at") }
  ' "$T/released" "$1" || cannot "awk failed on $1"
}
notes "$T/base.md" "$T/base"
notes "$now" "$T/now"

rc=0
diff --unchanged-line-format='' --old-line-format='- %dn %L' --new-line-format='+ %dn %L' "$T/base" "$T/now" >"$T/changed" || rc=$?
[ "$rc" -le 1 ] || cannot "diff failed"
if [ "$rc" = 0 ]; then
  echo "check-released-notes: the notes of all $(wc -l <"$T/released") releases are as in ${base:0:12}"
  exit 0
fi

# A line that is there on both sides but for its spacing looks the same on both.
declare -A exact spaceless
while IFS= read -r l; do
  text="${l#? * }"
  exact["${l:0:1}$text"]=1 spaceless["${l:0:1}${text//[[:space:]]/}"]=1
done <"$T/changed"

echo "check-released-notes: CHANGELOG.md changes the notes of a release that is out:" >&2
while IFS= read -r l; do
  sign="${l:0:1}" text="${l#? * }" n="${l#? }"
  n="${n%% *}" release="${text%%$'\t'*}" line="${text#*$'\t'}"
  if [ "$sign" = + ]; then other=-; else other=+; fi
  spacing=''
  if [ -z "${exact["$other$text"]:-}" ] && [ -n "${spaceless["$other${text//[[:space:]]/}"]:-}" ]; then
    spacing=', only its spacing differs' line="\"$line\""
  fi
  if [ "$sign" = + ]; then
    at="$(sed -n "${n}p" "$T/now.at")"
    echo "  under $release, added at line $at$spacing: $line" >&2
    [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error file=CHANGELOG.md,line=$at,title=Released notes::under $release, which is out$spacing: move what is new under ## [Unreleased], put back what was there"
  else
    echo "  under $release, gone$spacing: $line" >&2
    [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error file=CHANGELOG.md,title=Released notes::a line of $release, which is out, is altered or gone$spacing: put it back"
  fi
done <"$T/changed"
echo "What is new goes in the next release: move it under ## [Unreleased]. Put back a line that was altered or is gone." >&2
exit 1
