#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a terminal costs and how fast it is, end to end: keystroke to echo, a
# program's query answered, megabytes a second to the browser, attach and
# reattach, bytes on the wire and memory a terminal (e2e/tests/bench/). A
# measurement, not a check: it is no part of scripts/gate.sh or of CI, it
# asserts nothing about Lem, and its figures are of the machine it runs on.
#
# It runs on the end-to-end harness's own topology (scripts/e2e.sh, the bench
# phase) and reaches a terminal only as a person does: the dashboard and the
# terminal frame in Chromium, and a program in the terminal (e2e/termload).
# Nothing in it names what keeps a terminal on the machine, so two terminal
# servers are measured by the same run.
#
#   scripts/term-bench.sh              # every section, the direct path; about 25 minutes
#   scripts/term-bench.sh --wait       # wait, up to 30 minutes, for a quiet machine
#   scripts/term-bench.sh --relay      # keys, queries and throughput through the relay
#   TERM_BENCH_ONLY="key query" scripts/term-bench.sh
#                                      # sections: key query throughput cost attach memory
#   TERM_BENCH_KEYS=300 TERM_BENCH_QUERIES=500 TERM_BENCH_MB=16 TERM_BENCH_RUNS=5 \
#     TERM_BENCH_ATTACHES=4 TERM_BENCH_TERMINALS=50 scripts/term-bench.sh
#                                      # the sizes, here at their defaults; each has
#                                      # bounds, and a size outside them is refused
#   TERM_BENCH_DELAY=40 scripts/term-bench.sh --relay
#                                      # machine c, behind a router that holds every
#                                      # packet 40 ms each way: a relay 80 ms further off
#   TERM_BENCH_OUT=/tmp/tb scripts/term-bench.sh
#                                      # the output directory
#
# The report is printed and kept in e2e/bench-out/playwright-bench/term-bench/
# (report.md, results.json); it names each figure's clock. The directory is
# the bench's own, beside e2e/out and not in it: scripts/e2e.sh empties its
# output directory at each start.
#
# Whether the machine is quiet is judged after the images are built and the
# machines enrolled, just before the first section (scripts/e2e.sh, the bench
# phase), and --wait waits there: other harness runs' containers and the load
# average go into the report, as the figures are worth less under load.
#
# Set by this script for that phase, not settings: TERM_BENCH_PATH (relay with
# --relay), TERM_BENCH_WAIT (1 with --wait), and from the phase to the runner
# TERM_BENCH_HOST (the line on the machine's load, for the report).
#
# Network: the image build only.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

unset TERM_BENCH_PATH TERM_BENCH_WAIT TERM_BENCH_HOST
for a in "$@"; do
  case "$a" in
    --wait) export TERM_BENCH_WAIT=1 ;;
    --relay)
      export TERM_BENCH_PATH=relay
      # The harness's relay moves about half a megabyte a second, and a user
      # holds few relay allocations at once: small loads, and no section that
      # opens many connections.
      export TERM_BENCH_ONLY="${TERM_BENCH_ONLY:-key query throughput}" TERM_BENCH_MB="${TERM_BENCH_MB:-1}" TERM_BENCH_RUNS="${TERM_BENCH_RUNS:-3}"
      ;;
    *) echo "usage: $0 [--wait] [--relay]" >&2; exit 2 ;;
  esac
done

# Refused here, before anything is built. Above these a run takes hours, fills
# the machine with terminals or their output, or sits out the control plane's
# limits on new connections; one terminal leaves the memory section none to
# print history in unseen. e2e/tests/bench/term.bench.ts holds the same bounds.
bound() {
  local v="${!1:-}"
  [ -n "$v" ] || return 0
  if ! [[ "$v" =~ ^[0-9]+$ ]] && ! { [ "$1" = TERM_BENCH_MB ] && [[ "$v" =~ ^[0-9]+\.[0-9]+$ ]]; }; then
    echo "term-bench: $1 is a number from $2 to $3, not '$v'" >&2; exit 2
  fi
  if ! awk -v v="$v" -v lo="$2" -v hi="$3" 'BEGIN { exit !(v + 0 >= lo && v + 0 <= hi) }'; then
    echo "term-bench: $1 is from $2 to $3, not $v" >&2; exit 2
  fi
}
bound TERM_BENCH_KEYS 1 5000
bound TERM_BENCH_QUERIES 1 20000
bound TERM_BENCH_MB 0.1 256
bound TERM_BENCH_RUNS 1 50
bound TERM_BENCH_ATTACHES 1 20
bound TERM_BENCH_TERMINALS 2 200
bound TERM_BENCH_DELAY 0 200

DEFAULT_OUT="$REPO_ROOT/e2e/bench-out"
OUT="${TERM_BENCH_OUT:-$DEFAULT_OUT}"
rc=0
# A run that ends before the harness empties OUT leaves an older run's report there.
began="$(mktemp)"
trap 'rm -f "$began"' EXIT
E2E_PHASES="enroll bench" E2E_OUT="$OUT" scripts/e2e.sh || rc=$?
report="$OUT/playwright-bench/term-bench/report.md"
if [ -s "$report" ] && [ "$report" -nt "$began" ]; then
  echo
  cat "$report"
  echo
  echo "==> the report: $report (the runner's own output: $OUT/bench.log)"
else
  echo "term-bench: no report; the runner's output is $OUT/bench.log" >&2
  rc=1
fi
exit "$rc"
