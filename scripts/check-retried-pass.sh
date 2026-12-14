#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# LEM_RETRIED_PASS=report makes a browser test that passes only on its retry
# not fatal (retry-reporter.ts). Only scripts/retried-pass.sh decides it, in
# the workflows; everything between carries it unchanged. This check fails
# on any line of the tree naming the variable that is not one of the forms
# below, in its file: a compose file that sets it instead of passing it
# through, a Playwright config, a Dockerfile or a script that sets it, a
# workflow that takes it from elsewhere than the step that ran the script.
# Not read: prose (Markdown), comment lines, the harness tests and the
# reporter's own test (tests/meta/, run as the image is built), which set
# it for their planted runs, and this file.
#
# Usage:
#   ./scripts/check-retried-pass.sh        the repository's tracked files
#   ./scripts/check-retried-pass.sh DIR    every file under DIR (the harness
#                                          test's planted tree)
#
# Exits 0 when every line is an allowed form, 1 otherwise.
# ---------------------------------------------------------------------------

set -euo pipefail

NAME=LEM_RETRIED_PASS
if [ $# -ge 1 ]; then
  cd "$1"
  files="$(find . -type f | sed 's#^\./##' | sort)"
else
  cd "$(git rev-parse --show-toplevel)"
  files="$(git ls-files)"
fi

# The lines that set it or read it in another way than a shell's
# $LEM_RETRIED_PASS or ${LEM_RETRIED_PASS:-}, by file: a fixed line each
# (grep -x -F). Everywhere else only those reads may name it.
allowed() { # path
  case "$1" in
    web/tests-runtime/compose.yaml | e2e/compose.yaml)
      printf '%s\n' '      LEM_RETRIED_PASS: ${LEM_RETRIED_PASS:-}' ;;
    web/tests-runtime/tests/lib/retry-reporter.ts | e2e/tests/lib/retry-reporter.ts)
      printf '%s\n' "const REPORT_ONLY = process.env.LEM_RETRIED_PASS === 'report';" ;;
    .github/workflows/gate.yml)
      printf '%s\n' '          LEM_RETRIED_PASS: ${{ needs.plan.outputs.retried_pass }}' ;;
    .github/workflows/e2e.yml | .github/workflows/runtime-e2e.yml)
      printf '%s\n' '          LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}' ;;
  esac
}

bad=0
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in *.md | scripts/test/* | scripts/check-retried-pass.sh | web/tests-runtime/tests/meta/*) continue ;; esac
  grep -Iq "$NAME" "$f" 2>/dev/null || continue
  ok="$(allowed "$f")"
  while IFS=: read -r n line; do
    # A comment line (shell, YAML, TypeScript) says, it sets nothing.
    [[ "$line" =~ ^[[:space:]]*(#|//) ]] && continue
    if [ -n "$ok" ] && grep -qxF -- "$line" <<<"$ok"; then continue; fi
    # A shell's plain read sets nothing.
    rest="${line//\$\{$NAME:-\}/}"
    rest="${rest//\$\{$NAME\}/}"
    rest="${rest//\$$NAME/}"
    [[ "$rest" == *"$NAME"* ]] || continue
    echo "$f:$n: $NAME in a form not allowed here (scripts/check-retried-pass.sh): $line" >&2
    bad=1
  done < <(grep -n "$NAME" "$f")
done <<<"$files"
[ "$bad" = 0 ] && echo "check-retried-pass: $NAME is passed through unchanged, and set by no file."
exit "$bad"
