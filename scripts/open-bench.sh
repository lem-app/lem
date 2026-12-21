#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What a person waits for between a click and a usable screen, phase by phase:
# the dashboard to its machine list, a terminal to its prompt (direct, and
# relayed when no direct path exists), one with a long scrollback, an app, and
# many panes after a sleep (e2e/tests/bench/open.bench.ts). A measurement, not
# a check: no part of scripts/gate.sh or of CI, and it asserts nothing about
# Lem.
#
# It runs on the end-to-end harness's topology (scripts/e2e.sh, the bench
# phase), with every leg but DNS held the same round trip apart and the edge
# speaking HTTP/2, as the deployment's does.
#
#   scripts/open-bench.sh              # every section at 0, 40 and 150 ms
#   scripts/open-bench.sh --wait       # wait, up to 30 minutes, for a quiet machine
#   OPEN_BENCH_ONLY="terminal relay" OPEN_BENCH_RTTS="40" scripts/open-bench.sh
#                                      # sections: dashboard terminal relay history app wake
#   OPEN_BENCH_RUNS=10 OPEN_BENCH_WAKES=3 OPEN_BENCH_PANES=8 OPEN_BENCH_ASLEEP=20 \
#     scripts/open-bench.sh            # the sizes, here at their defaults
#   OPEN_BENCH_OUT=/tmp/ob scripts/open-bench.sh
#                                      # the output directory
#
# The report is printed and kept in e2e/bench-out/playwright-bench/open-bench/
# (report.md, results.json); the next run of either bench empties e2e/bench-out.
#
# Network: the image build only.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

unset TERM_BENCH_WAIT TERM_BENCH_HOST
for a in "$@"; do
  case "$a" in
    --wait) export TERM_BENCH_WAIT=1 ;;
    *) echo "usage: $0 [--wait]" >&2; exit 2 ;;
  esac
done

OUT="${OPEN_BENCH_OUT:-$REPO_ROOT/e2e/bench-out}"
rc=0
# A run that ends before the harness empties OUT leaves an older run's report there.
began="$(mktemp)"
trap 'rm -f "$began"' EXIT
BENCH=open E2E_HTTP2=on E2E_PHASES="enroll bench" E2E_OUT="$OUT" scripts/e2e.sh || rc=$?
report="$OUT/playwright-bench/open-bench/report.md"
if [ -s "$report" ] && [ "$report" -nt "$began" ]; then
  echo
  cat "$report"
  echo
  echo "==> the report: $report (the runner's own output: $OUT/bench.log)"
else
  echo "open-bench: no report; the runner's output is $OUT/bench.log" >&2
  rc=1
fi
exit "$rc"
