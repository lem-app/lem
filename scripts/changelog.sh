#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Joins changelog.d/, where each change has a file of its own so that no two
# conflict, by section and then by file name. Refuses a file it cannot join, and
# an entry written into CHANGELOG.md's Unreleased, which it would leave out.
#
#   scripts/changelog.sh          # prints what the next release has so far
#   scripts/changelog.sh vX.Y.Z   # writes that tag's section, and removes its files
#
# A tag's section is made of the files the tag has, not of those merged since,
# and has the tag's date in UTC.

set -euo pipefail
export LC_ALL=C

cd "$(git rev-parse --show-toplevel)"
die() { echo "changelog: $*" >&2; exit 1; }
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

awk '/^## / { under = /^## \[Unreleased\]/ } under && /^(- |### )/ { print "  line " FNR ": " $0 }' CHANGELOG.md >"$T/entries"
[ ! -s "$T/entries" ] || die "CHANGELOG.md is written at a release. Move this to changelog.d/<branch>.md, heading and entry as they are, then git checkout origin/main -- CHANGELOG.md:
$(cat "$T/entries")"

join() { # DIR
  [ -n "$(ls -A "$1" 2>/dev/null)" ] || return 0
  awk '
    BEGIN { n = split("Added Changed Deprecated Removed Fixed Security", order, " "); for (i in order) known[order[i]] = 1 }
    FNR == 1 { section = "" }
    /^### / && substr($0, 5) in known { section = substr($0, 5); next }
    /^[[:space:]]*$/ { next }
    section != "" && /^(- |  )/ { text[section] = text[section] $0 "\n"; next }
    { print "changelog: " FILENAME ":" FNR ": not \"### Added\" (Changed, Deprecated, Removed, Fixed, Security), nor under it \"- What changed.\" or its next line, indented by two spaces" >"/dev/stderr"; exit bad = 1 }
    END {
      if (bad) exit 1
      for (i = 1; i <= n; i++) if (order[i] in text) { printf "%s### %s\n\n%s", (some ? "\n" : ""), order[i], text[order[i]]; some = 1 }
    }' "$1"/*
}

if [ $# = 0 ]; then join changelog.d; exit; fi
[[ $# = 1 && "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "usage: scripts/changelog.sh [vX.Y.Z]" >&2; exit 2; }
git cat-file -e "refs/tags/$1:changelog.d" 2>/dev/null || die "no tag $1 with a changelog.d here (git fetch origin tag $1)"
! grep -qF "## [${1#v}]" CHANGELOG.md || die "CHANGELOG.md has a section for ${1#v}"
git diff --quiet --diff-filter=M "$1" -- changelog.d || die "a file in changelog.d/ was edited after $1 (git diff $1 -- changelog.d): put what came since in a file of its own"
git archive "$1" changelog.d | tar -xf - -C "$T"
join "$T/changelog.d" >"$T/section"
day="$(TZ=UTC git for-each-ref --format='%(creatordate:format-local:%Y-%m-%d)' "refs/tags/$1")"
awk -v heading="## [${1#v}] - $day" -v section="$T/section" '
  !done && /^## \[[0-9]/ { print heading "\n"; while ((getline l <section) > 0) print l; print ""; done = 1 }
  { print }' CHANGELOG.md >"$T/CHANGELOG.md"
cp "$T/CHANGELOG.md" CHANGELOG.md
(cd "$T" && printf '%s\0' changelog.d/*) | xargs -0 rm -f --
echo "changelog: CHANGELOG.md has ${1#v}, dated $day"
