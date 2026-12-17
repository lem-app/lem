#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# A pull request's title is `area: what changed`: one or more lower-case
# areas of a word or two (ci, control plane, "install, release"), a colon,
# then the change. The title is the message of its merge commit on main,
# where the area is what a reader of the history scans for. GitHub's revert
# button titles a pull request `Revert "<the reverted title>"`: that passes
# when the reverted title does.
#
# Usage:
#   ./scripts/check-pr-title.sh "TITLE"     (gate.yml passes the pull
#                                            request's title)
#
# Exits 0 when the title has that form, 1 otherwise.
# ---------------------------------------------------------------------------

set -euo pipefail

[ $# = 1 ] || { echo "usage: scripts/check-pr-title.sh \"TITLE\"" >&2; exit 2; }
t="$1"
# The title is the merge commit's message: one that tells GitHub to skip CI
# starts none of main's runs. Its forms, and near ones, in any case.
if grep -qiE '\[[[:space:]]*((skip|no)[[:space:]_-]*(ci|actions)|(ci|actions)[[:space:]_-]*skip)[[:space:]]*\]|skip-checks[[:space:]]*:[[:space:]]*true' <<<"$1"; then
  echo "check-pr-title: \"$1\" tells GitHub to skip CI: main would run none of its checks on the merge. Edit the title: the edit runs the gate again." >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Pull request title::no [skip ci] (scripts/check-pr-title.sh)"
  exit 1
fi
while [[ $t =~ ^Revert\ \"(.*)\"$ ]]; do t="${BASH_REMATCH[1]}"; done
area='[a-z][a-z0-9/_.-]*( [a-z][a-z0-9/_.-]*)?'
if grep -qE "^$area(, $area)*: [^[:space:]]" <<<"$t" && [ "$(wc -l <<<"$1")" = 1 ]; then
  echo "check-pr-title: \"$1\""
  exit 0
fi
echo "check-pr-title: \"$1\" is not \`area: what changed\` (\`engine: a restart keeps the shell\`, \`install, release: ...\`). Edit the title: the edit runs the gate again." >&2
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Pull request title::area: what changed (scripts/check-pr-title.sh)"
exit 1
