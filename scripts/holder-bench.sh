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
#
# Network: the image build only, as scripts/go-test.sh.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
# shellcheck source=lib/args.sh
. scripts/lib/args.sh
lem_args none "$@"
exec scripts/go-test.sh -v -timeout 40m -run '^TestHolderBench$' ./internal/engine/resources/ptyholder/ -holderbench
