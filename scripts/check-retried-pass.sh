#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# LEM_RETRIED_PASS=report makes a browser test that passes only on retry not
# fatal. Only scripts/retried-pass.sh decides it, in the workflows; everything
# between carries it unchanged. Fails on any other form that names it. The
# harness tests and tests/meta/ set it for their planted runs.
#
#   scripts/check-retried-pass.sh        the repository's tracked files
#   scripts/check-retried-pass.sh DIR    every file under DIR

set -euo pipefail

NAME=LEM_RETRIED_PASS
if [ $# -ge 1 ]; then
  cd "$1"
  files="$(find . -type f | sed 's#^\./##' | sort)"
else
  cd "$(git rev-parse --show-toplevel)"
  files="$(git ls-files)"
fi

# The lines, by file, that may set it: a fixed line each. Elsewhere only a
# shell's plain read may name it.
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
    .github/workflows/flake-watch.yml)
      printf '%s\n' '          LEM_RETRIED_PASS: report' ;;
  esac
}

bad=0
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in *.md | scripts/test/* | scripts/check-retried-pass.sh | web/tests-runtime/tests/meta/*) continue ;; esac
  grep -Iq "$NAME" "$f" 2>/dev/null || continue
  ok="$(allowed "$f")"
  while IFS=: read -r n line; do
    [[ "$line" =~ ^[[:space:]]*(#|//) ]] && continue
    if [ -n "$ok" ] && grep -qxF -- "$line" <<<"$ok"; then continue; fi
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
