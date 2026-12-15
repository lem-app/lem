#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Fuzzes the engine's terminal emulator (internal/engine/resources/screen)
# for longer than a test run does. Not in the gate: the gate runs each
# target's seeds as ordinary tests, and a run of this finds what it finds.
#
#   scripts/vt-fuzz.sh stream [TIME]    # FuzzStream: what is handed on, however output is split (default 10m)
#   scripts/vt-fuzz.sh snapshot [TIME]  # FuzzSnapshot: a snapshot after any output, at any size
#   scripts/vt-fuzz.sh xterm [COUNT]    # random output, as handed on, fed to the frame's xterm.js
#                                       # cut at random places (default 20000 outputs)
#
# A failure prints the input that failed: add it to the target's seeds with
# its fix. Runs in the Go test image, with no network, within go-test.sh's
# bounds: a fuzz run starts one worker a CPU, and each worker holds its own
# corpus in memory, so LEM_GO_TEST_CPUS is how many workers and
# LEM_GO_TEST_MEMORY what they may hold between them.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
PKG=./internal/engine/resources/screen/

case "${1:-}" in
  stream) exec scripts/go-test.sh -run '^$' -fuzz '^FuzzStream$' -fuzztime "${2:-10m}" -timeout 0 "$PKG" ;;
  snapshot) exec scripts/go-test.sh -run '^$' -fuzz '^FuzzSnapshot$' -fuzztime "${2:-10m}" -timeout 0 "$PKG" ;;
  xterm) exec scripts/go-test.sh -run '^TestCutsOfRandomOutput$' -v -timeout 0 "$PKG" -splitfuzz "${2:-20000}" ;;
  *) echo "usage: scripts/vt-fuzz.sh stream|snapshot [TIME] | xterm [COUNT]" >&2; exit 2 ;;
esac
