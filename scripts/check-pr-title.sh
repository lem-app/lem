#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# A pull request's title is the message of its merge commit on main: one that
# tells GitHub to skip CI would start none of main's runs, and is refused.
# How a title is worded is nobody's to check; `area: what changed` reads best
# in the history.
#
# Usage:
#   ./scripts/check-pr-title.sh "TITLE"     (gate.yml passes the pull
#                                            request's title)
#
# Exits 0, or 1 when the title tells GitHub to skip CI.
# ---------------------------------------------------------------------------

set -euo pipefail

[ $# = 1 ] || { echo "usage: scripts/check-pr-title.sh \"TITLE\"" >&2; exit 2; }
# The title is the merge commit's message: one that tells GitHub to skip CI
# starts none of main's runs. Its forms, and near ones, in any case.
if grep -qiE '\[[[:space:]]*((skip|no)[[:space:]_-]*(ci|actions)|(ci|actions)[[:space:]_-]*skip)[[:space:]]*\]|skip-checks[[:space:]]*:[[:space:]]*true' <<<"$1"; then
  echo "check-pr-title: \"$1\" tells GitHub to skip CI: main would run none of its checks on the merge. Edit the title, then re-run the Gate run or push; in the merge queue, queue it again." >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Pull request title::no [skip ci] (scripts/check-pr-title.sh)"
  exit 1
fi
echo "check-pr-title: \"$1\""
