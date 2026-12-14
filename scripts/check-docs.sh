#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# What a document tells its reader to run, or points at, exists. In every
# Markdown file checked:
#   - each scripts/... it names is a file (an executable one for *.sh) or a
#     directory;
#   - each option written after a script in a command (fenced or in
#     backquotes) is in that script's text, up to a lone -- (whose arguments
#     go elsewhere); each NAME=value before the script is read by some file
#     that is not a document;
#   - each relative link resolves, its #anchor to a heading of the target;
#   - each path in backquotes that starts at a top-level entry of the
#     repository exists, or is one the repository ignores (run output);
#   - no command this repository cannot run (BANNED below) is given;
#   - a minisign key or key ID is the one in lem-release.pub.
# A document is free to say anything else: this checks only what a reader
# would act on and find missing.
#
# Usage:
#   ./scripts/check-docs.sh        the repository's tracked documents
#   ./scripts/check-docs.sh DIR    every *.md under DIR, DIR standing for the
#                                  repository (the harness test's planted tree)
#
# Exits 0 when everything resolves, 1 otherwise. In GitHub Actions it also
# emits ::error annotations.
# ---------------------------------------------------------------------------

set -euo pipefail
set -f

# A command, as a regular expression, and why it is not to be given.
BANNED="$(
  cat <<'EOF'
gh pr merge	the repository allows no auto-merge, so gh cannot queue a pull request: scripts/queue.sh does
EOF
)"

DIR_MODE=0
if [ $# -gt 0 ]; then
  cd "$1"
  DIR_MODE=1
else
  cd "$(git rev-parse --show-toplevel)"
fi

# Records of the past name what was there then.
docs() {
  if [ "$DIR_MODE" = 1 ]; then
    find . -type f -name '*.md' | sed 's|^\./||' | sort
  else
    git ls-files '*.md'
  fi | grep -vxE 'CHANGELOG\.md|THIRD_PARTY_NOTICES\.md'
}
exists() { [ -e "$1" ] || { [ "$DIR_MODE" = 0 ] && git check-ignore -q --no-index -- "$1" 2>/dev/null; }; }
executable() {
  if [ "$DIR_MODE" = 1 ]; then [ -x "$1" ]; else [ "$(git ls-files -s -- "$1" | cut -c1-6)" = 100755 ]; fi
}
read_elsewhere() { # NAME: a file that is not a document reads it
  if [ "$DIR_MODE" = 1 ]; then
    grep -rqw --exclude='*.md' -- "$1" . 2>/dev/null
  else
    git grep -qw -I -e "$1" -- ':!*.md' 2>/dev/null
  fi
}
# The top-level entries a path in backquotes must start at to be checked.
tops="$(if [ "$DIR_MODE" = 1 ]; then ls -A; else git ls-files | cut -d/ -f1 | sort -u; fi)"
pubkey="$(sed -n 2p lem-release.pub 2>/dev/null || true)"
pubid="$(sed -n '1s/.* //p' lem-release.pub 2>/dev/null || true)"

n=0
fail() { # doc, line, message
  n=$((n + 1))
  echo "$1:$2: $3" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=Document names what is not there::%s (scripts/check-docs.sh)\n' "$1" "$2" "$3"
}

# The #anchors a Markdown file's headings make, as GitHub makes them.
anchors() {
  awk '/^```/ { f = !f; next } !f && /^#+ / { sub(/^#+ +/, ""); print }' "$1" |
    tr 'A-Z' 'a-z' | sed 's/[^a-z0-9 _-]//g; s/ /-/g'
}

# Code a reader runs or copies: "LINE<TAB>TEXT" for each line of a fenced
# block, and for each span in backquotes elsewhere.
snippets() {
  awk '
    /^[ \t]*```/ { f = !f; next }
    f { print NR "\t" $0; next }
    {
      s = $0
      while ((i = index(s, "`")) > 0) {
        s = substr(s, i + 1)
        j = index(s, "`")
        if (j == 0) break
        print NR "\t" substr(s, 1, j - 1)
        s = substr(s, j + 1)
      }
    }' "$1"
}

# The prose around the code: "LINE:TEXT", fenced blocks and spans dropped.
prose() {
  awk '
    /^[ \t]*```/ { f = !f; next }
    !f { s = $0; gsub(/`[^`]*`/, "", s); print NR ":" s }' "$1"
}

check_command() { # doc, line, words of one command
  local doc="$1" ln="$2"
  shift 2
  local w script="" env=()
  while [ $# -gt 0 ]; do
    w="$1"
    shift
    case "$w" in
      [A-Z_]*=*) [ -n "$script" ] || env+=("${w%%=*}") ;;
      scripts/* | ./scripts/*)
        script="${w#./}"
        break
        ;;
      *) [ -n "$script" ] || env=() ;;
    esac
  done
  [ -n "$script" ] && [ -f "$script" ] || return 0
  for w in ${env[@]+"${env[@]}"}; do
    read_elsewhere "$w" || fail "$doc" "$ln" "$w: nothing but documents reads it"
  done
  for w in "$@"; do
    case "$w" in
      --) break ;;
      \#*) break ;;
      --[A-Za-z]* | -[A-Za-z]*)
        w="${w%%=*}"
        grep -qE -- "(^|[^[:alnum:]_-])${w//./\\.}([^[:alnum:]_-]|$)" "$script" ||
          fail "$doc" "$ln" "$script has no option $w"
        ;;
    esac
  done
}

while IFS= read -r doc; do
  dir="$(dirname "$doc")"

  # Every scripts/... named anywhere in the document.
  while IFS=: read -r ln p; do
    p="${p#./}"
    p="$(sed -E 's/[.,:;)]+$//' <<<"$p")"
    case "$p" in *'<'* | *'*'* | *'$'*) continue ;; esac
    if [ -e "$p" ] || [ -e "$dir/$p" ]; then
      case "$p" in *.sh) executable "$p" || [ ! -e "$p" ] || fail "$doc" "$ln" "$p is not executable" ;; esac
    else
      fail "$doc" "$ln" "$p does not exist"
    fi
  done < <(grep -n -o -E '(^|[^[:alnum:]_./-])(\./)?scripts/[[:alnum:]_./-]*[[:alnum:]_/-]' "$doc" | sed -E 's/^([0-9]+):[^s.]*/\1:/')

  while IFS=$'\t' read -r pat why; do
    [ -n "$pat" ] || continue
    while IFS=: read -r ln _; do
      fail "$doc" "$ln" "\"$pat\": $why"
    done < <(grep -n -E -- "$pat" "$doc" || true)
  done <<<"$BANNED"

  # Commands, and paths in backquotes.
  while IFS=$'\t' read -r ln text; do
    case "$text" in
      *scripts/*)
        # One command at a time: split at the shell's separators.
        while IFS= read -r cmd; do
          read -r -a words <<<"$cmd" || true
          [ "${#words[@]}" -gt 0 ] && check_command "$doc" "$ln" "${words[@]}"
        done < <(sed -E 's/(&&|\|\||[;|(])/\n/g' <<<"$text")
        ;;
    esac
    # A path from the top of the repository, as one span.
    case "$text" in
      */*)
        p="${text#./}"
        p="${p%/}"
        case "$p" in *[!A-Za-z0-9_./-]* | /* | .. | ../*) continue ;; esac
        grep -qxF -- "${p%%/*}" <<<"$tops" || continue
        exists "$p" || exists "$dir/$p" || fail "$doc" "$ln" "$p does not exist"
        ;;
    esac
  done < <(snippets "$doc")

  # The release key, and its ID where a line names a key.
  while IFS=: read -r ln k; do
    [ "$k" = "$pubkey" ] || fail "$doc" "$ln" "minisign key $k is not lem-release.pub's"
  done < <(grep -n -o -E 'RW[A-Za-z0-9+/]{54}' "$doc" || true)
  while IFS=: read -r ln line; do
    for k in $(grep -o -E '\b[0-9A-F]{16}\b' <<<"$line"); do
      [ "$k" = "$pubid" ] || fail "$doc" "$ln" "key ID $k is not lem-release.pub's ($pubid)"
    done
  done < <(grep -n -i -E 'key.*\b[0-9A-F]{16}\b|\b[0-9A-F]{16}\b.*key' "$doc" || true)

  # Relative links, and their anchors.
  while IFS=: read -r ln l; do
    l="${l#](}"
    l="${l%)}"
    l="${l%% *}"
    case "$l" in http:* | https:* | mailto:* | '') continue ;; esac
    t="${l%%#*}"
    a=""
    case "$l" in *'#'*) a="${l#*#}" ;; esac
    case "$t" in
      '') t="$doc" ;;
      ../blob/main/*) t="${t#../blob/main/}" ;; # GitHub's page of a pull request
      /*) t="${t#/}" ;;
      *) t="$dir/$t" ;;
    esac
    exists "$t" || { fail "$doc" "$ln" "link $l: no such file"; continue; }
    [ -z "$a" ] || [ ! -f "$t" ] || case "$t" in
      *.md) anchors "$t" | grep -qxF -- "$a" || fail "$doc" "$ln" "link $l: no such heading" ;;
    esac
  done < <(prose "$doc" | grep -o -E '^[0-9]+:|\]\([^) ]*\)' | awk '/^[0-9]+:$/ { n = $0; next } { print n substr($0, 1) }')
done < <(docs)

[ "$n" = 0 ] || {
  echo "check-docs: $n problem(s). Name what is there, or say it in words: a document must not send its reader to a command, option, file or heading that does not exist." >&2
  exit 1
}
echo "check-docs: every command, option, path and link the documents name is there."
