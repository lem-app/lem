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

# One retry, and no way to ask for another: Playwright's by its two configs, Go's
# and the harness sections' inside their own scripts. In a test's or a config's
# file any mention of retries is one.
SUITES='(go|harness|bundle|installer|release)-test|e2e|runtime-e2e'
retry_ok() { # path, line
  case "$1" in
    e2e/tests/playwright.config.ts | web/tests-runtime/tests/playwright.config.ts) [ "$2" = '  retries: process.env.CI ? 1 : 0,' ] ;;
    *.ts) [ "$2" = '  retries: 0,' ] ;;
    # What it may be told, by name, and the quarantined tests' run, which has none.
    web/tests-runtime/tests/lib/deal.mjs) [[ "${2/--retries=0/}" != *retries* || "$2" == *'part(runs, entries, args.every((a) => /^--(config=.*|project=.*|fully-parallel|repeat-each=.*|retries=.*)$/.test(a)));' ]] ;;
    *) return 1 ;;
  esac
}
# A workflow starts a suite as a step's one plain command: in a shell that does
# more, it could start it again. Some actions do only that, whatever their
# names, so those it may use are named here.
suite_ok() { # path, line
  local plain='^        run: ([A-Z_]+=[a-z0-9]+ )?\./scripts/('"$SUITES"')\.sh( [a-zA-Z0-9"$/._ -]+)?$'
  local uses='^ +(- )?uses: ((actions/(checkout|download-artifact|setup-go|setup-node|upload-artifact)|pnpm/action-setup)@[0-9a-f]{40}( #.*)?|\./\.github/workflows/[a-z0-9-]+\.yml)$'
  # The nightly watch reads the log of its one run, and no merge waits for it.
  [ "$1$2" != '.github/workflows/flake-watch.yml          ./scripts/go-test.sh -timeout 15m 2>&1 | tee "$DEST/log.txt" || rc=$?' ] || return 0
  [[ "$2" =~ ^\ +(-\ )?(name|description):\  ]] || [[ "$2" =~ $plain ]] || [[ "$2" =~ $uses ]]
}
# The lines that name a suite in a loop, or as another line of their script does,
# and start another run, not the same one again: other lanes, engines or tests.
OTHER_RUNS="$(cat <<'LINES'
scripts/burn-in.sh:scripts/runtime-e2e.sh --repeat-each="$repeat" --retries=0 --fully-parallel "${specs[@]}"; then
scripts/e2e-teardown-test.sh:bash scripts/e2e.sh >"$OUT/$sig.log" 2>&1 &
scripts/e2e.sh:LEM_CORES_RUN="$LEM_RUN" bash "$REPO_ROOT/scripts/e2e.sh" "$@" >"$OUT/$name.log" 2>&1 &
scripts/gate.sh:{ [ "$RACE" != cp ] || LEM_GO_TEST_RACE=cp scripts/go-test.sh; }
scripts/gate.sh:E2E_IMAGES_FILE="$LOGS/e2e.images" E2E_LANES="$lanes" E2E_OUT="$LOGS/e2e-cp-out" scripts/e2e.sh ;;
scripts/vt-fuzz.sh:snapshot) exec scripts/go-test.sh -run '^$' -fuzz '^FuzzSnapshot$' -fuzztime "${2:-10m}" -timeout 0 "$PKG" ;;
scripts/vt-fuzz.sh:xterm) exec scripts/go-test.sh -run '^TestCutsOfRandomOutput$' -v -timeout 0 "$PKG" -splitfuzz "${2:-20000}" ;;
LINES
)"
again_in() { # path: "LINE:TEXT" of each line of a script that may start a suite again
  OTHER_RUNS="$OTHER_RUNS" SUITES="$SUITES" awk -v f="$1" '
    BEGIN { n = split(ENVIRON["OTHER_RUNS"], l, "\n"); for (i = 1; i <= n; i++) other[l[i]] = 1; suite = "(^|[^a-z0-9-])(" ENVIRON["SUITES"] ")[.]sh" }
    {
      s = $0
      sub(/^[ \t]+/, "", s)
      if (s ~ /^#/ || ((f ":" s) in other)) s = ""
      gsub(/(echo|refuse) "[^"]*"|_HINT='\''[^'\'']*'\''/, "", s)
      sub(/ # .*/, "", s)
      t = $0
      opened = 0
      while (match(t, /(^|[;&|({!]|do|then|else)[ \t]*(for|while|until)[ \t]+[^( \t]/)) { opened++; t = substr(t, RSTART + RLENGTH) }
      depth += opened
      while (match(s, suite)) {
        name = substr(s, RSTART, RLENGTH)
        sub(/^[^a-z]/, "", name)
        if (depth > 0 || seen[name]++) { print NR ":" $0; break }
        s = substr(s, RSTART + RLENGTH)
      }
      t = $0
      while (match(t, /(^|[; \t])done([^a-zA-Z0-9_=-]|$)/)) { if (depth > 0) depth--; t = substr(t, RSTART + RLENGTH) }
    }' "$1"
}
refuse() { # what, path:line, line
  echo "$2: $1: a test runs once more at most, by its suite's own rule (scripts/check-retried-pass.sh): $3" >&2
  bad=1
}
while IFS= read -r f; do
  [ -f "$f" ] || continue
  case "$f" in
    scripts/test/* | scripts/check-retried-pass.sh | web/tests-runtime/tests/meta/*) continue ;;
    e2e/*.[tj]s | e2e/*.mjs | web/tests-runtime/*.[tj]s | web/tests-runtime/*.mjs) forms='(^|[^A-Za-z])retries([^A-Za-z]|$)' ok=retry_ok ;;
    .github/*.yml | .github/*.yaml) forms="(^|[^a-z0-9-])($SUITES)\\.sh|--retries[= ][\"1-9\$]|(^|[^A-Za-z_-])uses[\"']? *:" ok=suite_ok ;;
    scripts/*.sh | *package.json | Makefile | */Makefile | *.mk) forms='--retries[= ]["1-9$]' ok=false ;;
    *) continue ;;
  esac
  while IFS=: read -r n line; do
    [[ "$line" =~ ^[[:space:]]*(#|//|\*) ]] || "$ok" "$f" "$line" || refuse "a retry, or a way to one" "$f:$n" "$line"
  done < <(grep -nE -- "$forms" "$f")
  if [ "$ok" = false ] && grep -qE "($SUITES)\.sh" "$f"; then
    while IFS=: read -r n line; do refuse "a suite named in a loop, or a second time" "$f:$n" "$line"; done < <(again_in "$f")
  fi
  [ "$ok" = suite_ok ] || continue
  # And once a job.
  while IFS= read -r twice; do refuse "a suite started twice in one job" "$f" "$twice"; done < <(
    awk '/^  [a-z0-9-]+:$/ { job = $1 } /^        run: .*scripts\// { for (i = 1; i <= NF; i++) if ($i ~ /^\.\/scripts\//) print job " " $i }' "$f" |
      grep -E "/($SUITES)\\.sh$" | sort | uniq -d)
done <<<"$files"

# Each job of a workflow that hands a suite the switch says where its records
# go, and uploads them.
while IFS= read -r f; do
  [[ "$f" == .github/workflows/*.y*ml ]] && [ -f "$f" ] || continue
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
[ "$bad" = 0 ] && echo "check-retried-pass: $NAME is passed through unchanged and set by no file; no Playwright config or spec sets retries but the two; no workflow, script or Makefile names a suite's script twice or in a loop, and no workflow uses an action but those named here; and each job that takes a pass on retry uploads its record."
exit "$bad"
