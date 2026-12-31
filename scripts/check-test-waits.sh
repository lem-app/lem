#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A test that waits a fixed time, or asserts on elapsed wall time, passes on
# a quiet machine and fails on a loaded runner. This refuses NEW lines of that
# kind, in the lines a change adds; existing ones are left to be fixed on
# their own. The rules mirror maintained lints that cannot run here without a
# toolchain this repository does not carry: eslint-plugin-playwright's
# no-wait-for-timeout, Mozilla's no-arbitrary-setTimeout, and forbidigo's
# ^time\.Sleep$ on test files.
#
#   wait-for-timeout  page.waitForTimeout( in web/tests-runtime/ and e2e/ code
#   timer-sleep       setTimeout(resolve, N) or sleep(N) in their tests/ trees,
#                     and in the dashboard's tests and test-*.ts helpers
#   go-sleep          time.Sleep( in a _test.go file
#   sh-elapsed        a shell test comparing $SECONDS, $EPOCHREALTIME or date +%s
#
# Waiting in a loop that polls for a condition is what to do instead, and
# passes: the line is the loop's own condition, or its enclosing block, up to
# its function, is a while/until or a for that is not over a list (Go's
# range, JavaScript's of/in). A zero delay is no wait. Anything else that
# must wait says why on the line or the line before:
#   // wait-ok: <reason>       (# wait-ok: <reason> in shell)
#
#   scripts/check-test-waits.sh        the lines added since the merge base with origin/$GITHUB_BASE_REF, else origin/main
#   scripts/check-test-waits.sh REV    the lines added since REV
#   scripts/check-test-waits.sh --all  every line of the tracked files (the count of what exists)
#
# Exits 0, or 1 listing each line.

set -euo pipefail
export LC_ALL=C

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

all=0
if [ "${1:-}" = --all ]; then
  all=1
elif [ $# -gt 0 ]; then
  base="$(git rev-parse --verify --quiet "$1^{commit}")" || { echo "check-test-waits: no such revision: $1" >&2; exit 2; }
else
  base_ref="origin/${GITHUB_BASE_REF:-main}"
  base="$(git merge-base HEAD "$base_ref" 2>/dev/null)" || {
    echo "check-test-waits: no merge base with $base_ref (fetch it, with history: fetch-depth 0 in CI)" >&2
    exit 2
  }
fi

# The rule for a path, or nothing.
rule_of() {
  case "$1" in
    */node_modules/*) ;;
    *_test.go) echo go ;;
    web/tests-runtime/tests/*.ts | web/tests-runtime/tests/*.js | web/tests-runtime/tests/*.mjs | \
      e2e/tests/*.ts | e2e/tests/*.js | e2e/tests/*.mjs | \
      web/dashboard/src/*.test.ts | web/dashboard/src/*.test.tsx | web/dashboard/src/test-*.ts | web/dashboard/src/test-*.tsx | \
      web/design-system/test/*.ts | web/design-system/test/*.tsx) echo js-tests ;;
    web/tests-runtime/*.ts | web/tests-runtime/*.js | web/tests-runtime/*.mjs | \
      e2e/*.ts | e2e/*.js | e2e/*.mjs) echo js ;;
    scripts/test/*.sh | scripts/*-test.sh | e2e/*.sh) echo sh ;;
  esac
}

# Prints "path:line: rule: text" for each refused line of FILE among LINES
# (comma separated line numbers, or "all").
read -r -d '' SCAN_AWK <<'EOF' || true
function indent(s) { match(s, /^[ \t]*/); return RLENGTH }
function poll(s) {
  if (s ~ /^[ \t]*(\}[ \t]*)?(while|until)([ \t(]|$)/) return 1
  if (s ~ /^[ \t]*do([ \t{]|$)/) return 1
  if (s ~ /^[ \t]*for([ \t(]|$)/) return s !~ /[ \t]range[ \t]/ && s !~ /[ \t](of|in)[ \t]/
  return 0
}
function fn(s) { return s ~ /(^|[^A-Za-z0-9_])func[ (]|function[ (]|=>[ \t]*\{|^[ \t]*[A-Za-z_][A-Za-z0-9_]*\(\)[ \t]*\{/ }
function allowed(i,   k) {
  if (line[i] ~ /wait-ok:[ \t]*[^ \t]/ || (i > 1 && line[i - 1] ~ /wait-ok:[ \t]*[^ \t]/)) return 1
  # The loop's own condition: while [ "$SECONDS" -lt "$end" ] polls.
  if (poll(line[i])) return 1
  # No delay is no wait: setTimeout(f, 0), sleep(0).
  if (line[i] ~ /(setTimeout\([^,]*,|[Ss]leep\(|waitForTimeout\()[ \t]*0[ \t]*\)/) return 1
  for (k = depth[i]; k >= 1; k--) {
    if (poll(stext[i, k])) return 1
    if (fn(stext[i, k])) return 0
  }
  return 0
}
BEGIN {
  if (LINES != "all") { n = split(LINES, a, ","); for (k = 1; k <= n; k++) want[a[k]] = 1 }
}
{
  line[NR] = $0
  if ($0 ~ /^[ \t]*$/) next
  d = indent($0)
  while (sp > 0 && sind[sp] >= d) sp--
  depth[NR] = sp
  for (k = 1; k <= sp; k++) stext[NR, k] = sline[k]
  sp++; sind[sp] = d; sline[sp] = $0
  if (LINES != "all" && !(NR in want)) next
  r = ""
  if (RULE == "js" || RULE == "js-tests") {
    if ($0 ~ /waitForTimeout\(/) r = "wait-for-timeout"
    else if (RULE == "js-tests" && ($0 ~ /(^|[^.A-Za-z0-9_$])setTimeout\([ \t]*[A-Za-z_$][A-Za-z0-9_$]*[ \t]*,/ || $0 ~ /(^|[^.A-Za-z0-9_$])sleep\([ \t]*[0-9][0-9_]*[ \t]*\)/)) r = "timer-sleep"
  } else if (RULE == "go") {
    if ($0 ~ /time\.Sleep\(/) r = "go-sleep"
  } else if (RULE == "sh") {
    if ($0 ~ /(^|[^A-Za-z0-9_])(SECONDS|EPOCHREALTIME)([^A-Za-z0-9_]|$)|date \+%s/ && $0 ~ /[ \t]-(lt|le|gt|ge)[ \t]|\(\([^)]*[<>]/) r = "sh-elapsed"
  }
  if (r != "" && !allowed(NR)) { sub(/^[ \t]+/, "", $0); printf "%s:%d: %s: %s\n", FILE, NR, r, substr($0, 1, 160) }
}
EOF

scan() { # FILE LINES
  local rule
  rule="$(rule_of "$1")"
  [ -n "$rule" ] && [ -f "$1" ] || return 0
  awk -v FILE="$1" -v RULE="$rule" -v LINES="$2" "$SCAN_AWK" "$1"
}

out=""
if [ "$all" = 1 ]; then
  while IFS= read -r f; do out+="$(scan "$f" all)"$'\n'; done < <(git ls-files)
else
  # The added lines' numbers in the working tree, file by file.
  while IFS=$'\t' read -r f lines; do
    out+="$(scan "$f" "$lines")"$'\n'
  done < <(git diff -U0 --no-color --no-renames --no-ext-diff "$base" -- |
    awk '/^\+\+\+ / { f = substr($0, 7); if ($0 == "+++ /dev/null") f = ""; next }
      /^@@ / { if (f == "") next; split($3, h, ","); s = substr(h[1], 2) + 0; c = (h[2] == "" ? 1 : h[2] + 0)
        for (k = 0; k < c; k++) L[f] = L[f] (L[f] == "" ? "" : ",") (s + k) }
      END { for (f in L) print f "\t" L[f] }')
fi
out="$(grep . <<<"$out" || true)"

if [ "$all" = 1 ]; then
  [ -z "$out" ] || printf '%s\n' "$out"
  for r in wait-for-timeout timer-sleep go-sleep sh-elapsed; do
    printf 'check-test-waits: %s: %s\n' "$r" "$(grep -c ": $r: " <<<"$out" || true)"
  done
  exit 0
fi
if [ -n "$out" ]; then
  printf '%s\n' "$out" >&2
  echo "check-test-waits: a fixed wait or a wall-clock assertion in a test fails on a loaded runner: wait for the condition itself (Playwright's expect/expect.poll, vi.waitFor, a polling loop with a deadline, a channel or event; in the dashboard, holdStill() and quiet() of test-still.ts for what must not happen), or say why it must wait with a wait-ok: <reason> comment on the line or the one before" >&2
  [ -z "${GITHUB_ACTIONS:-}" ] || echo "::error title=Test waits::a fixed wait in a test (scripts/check-test-waits.sh)"
  exit 1
fi
echo "check-test-waits: no new fixed wait in a test"
