#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# How much prose the tree carries and where it grows, for the summary of the
# gate's run. It reports and refuses nothing.
#
#   scripts/prose-report.sh        against the merge base with origin/$GITHUB_BASE_REF, else origin/main
#   scripts/prose-report.sh REV    against REV
#
#   - bytes of each document written for whoever works on Lem;
#   - lines that are only a comment, by area, and their share of the lines;
#   - code that a comment says goes after a version already released
#     ("delete after v0.2"): work that is due.

set -euo pipefail
export LC_ALL=C

cd "$(git rev-parse --show-toplevel)"
if [ $# -gt 0 ]; then
  base="$(git rev-parse --verify --quiet "$1^{commit}")" || { echo "prose-report: no such revision: $1" >&2; exit 2; }
else
  base="$(git merge-base HEAD "origin/${GITHUB_BASE_REF:-main}")"
fi

DOCS=(AGENTS.md CLAUDE.md CONTRIBUTING.md e2e/README.md web/tests-runtime/README.md deploy/test/README.md)
SLASHES='^[[:space:]]*(//|/\*|\*([[:space:]/]|$))'
HASHES='^[[:space:]]*#'
NOT_OURS=(':!*/vendor/*' ':!third_party')

size() { git cat-file -s "$1:$2" 2>/dev/null || echo 0; }
lines() { # REV REGEX PATHSPEC...
  local rev="$1" re="$2"
  shift 2
  { git grep -hIE -c -e "$re" "$rev" -- "$@" "${NOT_OURS[@]}" || true; } | awk '{s += $1} END {print s + 0}'
}
row() { # NAME REGEX PATHSPEC...
  local name="$1" re="$2" was now all
  shift 2
  was="$(lines "$base" "$re" "$@")" now="$(lines HEAD "$re" "$@")" all="$(lines HEAD '' "$@")"
  awk -v n="$name" -v w="$was" -v c="$now" -v a="$all" \
    'BEGIN {printf "| %s | %d | %+d | %.1f%% |\n", n, c, c - w, a ? 100 * c / a : 0}'
}

echo "### Prose"
echo
echo "| Document | Bytes | Change |"
echo "|---|---|---|"
for f in "${DOCS[@]}"; do
  now="$(size HEAD "$f")"
  printf '| %s | %d | %+d |\n' "$f" "$now" "$((now - $(size "$base" "$f")))"
done
echo
echo "| Comments in | Lines | Change | Share |"
echo "|---|---|---|---|"
row Go "$SLASHES" '*.go'
row "the frames' JavaScript" "$SLASHES" 'internal/control/web/*.js' 'internal/control/web/*.mjs'
row "the dashboard" "$SLASHES" 'web/dashboard/*.ts' 'web/dashboard/*.tsx'
row "the design system" "$SLASHES" 'web/design-system/*.ts' 'web/design-system/*.tsx'
row "the browser suites" "$SLASHES" 'web/tests-runtime/*.ts' 'web/tests-runtime/*.mjs' 'e2e/*.ts'
row scripts "$HASHES" '*.sh' 'deploy/bin/*'
row workflows "$HASHES" '.github/workflows/*'

# The newest version the changelog gives a date to is out.
released="$(sed -nE 's/^## \[([0-9]+\.[0-9]+)\.[0-9]+\] - [0-9].*/\1/p' CHANGELOG.md | sed -n 1p)"
due="$({ git grep -nIiE '(delete|remove)([[:space:]]+[a-z]+){0,3}[[:space:]]+after[[:space:]]+v[0-9]+\.[0-9]+' HEAD -- "${NOT_OURS[@]}" ':!*.md' ':!scripts/prose-report.sh' ':!scripts/test' || true; } |
  awk -v r="${released:-0.0}" '
    match(tolower($0), /after[ \t]+v[0-9]+\.[0-9]+/) {
      v = substr($0, RSTART, RLENGTH); sub(/.*[vV]/, "", v)
      split(v, a, "."); split(r, b, ".")
      if (a[1] < b[1] || (a[1] == b[1] && a[2] + 0 <= b[2] + 0)) { split($0, p, ":"); print "- `" p[2] ":" p[3] "` (after v" v ")" }
    }')"
[ -z "$due" ] || printf '\nDue: v%s is out, and these say their code goes after it or an earlier one.\n\n%s\n' "$released" "$due"
