#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The Go failures of a night's repeated runs of scripts/go-test.sh, as one
# Markdown table, its cells in code spans since a log can hold anything: a row for each test of a package in a pass, with the number of
# rounds it failed in.
#
#   scripts/go-flake-report.sh --rounds <n> --passes <n> --result <job result> <dir>
#
# <dir> holds flake-watch-go-<pass>-<round>/log.txt, the output of a run, and
# beside it exit.txt, its status, which a run stopped before its end lacks.
#
# Exits 1 if anything failed, was stopped or left no log, or the result is not
# success; 0 if none; 2 if it cannot read what it is given.

set -euo pipefail
shopt -s inherit_errexit

rounds="" passes="" result=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --rounds) rounds="${2:?}"; shift 2 ;;
    --passes) passes="${2:?}"; shift 2 ;;
    --result) result="${2:?}"; shift 2 ;;
    -*) echo "go-flake-report: unknown option $1 (--rounds, --passes, --result)" >&2; exit 2 ;;
    *) break ;;
  esac
done
[[ "$rounds" =~ ^[1-9][0-9]*$ && "$passes" =~ ^[1-9][0-9]*$ ]] && [ -n "$result" ] ||
  { echo "go-flake-report: --rounds, --passes and --result are needed" >&2; exit 2; }
[ "$#" = 1 ] && [ -d "$1" ] || { echo "go-flake-report: name the directory of runs" >&2; exit 2; }

# "test<tab>package" for each failure of a log. A test's name comes before the
# line of its package. A package can fail with no test named: a limit passed
# names the tests that were running, a panic outside a test or a build error
# names none.
# shellcheck disable=SC2016
failures='
# From here on a name is a cell of the table: no backquote, which would end its
# code span, and no control character.
function clean(s) { gsub(/[`[:cntrl:]]/, "", s); return substr(s, 1, 200) }
function add(n) { n = clean(n); if (n != "" && !(n in seen)) { seen[n] = 1; names[++k] = n } }
function clear() { split("", seen); split("", names); k = 0; running = 0 }
{ sub(/\r$/, "") }
/^--- FAIL: / { add($3); running = 0; next }
/^[ \t]*running tests:$/ { running = 1; next }
running && /^[ \t]+[^ \t]+ \([^)]*\)$/ { n = $1; sub(/\/.*/, "", n); add(n " (running at the time limit)"); next }
{ running = 0 }
/^ok[ \t]+[^ \t]+\t/ { clear(); next }
/^FAIL\t/ {
  split($0, f, "\t"); p = f[2]; why = "no test named"
  if (match(p, / \[[a-z ]+\]$/)) { why = substr(p, RSTART + 2, RLENGTH - 3); p = substr(p, 1, RSTART - 1) }
  p = clean(p)
  if (k == 0) print "(" why ")\t" p
  for (i = 1; i <= k; i++) print names[i] "\t" p
  clear()
}
# A log cut off before the line of the package.
END { for (i = 1; i <= k; i++) print names[i] "\t(unknown)" }
'
rows="" logs=0
while IFS= read -r -d '' log; do
  run="$(basename "$(dirname "$log")")"
  [[ "$run" =~ ^flake-watch-go-([a-z0-9]+)-([0-9]+)$ ]] || { echo "go-flake-report: $log is not under a run's name" >&2; exit 2; }
  pass="${BASH_REMATCH[1]}"
  logs=$((logs + 1))
  found="$(awk "$failures" "$log" | sort -u)"
  status="$(cat "$(dirname "$log")/exit.txt" 2>/dev/null || true)"
  if [ -z "$status" ]; then
    found+="${found:+$'\n'}(the run was stopped before its end)"$'\t'"-"
  elif [ "$status" != 0 ] && [ -z "$found" ]; then
    found="(the run failed and named no package: see its log)"$'\t'"-"
  fi
  [ -z "$found" ] || rows+="$(awk -v p="$pass" '{ print p "\t" $0 }' <<<"$found")"$'\n'
done < <(find "$1" -name log.txt -type f -print0 | sort -z)

want=$((rounds * passes))
echo "### Go failures: $passes passes of the tests, $rounds rounds of each"
echo
if [ -z "$rows" ]; then
  echo "None in the logs."
else
  echo "| test | package | pass | failed rounds of $rounds |"
  echo "| --- | --- | --- | --- |"
  printf '%s' "$rows" | sort | uniq -c | sort -k1,1nr -k2 |
    sed -E 's/\|/\\|/g; s/^ *([0-9]+) ([^\t]*)\t([^\t]*)\t(.*)$/| `\3` | `\4` | `\2` | \1 |/'
fi
if [ "$logs" != "$want" ]; then
  echo
  echo "**$logs of $want runs left a log**: what the others failed is not in the table."
fi
if [ "$result" != success ]; then
  echo
  echo "The jobs ended: $result."
fi
[ -z "$rows" ] && [ "$logs" = "$want" ] && [ "$result" = success ]
