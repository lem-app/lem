#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Refuses a change that takes merged work out of the base branch without
# meaning to. It happens when a branch cut from an older base is squashed onto
# the base as it is now (git reset --soft origin/main, then commit): the commit
# holds the old tree, so everything merged in between is undone, and the pull
# request shows it as its own deletions. A merge of the base that keeps the
# branch's side of everything does the same.
#
#   scripts/check-undone-work.sh        BASE: origin/$GITHUB_BASE_REF, else origin/main
#   scripts/check-undone-work.sh REV    BASE: REV
#
# Read from the merge base, so a branch that is only behind undoes nothing.
# Each commit made straight on the base branch, and each merge of it into the
# branch, is compared with the base it was put on. It is refused when, for the
# newest merge there or the newest few,
#   - no file they changed is left as they made it,
#   - at least one is exactly as it was before them, and
#   - the commit changes something else as well.
# An old tree is all three. A deletion or a rewrite is not: it leaves other
# merged files alone, or it undoes a merge and nothing else (that commit is
# the undoing, on purpose). To undo the newest merge and go on in one commit,
# name it as git revert does ("This reverts commit <sha>").
# Not seen: an old tree committed in parts, one of them the undoing alone.
#
# Exits 0; 1 naming the commit, the merges it undoes and the files; 2 when it
# cannot tell.

set -euo pipefail
shopt -s inherit_errexit
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

base_ref="${1:-origin/${GITHUB_BASE_REF:-main}}"
base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
  echo "check-undone-work: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
  exit 2
}
# How many merges back an old tree is looked for.
DEPTH=200

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
git rev-list --first-parent "$base" >"$T/line"
raw() { git diff-tree -r --raw --no-renames --no-abbrev "$1" "$2"; }

# The merges a commit message of this branch says it reverts, by the merge or
# by a commit it brought.
git log --format=%B "$base..HEAD" | sed -nE 's/^[[:space:]]*This reverts commit ([0-9a-f]{40})([^0-9a-f].*)?$/\1/p' >"$T/reverts"
reverted() { # MERGE
  local r
  while read -r r; do
    [ "$r" != "$1" ] || return 0
    git cat-file -e "$r^{commit}" 2>/dev/null || continue
    if git merge-base --is-ancestor "$r" "$1" && ! git merge-base --is-ancestor "$r" "$1^1"; then return 0; fi
  done <"$T/reverts"
  return 1
}

# Of the files changed from OLD to P: "undone" (the commit has them as in OLD
# again) or "kept" (as in P), one a line; "own" for every other file of the
# commit. $T/did is the commit's own diff from P. A file added since OLD and
# gone again beside deletions in the directory it was added to went with them,
# and one the commit renames is still there: "own", not an old tree's lack of it,
# unless the rename only takes back one of the merge's.
sort_files() { # OLD P
  raw "$1" "$2" >"$T/merged"
  git ls-tree -r -d --name-only "$1" >"$T/dirs"
  awk -F'\t' '
    function with_its_directory(f,   d, g) {
      d = f
      do {if (!sub("/[^/]*$", "", d)) d = ""} while (d != "" && !(d in dir))
      for (g in gone) if (!(g in added) && (d == "" ? index(g, "/") == 0 : index(g, d "/") == 1)) return 1
      return 0
    }
    function moved_on(f) { return f in renamed && !(renamed[f] in was && now[renamed[f]] == was[renamed[f]]) }
    FILENAME == ARGV[1] {dir[$0] = 1; next}
    FILENAME == ARGV[2] {renamed[$2] = $3; next}
    {split($1, m, " ")}
    FILENAME == ARGV[3] {now[$2] = m[2] " " m[4]; if (m[2] == "000000") gone[$2] = 1; next}
    {was[$2] = substr(m[1], 2) " " m[3]; if (m[1] == ":000000") added[$2] = 1}
    END {
      for (f in was)
        if (!(f in now)) print "kept\t" f
        else if (now[f] != was[f] || (f in added && (moved_on(f) || with_its_directory(f)))) print "own\t" f
        else print "undone\t" f
      for (f in now) if (!(f in was)) print "own\t" f
    }' "$T/dirs" "$T/renamed" "$T/did" "$T/merged"
}

fail=0
examine() { # COMMIT P IS-A-MERGE
  local c="$1" p="$2" old n=0 left="" m
  local -a merges=() todo=()
  raw "$p" "$c" >"$T/did"
  [ -s "$T/did" ] || return 0
  git diff-tree -r -M --diff-filter=R --raw "$p" "$c" >"$T/renamed"
  # P, then each before it on the base branch: how old the commit's tree is.
  while read -r m; do
    old="$(git rev-parse --verify --quiet "$m^1")" || break
    n=$((n + 1))
    [ "$n" -le "$DEPTH" ] || break
    sort_files "$old" "$p" >"$T/sorted"
    if grep -q '^kept' "$T/sorted"; then break; fi
    todo+=("$m")
    if grep -q '^undone' "$T/sorted"; then
      merges=("${todo[@]}")
      cp "$T/sorted" "$T/found"
      left="$old"
    fi
  done < <(sed -n "/^$p\$/,\$p" "$T/line")
  [ -n "$left" ] || return 0
  grep -q '^own' "$T/found" || return 0

  # What a later commit of the branch put back is not undone.
  git diff --name-only --no-renames "$left" HEAD | sort >"$T/differs"
  sed -n 's/^undone\t//p' "$T/found" | sort | comm -23 - "$T/differs" >"$T/undone"
  [ -s "$T/undone" ] || return 0
  todo=()
  for m in "${merges[@]}"; do reverted "$m" || todo+=("$m"); done
  [ "${#todo[@]}" -gt 0 ] || return 0

  fail=1
  {
    echo "check-undone-work: $(git log -1 --format='%h (%s)' "$c") takes merged work out of $base_ref, along with its own changes:"
    for m in "${todo[@]:0:10}"; do echo "    $(git log -1 --format='%h %s' "$m")"; done
    [ "${#todo[@]}" -le 10 ] || echo "    and $((${#todo[@]} - 10)) more"
    echo "  Files as they were before it, or gone ($(wc -l <"$T/undone")):"
    sed -n '1,20s/^/    /p' "$T/undone"
    if [ "$3" = 1 ]; then
      echo "  It is a merge that kept the branch's side: make it again (git merge $base_ref on ${c:0:12}^1), keeping both sides."
    else
      echo "  Likely an older branch squashed onto a base that had moved on. Put its tree back on the base it was cut from, then merge:"
      echo "    git switch -c redo \"\$(git commit-tree ${c:0:12}^{tree} -p ${left:0:12} -m 'area: what changed')\" && git merge $base_ref"
      echo "  A squash goes onto \"\$(git merge-base HEAD $base_ref)\", never onto $base_ref itself."
    fi
    echo "  If undoing it is meant: do that in a commit of its own (git revert -m 1 <merge>), or say so in a commit message of the branch, a line for each:"
    for m in "${todo[@]:0:10}"; do echo "    This reverts commit $m"; done
  } >&2
}

while read -r c p1 p2 _; do
  # Of a merge, only what it brought in: one whose first parent is the base
  # is GitHub's own, of the pull request into it, and its commits are
  # examined themselves.
  if [ -n "$p2" ]; then p="$p2" merge=1; else p="$p1" merge=0; fi
  if [ -n "$p" ] && grep -qxF -- "$p" "$T/line"; then examine "$c" "$p" "$merge"; fi
done < <(git rev-list --parents "$base..HEAD")

if [ "$fail" = 1 ]; then
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Merged work undone::a commit takes merged work out of $base_ref along with its own changes (scripts/check-undone-work.sh)"
  exit 1
fi
echo "check-undone-work: no merged work undone"
