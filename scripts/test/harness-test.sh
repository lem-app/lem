#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Tests of the harness scripts' guards. CONTAINER ONLY: it plants dangerous
# values (HOME, /, .., a symlink to HOME) and runs e2e-clean.sh for real
# against a fake `docker`. Run it through scripts/harness-test.sh.
#
# A new guard goes in a NEW numbered file under harness/, never appended to
# an existing one, so pull requests adding guards do not conflict.
#
#   scripts/test/harness-test.sh [PATTERN...]   runs the sections whose file name contains any PATTERN
#   scripts/test/harness-test.sh --part I/N     runs the I-th of N shares of them all
#   scripts/test/harness-test.sh --parts N      prints the shares, "I SECTION" a line
#
# A section that uses another's helpers names it in its head: `# needs: 16-`.
# That one is loaded first with its checks off, wherever the section runs.

set -uo pipefail

HARNESS="$(cd "$(dirname "$0")" && pwd)/harness"

# Measured seconds of each section on CI's runner, to deal the parts by; one
# not listed counts 3.
SECONDS_OF="20-staging=130 38-candidate-green=119 16-ci-reuse=109 73-quarantine=104 77-flake-issues=76 55-suite-results=60 64-cores=51 61-queue-reviewed=45 54-host-limit=45 28-retried-pass=40 29-suite-verdicts=30 62-clean-ups=28 13-ci-paths=26 75-full-run=24 23-subnet-reservations=20 60-queue-again=19 76-one-retry=18 49-undone-work=16 48-main-only=16 30-deps-images=12 47-check-pr-diff=11 59-harness-parts=10 43-pr-events=10 32-check-docs=8 75-quarantine-stable=8 45-queue-rules=8 78-suite-exits=7 33-check-doc-refs=6 27-go-test-loop=6 39-full-yml=6 63-prose-into-checks=6 72-lost-status=6 36-go-test-bounds=6 17-gate-yml=6 44-pipeline-guard=6 40-security-first=30"

# parts N: each section in exactly one, the longest first to the lightest part.
parts() {
  local f n w
  for f in "$HARNESS"/[0-9][0-9]-*.sh; do
    n="$(basename "$f" .sh)" w=3
    [[ " $SECONDS_OF " != *" $n="* ]] || { w="${SECONDS_OF##*"$n="}"; w="${w%% *}"; }
    echo "$w $n"
  done | sort -k1,1nr -k2,2 | awk -v n="$1" '{m = 1; for (i = 2; i <= n; i++) if (t[i] < t[m]) m = i; t[m] += $1; print m, $2}'
}
if [ "${1:-}" = --parts ]; then
  [[ "${2:-}" =~ ^[1-9][0-9]?$ ]] || { echo "harness-test: --parts N" >&2; exit 2; }
  parts "$2"
  exit
fi

if [ "${LEM_HARNESS_TEST_CONTAINER:-}" != 1 ] || [ ! -f /.dockerenv ] || [ "$(id -u)" = 0 ]; then
  echo "harness-test: runs only in its container, as a non-root user (scripts/harness-test.sh)" >&2
  exit 2
fi

if [ "${1:-}" = --part ]; then
  [[ "${2:-}" =~ ^([1-9][0-9]?)/([1-9][0-9]?)$ ]] && [ "${BASH_REMATCH[1]}" -le "${BASH_REMATCH[2]}" ] || { echo "harness-test: --part I/N" >&2; exit 2; }
  mapfile -t patterns < <(parts "${BASH_REMATCH[2]}" | sed -n "s/^${BASH_REMATCH[1]} //p")
  [ "${#patterns[@]}" -gt 0 ] || { echo "harness-test: part $2 is empty" >&2; exit 2; }
else
  patterns=("${@:-}")
fi
# A helper no section loaded would make every `not helper` pass: a command that
# is not there is written down, and fails the run at its end.
HT_NOW=lib
HT_FAILED="" HT_SUMS=""
HT_MISSING="$(mktemp)"
command_not_found_handle() {
  echo "$HT_NOW: no such command: $1" | tee -a "$HT_MISSING" >&2
  return 127
}
# shellcheck source=harness/lib.sh
. "$HARNESS/lib.sh"

# load SECTION [quiet]: what it needs, then itself, once. A section is sourced
# in here and sets names as it likes: this function's own are HT_*.
HT_LOADED=" " HT_TIMES="" HT_TMP="$(mktemp -d)"
mkdir "$HT_TMP/harness"
HT_CHECKS="$(declare -f ok bad check)"
# An `exit` in a section would end the run as if all were well.
trap '[ -n "${HT_DONE:-}" ] || { echo "FAIL $HT_NOW ended the run before its end" >&2; exit 1; }' EXIT

# The files are found by their names: one named otherwise would run in no part,
# with nobody told.
for f in "$HARNESS"/*; do
  [[ "${f##*/}" =~ ^([0-9][0-9]-.*|lib)\.sh$ ]] || bad "${f##*/} is not named as a section is (NN-name.sh), and runs nowhere"
done
load() {
  local HT_N HT_NEED HT_BEGAN
  HT_N="$(basename "$1" .sh)"
  [[ "$HT_LOADED" != *" $HT_N "* ]] || return 0
  for HT_NEED in $(sed -n 's/^# needs: //p' "$1"); do
    # One of a higher number would run a second time in its turn.
    if [[ "$HT_NEED" < "$HT_N" ]] && [ "$(compgen -G "$HARNESS/$HT_NEED*.sh" | wc -l)" = 1 ]; then
      load "$(compgen -G "$HARNESS/$HT_NEED*.sh")" quiet
    else
      bad "$HT_N needs $HT_NEED: that is not one section of a lower number"
    fi
  done
  HT_LOADED+="$HT_N " HT_NOW="$HT_N" HT_BEGAN="$EPOCHREALTIME"
  # A section that does not parse, or stops early, has not run its checks. So
  # it is read with a line of this script's own behind its last one, which only
  # a run to the end comes to; only what other sections load may stop before.
  bash -n "$1" || { bad "$HT_N does not parse"; return; }
  { cat "$1"; printf '\nHT_END=1\n'; } >"$HT_TMP/harness/$HT_N.sh"
  # A section may stop where its helpers end, by `[ -z "$HT_HELPERS" ] || return 0`.
  HT_HELPERS="${2:-}" HT_END="" HT_ASKED=0 HT_NAMES=""
  if [ -n "$HT_HELPERS" ]; then ok() { :; }; bad() { :; }; check() { :; }; fi
  # shellcheck source=/dev/null
  . "$HT_TMP/harness/$HT_N.sh"
  eval "$HT_CHECKS"
  if [ -z "$HT_HELPERS" ]; then
    [ -n "$HT_END" ] || bad "$HT_N stopped before its last line"
    [ "$HT_ASKED" -gt 0 ] || bad "$HT_N checked nothing"
    HT_SUMS+="$HT_N $HT_ASKED $(sort <<<"$HT_NAMES" | cksum | cut -d' ' -f1)"$'\n'
  fi
  HT_TIMES+="$(awk -v a="$HT_BEGAN" -v b="$EPOCHREALTIME" 'BEGIN {printf "%.1f", b - a}') $HT_N${2:+ (its helpers)}"$'\n'
}

HT_WANTED=()
for f in "$HARNESS"/[0-9][0-9]-*.sh; do
  for p in "${patterns[@]}"; do
    case "$(basename "$f")" in *"$p"*) HT_WANTED+=("$f"); break ;; esac
  done
done
for p in "${patterns[@]}"; do
  [[ "$(basename -a -- "${HT_WANTED[@]}" 2>/dev/null)" == *"$p"* ]] || bad "no section's name holds '$p'"
done
for HT_F in "${HT_WANTED[@]}"; do load "$HT_F"; done
HT_NOW=end
[ ! -s "$HT_MISSING" ] || bad "a helper is missing: name the section that has it in a \`# needs:\` line"

sort -rn <<<"$HT_TIMES" | sed -n 's/^\([0-9.]*\) /harness-test: seconds \1 /p'
sed -n 's/./harness-test: asked &/p' <<<"$HT_SUMS"
sed -n 's/./harness-test: failed &/p' <<<"$HT_FAILED"
echo "harness-test: $fails failed"
HT_DONE=1
rm -rf "$HT_TMP"
[ "$fails" = 0 ]
