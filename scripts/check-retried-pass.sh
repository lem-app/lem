#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# LEM_RETRIED_PASS=report makes a test that passes only on retry not fatal.
# Only scripts/retried-pass.sh decides it, in the workflows; everything between
# carries it unchanged. Fails on any other form that names it, on more than one
# retry of a test, and on a job that takes such a pass and uploads no record of
# it. The harness tests and tests/meta/ set it for their planted runs.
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
    .github/workflows/e2e.yml | .github/workflows/runtime-e2e.yml | .github/workflows/go.yml | .github/workflows/bundle.yml | .github/workflows/installer.yml)
      printf '%s\n' '          LEM_RETRIED_PASS: ${{ steps.retried.outputs.retried_pass }}' ;;
    .github/workflows/flake-watch.yml)
      printf '%s\n' '          LEM_RETRIED_PASS: report' ;;
  esac
}

bad=0
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in *.md | scripts/test/* | scripts/check-retried-pass.sh | scripts/once-more.sh | web/tests-runtime/tests/meta/*) continue ;; esac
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

# One retry, and no way to ask for another: Playwright's by its two configs,
# the scripts' by scripts/once-more.sh, Go's and the sections' inside their own.
# In a test's or a config's file any mention of retries is one.
SUITES='(go|harness|bundle|installer|release)-test|e2e|runtime-e2e'
retry_ok() { # path, line
  case "$1" in
    e2e/tests/playwright.config.ts | web/tests-runtime/tests/playwright.config.ts) [ "$2" = '  retries: process.env.CI ? 1 : 0,' ] ;;
    *.ts) [ "$2" = '  retries: 0,' ] ;;
    *) return 1 ;;
  esac
}
# A workflow starts a suite as a step's one plain command: in a shell that does
# more, it could start it again.
suite_ok() { # path, line
  local plain='^        run: ([A-Z_]+=[a-z0-9]+ )?\./scripts/('"$SUITES"')\.sh( [a-zA-Z0-9"$/._ -]+)?$'
  local once='^        run: \./scripts/once-more\.sh "[a-z ]+" \./scripts/(bundle|installer|release)-test\.sh$'
  # The nightly watch reads the log of its one run, and no merge waits for it.
  [ "$1$2" != '.github/workflows/flake-watch.yml          ./scripts/go-test.sh -timeout 15m 2>&1 | tee "$DEST/log.txt" || rc=$?' ] || return 0
  [[ "$2" =~ ^\ +(-\ )?(name|description):\  ]] || [[ "$2" =~ $plain ]] || [[ "$1" =~ /(bundle|installer)\.yml$ && "$2" =~ $once ]]
}
refuse() { # what, path:line, line
  echo "$2: $1: a test runs once more at most, by its suite's own rule (scripts/check-retried-pass.sh): $3" >&2
  bad=1
}
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in
    scripts/test/* | scripts/check-retried-pass.sh | scripts/once-more.sh | web/tests-runtime/tests/meta/*) continue ;;
    e2e/*.ts | web/tests-runtime/*.ts) forms='(^|[^A-Za-z])retries([^A-Za-z]|$)' ok=retry_ok ;;
    .github/*.yml) forms="(^|[^a-z0-9-])($SUITES|once-more)\\.sh|--retries[= ][\"1-9\$]|uses: .*retry" ok=suite_ok ;;
    scripts/*.sh | *package.json) forms='--retries[= ]["1-9$]|once-more\.sh|(^|[^a-z0-9-])([a-z0-9-]+\.sh).*(\|\||;) *(do +)?[^ ]*\2' ok=false ;;
    *) continue ;;
  esac
  while IFS=: read -r n line; do
    [[ "$line" =~ ^[[:space:]]*(#|//|\*) ]] || "$ok" "$f" "$line" || refuse "a retry, or a way to one" "$f:$n" "$line"
  done < <(grep -nE -- "$forms" "$f")
  [[ "$f" == .github/*.yml ]] || continue
  # And once a job.
  while IFS= read -r twice; do refuse "a suite started twice in one job" "$f" "$twice"; done < <(
    awk '/^  [a-z0-9-]+:$/ { job = $1 } /^        run: .*scripts\// { for (i = 1; i <= NF; i++) if ($i ~ /^\.\/scripts\// && $i !~ /once-more/) print job " " $i }' "$f" |
      grep -E "/($SUITES)\\.sh$" | sort | uniq -d)
done <<<"$files"

# Each job of a workflow that hands a suite the switch says where its records
# go, and uploads them.
while IFS= read -r f; do
  [[ "$f" == .github/workflows/*.yml ]] && [ -f "$f" ] || continue
  awk -v f="$f" -v name="$NAME" '
    function told() {
      if (given && given != out) { print f ": job " job ": a step has " name " and no LEM_RETRIED_OUT beside it: a pass on retry there would have no record" > "/dev/stderr"; bad = 1 }
      if (given && !(up && path)) { print f ": job " job ": it takes a pass on retry and uploads no record of it: add the retried-tests-* (or flake-watch-traces-*) upload of ${{ runner.temp }}/retried" > "/dev/stderr"; bad = 1 }
      if (given && loose) { print f ": job " job ": it takes a pass on retry and goes on after a failure (continue-on-error)" > "/dev/stderr"; bad = 1 }
      given = out = up = path = loose = 0
    }
    /^  [a-z0-9-]+:$/ { told(); job = $1 }
    /^      - / { step = 0 }
    $0 ~ "^          " name ": " { step = 1 }
    /^          LEM_RETRIED_OUT: \$\{\{ runner\.temp \}\}\/retried$/ && step { out++ }
    step && /scripts\// && !/^ +(- )?name: / && !/^ *#/ { given++ }
    /^    continue-on-error: |^        continue-on-error: / { loose = 1 }
    /^          name: (retried-tests|flake-watch-traces)-/ { up = 1 }
    /^ +(path: )?\$\{\{ runner\.temp \}\}\/retried$/ { path = 1 }
    END { told(); exit bad }' "$f" || bad=1
done <<<"$files"
[ "$bad" = 0 ] && echo "check-retried-pass: $NAME is passed through unchanged and set by no file, no test has a second retry, and every pass on one is recorded."
exit "$bad"
