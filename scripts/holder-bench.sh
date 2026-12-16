#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# What the terminal holder costs with the emulator it runs on, measured from
# outside a holder process (internal/engine/resources/ptyholder,
# TestHolderBench): a program's output to a typist, typical and a flood; a
# program's cursor-position question to its answer, idle and under output;
# a viewer's first snapshot of a terminal with 5,000 rows; and the memory an
# idle terminal takes. Prints one line each; a few minutes. Not in the gate:
# the figures are of the machine it runs on.
#
#   scripts/holder-bench.sh
#   scripts/holder-bench.sh path [GOMAXPROCS,...]
#
# path measures the way of a program's output through the holder and of a key
# to its echo (TestHolderPathBench): frames a MiB and their size, MiB/s and
# processor time a MiB for text and for a flood of short lines, one terminal
# and many at once; a key's echo idle, beside a flood and among many
# terminals. Once for each GOMAXPROCS named (0, the default, leaves it to
# the runtime); LEM_GO_TEST_CPUS is how many CPUs the run may have at all.
#
# Network: the image build only, as scripts/go-test.sh.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
if [ "${1:-}" = path ]; then
  exec scripts/go-test.sh -v -timeout 60m -run '^TestHolderPathBench$' ./internal/engine/resources/ptyholder/ -holderpath -holderprocs "${2:-0}"
fi
exec scripts/go-test.sh -v -timeout 40m -run '^TestHolderBench$' ./internal/engine/resources/ptyholder/ -holderbench
