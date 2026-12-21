#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a change may not carry, checked on its diff against the base, for what
# no hook on an agent's machine binds (a person, another tool, a forgotten
# git add -f):
#   - a new *.local.md, anything new under docs/*.local/, or LEM_Workbench_02.html:
#     the maintainer's own files, kept out by .git/info/exclude;
#   - a commit whose message holds an email address, but for the attribution
#     line "Co-Authored-By: Claude <model> <noreply@anthropic.com>" (any case), Dependabot's
#     sign-off, and the project's role mailboxes (ROLES).
# GitHub's own rules for these (push rulesets, commit metadata patterns) are
# not offered to a public repository on this plan.
#
#   scripts/check-pr-diff.sh        BASE: the merge base with origin/$GITHUB_BASE_REF, else origin/main
#   scripts/check-pr-diff.sh REV    BASE: REV
#
# Exits 0, or 1 naming each file and commit.

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

if [ $# -gt 0 ]; then
  base="$(git rev-parse --verify --quiet "$1^{commit}")" || { echo "check-pr-diff: no such revision: $1" >&2; exit 2; }
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
    echo "check-pr-diff: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
    exit 2
  }
fi

fail=0
added="$(git diff --name-only --no-renames --diff-filter=A "$base" HEAD)"
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "/$f/" in
    *.local.md/ | */LEM_Workbench_02.html/ | */docs/*.local/*)
      echo "check-pr-diff: $f is the maintainer's own file and never goes into the repository: git rm --cached $f, and amend the commit that added it" >&2
      fail=1
      ;;
  esac
done <<<"$added"

EMAIL='[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
# What looks like an address and is not one: a URL (http://host:8080@evil.example),
# the ssh remote git@github.com:, and user@host after ssh or scp (a command).
NOT_ADDRESS='[A-Za-z][A-Za-z0-9+.-]*://[^[:space:]]*|git@github\.com:|(ssh|scp)[[:space:]]+[^[:space:]@]+@[^[:space:]]+'
ATTRIBUTION='^(Co-Authored-By: Claude [A-Za-z0-9. ]+ <noreply@anthropic\.com>|Signed-off-by: dependabot\[bot\] <support@github\.com>)$'
# Mailboxes of the project, not of a person.
ROLES='(^|[^A-Za-z0-9._%+-])(security|abuse)@lem\.gg'
while IFS= read -r c; do
  [ -n "$c" ] || continue
  msg="$(git log -1 --format=%B "$c" | { grep -viE "$ATTRIBUTION" || true; } | sed -E "s#$NOT_ADDRESS# #g; s/$ROLES/\1role/g")"
  if grep -qE "$EMAIL" <<<"$msg"; then
    echo "check-pr-diff: commit $(git log -1 --format='%h %s' "$c") holds an email address in its message: no person's address in a commit. Reword it (git rebase -i origin/main, mark the commit reword, take the address out), then git push --force-with-lease" >&2
    fail=1
  fi
done < <(git rev-list --no-merges "$base..HEAD")

if [ "$fail" = 1 ]; then
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Pull request diff::a maintainer-only file or an email address in a commit message (scripts/check-pr-diff.sh)"
  exit 1
fi
echo "check-pr-diff: no maintainer-only file, no email address in $(git rev-list --no-merges --count "$base..HEAD") commit message(s)"
