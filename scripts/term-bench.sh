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
#   scripts/term-bench.sh --wait       # first wait, up to 30 minutes, for a quiet machine
#   scripts/term-bench.sh --relay      # keys, queries and throughput through the relay
#   TERM_BENCH_ONLY="key query" scripts/term-bench.sh
#                                      # sections: key query throughput cost attach memory
#   TERM_BENCH_KEYS=300 TERM_BENCH_QUERIES=500 TERM_BENCH_MB=16 TERM_BENCH_RUNS=5 \
#     TERM_BENCH_ATTACHES=4 TERM_BENCH_TERMINALS=50 scripts/term-bench.sh
#                                      # the sizes, here at their defaults
#
# The report is printed and kept in e2e/out/term-bench/playwright-bench/term-bench/
# (report.md, results.json); it names each figure's clock. Other harness runs
# on the machine and its load average go into the report, as the figures are
# worth less under load.
#
# Network: the image build only.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"

wait_quiet=0
for a in "$@"; do
  case "$a" in
    --wait) wait_quiet=1 ;;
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

# Busy is another harness's containers, or a load average above an eighth of
# the processors: the browser, the engine and the terminal server each want a
# core to themselves.
others() { docker ps --filter "label=$LEM_LABEL" --format '{{.Names}}' | paste -sd' '; }
busy() {
  local limit
  limit="$(($(nproc) / 8))"
  [ -n "$(others)" ] || awk -v l="$((limit > 0 ? limit : 1))" '{ exit !($1 > l) }' /proc/loadavg
}
if [ "$wait_quiet" = 1 ]; then
  waited=0
  while busy && [ "$waited" -lt 1800 ]; do
    [ "$((waited % 300))" != 0 ] || echo "==> waiting for a quiet machine: load $(cut -d' ' -f1-3 /proc/loadavg); other harness containers: $(others | wc -w)"
    sleep 15
    waited=$((waited + 15))
  done
fi
if busy; then
  TERM_BENCH_HOST="TAKEN UNDER LOAD: load average $(cut -d' ' -f1-3 /proc/loadavg) and $(others | wc -w) containers of other harness runs when it started"
else
  TERM_BENCH_HOST="quiet when it started: load average $(cut -d' ' -f1-3 /proc/loadavg), no other harness run"
fi
export TERM_BENCH_HOST
echo "==> $TERM_BENCH_HOST"

OUT="${TERM_BENCH_OUT:-$REPO_ROOT/e2e/out/term-bench}"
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
