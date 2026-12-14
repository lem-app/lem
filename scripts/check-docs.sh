#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# What a document tells its reader to run, or points at, exists. In every
# Markdown file checked:
#   - each scripts/... or deploy/bin/... it names is a file (an executable
#     one for a command) or a directory;
#   - in a command (fenced, in backquotes, continued with \): each option
#     after such a script is one its code parses, unless its code hands its
#     arguments on to another program and has no refusal of unknown
#     options; nothing after a lone -- is checked (it goes elsewhere); each
#     NAME=value before the script is read by code, not only named in a
#     comment or a document;
#   - each relative link resolves, its #anchor to a heading of the target
#     (GitHub's slugs, repeated headings numbered);
#   - each path in backquotes that starts at a top-level entry of the
#     repository exists, or is one the repository ignores (run output);
#   - no command this repository cannot run (BANNED below) is given;
#   - a minisign key or key ID is the one in lem-release.pub.
# And the tree has no npm or yarn lockfile: the JavaScript packages are
# pnpm's (each image installs from pnpm-lock.yaml), and a second lockfile
# would drift from it unseen.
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

files() {
  if [ "$DIR_MODE" = 1 ]; then find . -type f | sed 's|^\./||'; else git ls-files; fi
}
# Records of the past name what was there then.
docs() { files | grep -E '\.md$' | grep -vxE 'CHANGELOG\.md|THIRD_PARTY_NOTICES\.md' | sort; }
# There, or ignored: the path, or a directory above it (a pattern ending in
# / matches only what git can tell is a directory).
exists() {
  [ -e "$1" ] && return 0
  [ "$DIR_MODE" = 0 ] || return 1
  local p="$1"
  git check-ignore -q --no-index -- "$p" 2>/dev/null && return 0
  while [ "${p%/*}" != "$p" ]; do
    p="${p%/*}"
    git check-ignore -q --no-index -- "$p/" 2>/dev/null && return 0
  done
  return 1
}
executable() {
  if [ "$DIR_MODE" = 1 ]; then [ -x "$1" ]; else [ "$(git ls-files -s -- "$1" | cut -c1-6)" = 100755 ]; fi
}
# Lines of code, comment lines dropped.
code_lines() { grep -vE '^[[:space:]]*(#|//|/\*|\*)' || true; }
# NAME is read by code: a shell expansion, Go's Getenv or LookupEnv, a
# process.env member, in a file that is no document.
read_by_code() {
  local re="\\\$\\{?$1([^A-Za-z0-9_]|\$)|Getenv\\(\"$1\"\\)|LookupEnv\\(\"$1\"\\)|env\\.$1([^A-Za-z0-9_]|\$)|env\\[['\"]$1['\"]\\]"
  if [ "$DIR_MODE" = 1 ]; then
    grep -rhE --exclude='*.md' --exclude='*.txt' -- "$re" . 2>/dev/null
  else
    git grep -h -I -E -e "$re" -- ':!*.md' ':!*.txt' 2>/dev/null
  fi | code_lines | grep -q .
}
# The options a script's code parses: case patterns and comparisons with
# its arguments, comment lines left out.
parsed_options() {
  code_lines <"$1" | grep -oE \
    -e "(^|[[:space:]|(])[\"']?--?[A-Za-z][A-Za-z0-9._-]*(=?\\*)?[\"']?[[:space:]]*[|)]" \
    -e "!?==?[[:space:]]*[\"']?--?[A-Za-z][A-Za-z0-9._-]*" |
    grep -oE -- '--?[A-Za-z][A-Za-z0-9._-]*' | sort -u || true
}
# The script hands its arguments on ("$@" outside a function of its own, not
# a loop over them) and refuses no unknown option.
forwards() {
  code_lines <"$1" | grep -E '^[[:space:]]*-?\*[[:space:]]*\)' | grep -qiE 'unknown|usage' && return 1
  awk '
    /^[[:space:]]*#/ { next }
    infn { if ($0 ~ "^" ind "}") infn = 0; next }
    /^[[:space:]]*[A-Za-z_][A-Za-z0-9_:-]*[[:space:]]*\(\)[[:space:]]*\{/ {
      if ($0 ~ /\}[[:space:];]*$/) next
      match($0, /^[[:space:]]*/); ind = substr($0, 1, RLENGTH); infn = 1; next
    }
    /for [A-Za-z_]+ in "\$@"/ { next }
    /"\$@"|"\$\{@\}"/ { found = 1 }
    END { exit !found }' "$1"
}
# The repository path a command word names, or nothing.
script_of() { # word, document's directory
  local w="$1" p
  case "$w" in
    scripts/* | ./scripts/* | ../*scripts/* | deploy/bin/* | ./deploy/bin/* | ../*deploy/bin/* | /*/deploy/bin/*) ;;
    *) return 0 ;;
  esac
  case "$w" in
    /*) p="deploy/bin/${w##*/deploy/bin/}" ;;
    ../*) p="$(realpath -m --relative-to=. -- "$2/$w")" ;;
    *) p="${w#./}" ;;
  esac
  echo "$p"
}

tops="$(files | cut -d/ -f1 | sort -u)"
pubkey="$(sed -n 2p lem-release.pub 2>/dev/null || true)"
pubid="$(sed -n '1s/.* //p' lem-release.pub 2>/dev/null || true)"

n=0
fail() { # file, line, message
  n=$((n + 1))
  echo "$1:$2: $3" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=Document names what is not there::%s (scripts/check-docs.sh)\n' "$1" "$2" "$3"
}

# One awk program, four views of a Markdown file. MODE=code: "LINE<TAB>TEXT"
# for each line of a fenced block (``` or ~~~; a line ending in \ joined to
# the next) and each code span (any run of backquotes). MODE=prose: the
# lines with blocks and spans removed. MODE=anchors: the #anchors the
# headings make, as GitHub makes them: inline code, links and emphasis
# reduced to their text, lower case, punctuation but - and _ dropped,
# spaces to -, a repeat numbered -1, -2; a heading with characters beyond
# ASCII also gives the anchor with them dropped (GitHub keeps letters,
# drops symbols, and this does not tell them apart).
md() { # mode, file
  LC_ALL=C awk -v MODE="$1" '
    # The closing run of exactly n backquotes in rest, or 0. index() finds
    # the earliest match, which is where a run starts.
    function closing(rest, n,   off, j, m) {
      off = 0
      while ((j = index(substr(rest, off + 1), substr("``````````", 1, n))) > 0) {
        j += off
        m = substr(rest, j); match(m, /^`+/)
        if (RLENGTH == n) return j
        off = j + RLENGTH - 1
      }
      return 0
    }
    function spans(s, keep,   out, i, n, rest, k, code) {
      out = ""
      while ((i = index(s, "`")) > 0) {
        out = out substr(s, 1, i - 1); s = substr(s, i)
        match(s, /^`+/); n = RLENGTH; rest = substr(s, n + 1)
        k = closing(rest, n)
        if (k == 0) { out = out substr(s, 1, n); s = rest; continue }
        code = substr(rest, 1, k - 1); sub(/^ /, "", code); sub(/ $/, "", code)
        if (MODE == "code") print NR "\t" code
        out = out (keep ? code : ""); s = substr(rest, k + n)
      }
      return out s
    }
    function slug(h,   t) {
      h = spans(h, 1)
      gsub(/!?\[/, "", h); gsub(/\]\([^)]*\)/, "", h); gsub(/\]/, "", h)
      h = tolower(h)
      gsub(/[^a-z0-9 _\200-\377-]/, "", h)
      gsub(/ /, "-", h)
      return h
    }
    function emit(s) { if (seen[s]++) print s "-" (seen[s] - 1); else print s }
    {
      if (fence != "") {
        if (match($0, "^[ \t]*" fence "+[ \t]*$")) { fence = ""; next }
        if (MODE != "code") next
        if (cont != "") { line = cont " " $0; ln = cln } else { line = $0; ln = NR }
        if (line ~ /\\$/) { cont = substr(line, 1, length(line) - 1); cln = ln; next }
        cont = ""
        print ln "\t" line
        next
      }
      if (match($0, /^[ \t]*(```+|~~~+)/)) {
        f = $0; sub(/^[ \t]*/, "", f)
        if (substr(f, 1, 1) == "`") match(f, /^`+/); else match(f, /^~+/)
        fence = substr(f, 1, RLENGTH); next
      }
      if (MODE == "anchors") {
        if ($0 ~ /^#+[ \t]/) {
          h = $0; sub(/^#+[ \t]+/, "", h); sub(/[ \t]+#*[ \t]*$/, "", h)
          s = slug(h); emit(s)
          a = s; gsub(/[\200-\377]/, "", a)
          if (a != s) print a
        }
        next
      }
      r = spans($0, 0)
      if (MODE == "prose") print NR ":" r
    }' "$2"
}

# A command's words: quotes removed (what they hold is one word), brackets
# removed, split into commands at && || | ; ( ) outside quotes and
# brackets, nothing after a # that starts a word. Words are separated by
# US (\037), commands by a newline.
words() {
  awk '{
    s = $0; out = ""; w = ""; q = ""; depth = 0; have = 0
    for (i = 1; i <= length(s); i++) {
      c = substr(s, i, 1); d = substr(s, i, 2)
      if (q != "") { if (c == q) q = ""; else w = w c; continue }
      if (c == "\"" || c == "\047") { q = c; have = 1; continue }
      if (c == "[") { depth++; continue }
      if (c == "]") { if (depth > 0) depth--; continue }
      if (c == "#" && w == "" && !have) break
      if (depth == 0 && (d == "&&" || d == "||")) { i++; c = "\n" }
      else if (depth == 0 && (c == "|" || c == ";" || c == "(" || c == ")")) c = "\n"
      if (c == " " || c == "\t" || c == "\n") {
        if (w != "" || have) out = out w "\037"
        w = ""; have = 0
        if (c == "\n") out = out "\n"
        continue
      }
      w = w c
    }
    if (w != "" || have) out = out w "\037"
    print out
  }'
}

check_command() { # doc, line, then the command's words
  local doc="$1" ln="$2" dir w script="" env=()
  dir="$(dirname "$doc")"
  shift 2
  while [ $# -gt 0 ]; do
    w="$1"
    shift
    script="$(script_of "$w" "$dir")"
    [ -z "$script" ] || break
    case "$w" in
      [A-Z_]*=*) env+=("${w%%=*}") ;;
      sudo | env | exec | time | command) ;;
      *) env=() ;;
    esac
  done
  [ -n "$script" ] && [ -f "$script" ] || return 0
  for w in ${env[@]+"${env[@]}"}; do
    read_by_code "$w" || fail "$doc" "$ln" "$w: no code reads it"
  done
  local opts fwd=0
  opts="$(parsed_options "$script")"
  forwards "$script" && fwd=1
  for w in "$@"; do
    case "$w" in
      --) break ;;
      --[A-Za-z]* | -[A-Za-z]*)
        w="${w%%=*}"
        grep -qxF -- "$w" <<<"$opts" || [ "$fwd" = 1 ] ||
          fail "$doc" "$ln" "$script parses no option $w"
        ;;
    esac
  done
}

while IFS= read -r doc; do
  dir="$(dirname "$doc")"

  # Every scripts/... and deploy/bin/... named anywhere in the document.
  while IFS=: read -r ln w; do
    w="$(sed -E 's/[.,:;)]+$//' <<<"$w")"
    case "$w" in *'<'* | *'*'* | *'$'*) continue ;; esac
    p="$(script_of "$w" "$dir")"
    if exists "$p" || { [ "${w#../}" = "$w" ] && [ -e "$dir/$p" ]; }; then
      # A command, not a file sourced (deploy/bin/*.sh, scripts/lib/, the harness sections).
      [ ! -f "$p" ] || case "$p" in deploy/bin/*.sh | scripts/lib/* | scripts/test/harness/*) ;; scripts/*.sh | deploy/bin/*) executable "$p" || fail "$doc" "$ln" "$p is not executable" ;; esac
    else
      fail "$doc" "$ln" "$w does not exist"
    fi
  done < <(grep -n -o -E '(^|[^[:alnum:]_./-])(\.\.?/)*(scripts|deploy/bin)/[[:alnum:]_./-]*[[:alnum:]_/-]' "$doc" |
    sed -E 's/^([0-9]+):[^.sd]?/\1:/' || true)

  while IFS=$'\t' read -r pat why; do
    [ -n "$pat" ] || continue
    while IFS=: read -r ln _; do
      fail "$doc" "$ln" "\"$pat\": $why"
    done < <(grep -n -E -- "$pat" "$doc" || true)
  done <<<"$BANNED"

  # Commands, and paths in backquotes.
  while IFS=$'\t' read -r ln text; do
    case "$text" in
      *scripts/* | *deploy/bin/*)
        while IFS= read -r cmd; do
          IFS=$'\037' read -r -a ws <<<"$cmd" || true
          [ "${#ws[@]}" -gt 0 ] && check_command "$doc" "$ln" "${ws[@]}"
        done < <(words <<<"$text")
        ;;
    esac
    case "$text" in
      */*)
        p="${text#./}"
        p="${p%/}"
        case "$p" in *[!A-Za-z0-9_./-]* | /* | .. | ../*) continue ;; esac
        grep -qxF -- "${p%%/*}" <<<"$tops" || continue
        exists "$p" || exists "$dir/$p" || fail "$doc" "$ln" "$p does not exist"
        ;;
    esac
  done < <(md code "$doc")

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
    # An anchor beyond ASCII or percent-encoded is not compared.
    case "$a" in '' | *%* | *[![:print:]]*) continue ;; esac
    LC_ALL=C grep -q '[^ -~]' <<<"$a" && continue
    [ -f "$t" ] || continue
    case "$t" in
      *.md) md anchors "$t" | grep -qxF -- "$a" || fail "$doc" "$ln" "link $l: no such heading" ;;
    esac
  done < <(md prose "$doc" | grep -o -E '^[0-9]+:|\]\([^) ]*\)' | awk '/^[0-9]+:$/ { n = $0; next } { print n $0 }')
done < <(docs)

while IFS= read -r f; do
  fail "$f" 1 "an npm or yarn lockfile: the JavaScript packages are pnpm's (pnpm-lock.yaml)"
done < <(files | grep -E '(^|/)(package-lock\.json|yarn\.lock|npm-shrinkwrap\.json)$' || true)

[ "$n" = 0 ] || {
  echo "check-docs: $n problem(s). Name what is there, or say it in words: a document must not send its reader to a command, option, variable, file or heading that does not exist." >&2
  exit 1
}
echo "check-docs: every command, option, path and link the documents name is there."
