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
# Burn-in: the runtime specs a change adds or edits, alone, each test run many
# times with no retry, on the harness the gate runs them on
# (scripts/runtime-e2e.sh, every engine). The merge queue fails a run on any
# test that passed only on its retry, so one flaky test throws out the whole
# group it is in; a new or edited test that fails one run in ten is caught
# here, on its own pull request, instead. gate.yml's burn-in job
# (burn-in.yml) and scripts/gate.sh both call this script.
#
#   scripts/burn-in.sh --plan [<base> <head> | --files <file>]
#       What to run, as GitHub's output lines: specs= (space-separated,
#       specs/<name>.spec.ts; empty when there is nothing to repeat),
#       repeat=, jobs= (the machines an engine gets) and matrix= (JSON, one
#       entry an engine and shard). The changed paths as scripts/ci-paths.sh
#       reads them (default: this checkout against origin/main); a spec
#       counts only if it is in the tree. No spec: exit 3.
#   scripts/burn-in.sh --code-changed <old> <new>
#       Exit 0 when the two files differ once comments and blank lines are
#       gone, 1 when they do not.
#   scripts/burn-in.sh [--project <engine>] [--shard <i>/<n>] [--repeat <n>] <spec>...
#       Run them: every test <n> times (default 10), with no retry, on that
#       engine (default: chromium, webkit and firefox in turn), split between
#       two Playwright runners (RT_SPLIT=2) and, with --shard, Playwright's
#       shard i of n by test (--fully-parallel), so the runs of one spec
#       spread over CI's machines. Every spec on every engine
#       (RT_ALL_ENGINES=1): the merge queue runs them all there too.
#
# The size (--plan): from the tests the specs hold at 8 s each (the runtime
# suite's mean on WebKit, its slowest engine, is about 6 s, plus the page
# set-up between tests), as many machines an engine as keep each to three
# minutes of tests on its two runners, up to six. Ten repeats; a change to
# so many specs that ten would not fit repeats each fewer times, never
# fewer than three.
# A sweep (more than 15 changed specs; a feature touches at most about 14,
# a mechanical edit 30 to all 52) is not new tests: with a base to compare
# against, it repeats only the specs whose code changed, not just their
# comments or blank lines.
# Output: web/tests-runtime/burn-in-out/<engine>/ (or $BURN_IN_OUT/<engine>),
# runtime-e2e.sh's output for each engine.
# ---------------------------------------------------------------------------

set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# The same specs as scripts/ci-paths.sh's burn_in.
SPEC_RE='^web/tests-runtime/tests/specs/.+\.spec\.ts$'
SPECS_DIR=web/tests-runtime/tests/specs
ENGINES="chromium webkit firefox"
SECS_PER_TEST=8
# Seconds of tests a machine holds (two runners of three minutes), the
# machines an engine may have, the repeats, and the most specs a change
# repeats whatever it did to them.
JOB_SECS=360
MAX_JOBS=6
REPEAT=10
MIN_REPEAT=3
SWEEP=15

# A TypeScript file without its comments and blank lines, or exit 1 where
# it cannot be read so (an unterminated string, template, regex or comment).
# Strings, template literals (with their ${} code) and regex literals are
# kept whole; a slash is a regex after an operator or a keyword, a division
# after an operand.
STRIP='
function flush(raw,   t) {
  t = ln
  if (!raw) sub(/[ \t\r]+$/, "", t)
  if (!lnraw) sub(/^[ \t]+/, "", t)
  if (t != "" || raw) print t
  ln = ""; lnraw = raw
}
function tok(c) {
  ln = ln c
  if (c ~ /[A-Za-z0-9_$]/) { word = (last ~ /[A-Za-z0-9_$]/) ? word c : c; last = c }
  else if (c !~ /[ \t]/) { word = ""; last = c }
}
{ src = src $0 "\n" }
END {
  split("return typeof instanceof in of new delete void throw case do else yield await", w, " ")
  for (x in w) kw[w[x]] = 1
  n = length(src); i = 1; k = 1; m[1] = "c"; b[1] = 0
  while (i <= n) {
    c = substr(src, i, 1); d = substr(src, i + 1, 1)
    if (m[k] == "t") {
      if (c == "\\") { ln = ln c; i++; c = d; if (c == "\n") flush(1); else ln = ln c; i++ }
      else if (c == "`") { ln = ln c; last = "x"; word = ""; k--; i++ }
      else if (c == "$" && d == "{") { ln = ln "${"; k++; m[k] = "c"; b[k] = 0; last = "{"; word = ""; i += 2 }
      else if (c == "\n") { flush(1); i++ }
      else { ln = ln c; i++ }
      continue
    }
    if (c == "\n") { flush(0); i++ }
    else if (c == "/" && d == "/") { while (i <= n && substr(src, i, 1) != "\n") i++ }
    else if (c == "/" && d == "*") {
      j = index(substr(src, i + 2), "*/"); if (!j) exit 1
      i += j + 3; ln = ln " "
    }
    else if (c == "\"" || c == "\047") {
      q = c; ln = ln c; i++
      for (;;) {
        if (i > n) exit 1
        c = substr(src, i, 1); i++
        if (c == "\n") exit 1
        ln = ln c
        if (c == "\\") { c = substr(src, i, 1); i++; if (c == "\n") flush(1); else ln = ln c }
        else if (c == q) break
      }
      last = "x"; word = ""
    }
    else if (c == "`") { tok(c); k++; m[k] = "t"; i++ }
    else if (c == "/" && (last !~ /[]A-Za-z0-9_$)}]/ || (word in kw))) {
      ln = ln c; i++; cls = 0
      for (;;) {
        if (i > n) exit 1
        c = substr(src, i, 1); i++
        if (c == "\n") exit 1
        ln = ln c
        if (c == "\\") { c = substr(src, i, 1); i++; if (c == "\n") exit 1; ln = ln c }
        else if (c == "[") cls = 1
        else if (c == "]") cls = 0
        else if (c == "/" && !cls) break
      }
      last = "x"; word = ""
    }
    else if (c == "}" && k > 1 && b[k] == 0) { tok(c); k--; i++ }
    else {
      if (c == "{") b[k]++; else if (c == "}") b[k]--
      tok(c); i++
    }
  }
  if (k != 1) exit 1
  if (ln != "") flush(0)
}'
# Exit 0 when the code of the two files differs, or either cannot be read.
code_differs() {
  local a b
  a="$(awk "$STRIP" "$1")" && b="$(awk "$STRIP" "$2")" || return 0
  [ "$a" != "$b" ]
}

if [ "${1:-}" = --code-changed ]; then
  [ $# = 3 ] && [ -f "$2" ] && [ -f "$3" ] || { echo "burn-in: --code-changed <old> <new>" >&2; exit 2; }
  code_differs "$2" "$3"
  exit
fi

if [ "${1:-}" = --plan ]; then
  shift
  base="" head=""
  if [ "${1:-}" = --files ]; then
    files="$(cat "$2")"
  elif [ $# -ge 2 ]; then
    base="$1" head="$2"
    files="$(git diff --name-only --no-renames "$1" "$2")"
  else
    base="$(git merge-base origin/main HEAD)"
    files="$(
      git diff --name-only --no-renames "$base"
      git ls-files --others --exclude-standard
    )"
  fi
  changed=()
  while IFS= read -r f; do
    [[ $f =~ $SPEC_RE ]] && [ -f "$f" ] && changed+=("$f")
  done < <(sort -u <<<"$files")
  if [ "${#changed[@]}" = 0 ]; then
    echo "burn-in: no changed spec in the tree" >&2
    exit 3
  fi
  specs=() tests=0 old="$(mktemp)" new="$(mktemp)"
  for f in "${changed[@]}"; do
    if [ "${#changed[@]}" -gt "$SWEEP" ] && [ -n "$base" ] && git show "$base:$f" >"$old" 2>/dev/null; then
      if [ -n "$head" ]; then git show "$head:$f" >"$new"; else cp "$f" "$new"; fi
      code_differs "$old" "$new" || { echo "burn-in: $f: comments only, not repeated" >&2; continue; }
    fi
    specs+=("specs/${f#"$SPECS_DIR"/}")
    # A test defined in a loop counts once: the floor of one a spec keeps
    # the estimate from reaching nothing.
    n="$(grep -cE '^[[:space:]]*test(\.(only|fixme|skip|fail|slow))?\(' "$f" || true)"
    tests=$((tests + (n > 0 ? n : 1)))
  done
  rm -f "$old" "$new"
  repeat=$REPEAT jobs=0
  if [ "$tests" -gt 0 ]; then
    per=$((tests * SECS_PER_TEST))
    repeat=$((MAX_JOBS * JOB_SECS / per))
    [ "$repeat" -le "$REPEAT" ] || repeat=$REPEAT
    [ "$repeat" -ge "$MIN_REPEAT" ] || repeat=$MIN_REPEAT
    jobs=$(((per * repeat + JOB_SECS - 1) / JOB_SECS))
    [ "$jobs" -le "$MAX_JOBS" ] || jobs=$MAX_JOBS
  else
    echo "burn-in: the changed specs' code is unchanged: nothing to repeat" >&2
  fi
  matrix=""
  for e in $ENGINES; do
    for ((i = 1; i <= jobs; i++)); do matrix+="${matrix:+,}{\"engine\":\"$e\",\"shard\":$i}"; done
  done
  echo "specs=${specs[*]}"
  echo "repeat=$repeat"
  echo "jobs=$jobs"
  echo "matrix={\"include\":[$matrix]}"
  exit 0
fi

engines="$ENGINES" shard="" repeat="$REPEAT"
specs=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --project) engines="${2:?}"; shift 2 ;;
    --shard) shard="${2:?}"; shift 2 ;;
    --repeat) repeat="${2:?}"; shift 2 ;;
    -*) echo "burn-in: unknown option $1 (--project, --shard, --repeat)" >&2; exit 2 ;;
    *) specs+=("$1"); shift ;;
  esac
done
for e in $engines; do
  case " $ENGINES " in *" $e "*) ;; *) echo "burn-in: --project is one of $ENGINES, not $e" >&2; exit 2 ;; esac
done
[[ "$repeat" =~ ^[1-9][0-9]*$ ]] || { echo "burn-in: --repeat is a count, not $repeat" >&2; exit 2; }
[ -z "$shard" ] || [[ "$shard" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]] || { echo "burn-in: --shard is <i>/<n>, not $shard" >&2; exit 2; }
[ "${#specs[@]}" -gt 0 ] || { echo "burn-in: name the specs (specs/<name>.spec.ts)" >&2; exit 2; }
# Each a spec file in the tree, named as Playwright's filter: a filter
# naming nothing would let the run pass on the specs it did find.
for i in "${!specs[@]}"; do
  s="${specs[$i]#web/tests-runtime/tests/}"
  [[ "$s" =~ ^specs/[A-Za-z0-9._/-]+\.spec\.ts$ ]] && [ -f "web/tests-runtime/tests/$s" ] ||
    { echo "burn-in: no spec ${specs[$i]} in $SPECS_DIR" >&2; exit 2; }
  specs[i]="$s"
done

OUT="${BURN_IN_OUT:-$REPO_ROOT/web/tests-runtime/burn-in-out}"
rc=0
for e in $engines; do
  printf '==> burn-in: %s x%s on %s%s\n' "${specs[*]}" "$repeat" "$e" "${shard:+, shard $shard}"
  # No retry: a test that fails once here fails the run. Locally CI is
  # unset and the config retries nothing anyway.
  if RT_ALL_ENGINES=1 RT_PROJECT="$e" RT_SHARD="$shard" RT_SPLIT=2 RT_OUT="$OUT/$e" \
    scripts/runtime-e2e.sh --repeat-each="$repeat" --retries=0 --fully-parallel "${specs[@]}"; then
    echo "==> burn-in on $e: every run passed"
  else
    echo "==> burn-in on $e: FAILED (output: $OUT/$e)" >&2
    rc=1
  fi
done
exit "$rc"
