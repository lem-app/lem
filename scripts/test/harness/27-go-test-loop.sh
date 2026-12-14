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
# ---------------------------------------------------------------------------
# Harness tests, section 27: go-test-loop.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 27. scripts/go-test.sh: the full run, the inner loop, the build cache ------
# Against the fake docker: what the test container is asked to run.
gorun() { # arguments to go-test.sh; the docker calls go to $FAKE/calls
  fake_reset
  echo "$REPO" >"$FAKE/volume_checkout"
  bash scripts/go-test.sh "$@" >/tmp/gorun.out 2>&1
}
called() { grep -qF -- "$1" "$FAKE/calls"; }
not_called() { ! grep -qF -- "$1" "$FAKE/calls"; }

gorun
check "go-test: no arguments: the full run (vet, darwin, node, race, test keys)" \
  bash -c 'for s in "go vet ./..." "GOOS=darwin GOARCH=arm64 go test -c" "node --test" "go test -race -count=1" \
    "-tags lem_testkeys ./internal/release" "go test -count=1 \"\$@\" ./..."; do grep -qF -- "$s" "$1" || exit 1; done' _ "$FAKE/calls"
check "go-test: no arguments: no inner loop" not_called "inner loop"
gorun -v
check "go-test: flags without a selection: still the full run" called "go vet ./..."
gorun -run TestFoo ./internal/cp/
check "go-test: -run and a package: the inner loop, saying what it skipped" called "skipped gofmt, go vet, darwin/arm64"
check "go-test: the inner loop runs no vet" not_called "go vet ./..."
check "go-test: the inner loop keeps -count=1" called 'go test -count=1 "$@"'
check "go-test: the inner loop tests the named package, not ./..." \
  grep -q -- ' go-test -run TestFoo \./internal/cp/$' "$FAKE/calls"
gorun -run TestFoo
check "go-test: -run alone: the inner loop over ./..." \
  grep -q -- ' go-test -run TestFoo \./\.\.\.$' "$FAKE/calls"
gorun ./internal/protocol/
check "go-test: a package alone: the inner loop" called "inner loop"

gorun
check "go-test: on a developer machine: the checkout's cache volume on GOCACHE" \
  called "type=volume,src=lem-go-cache-$LEM_CHECKOUT_ID,dst=/home/lem/.cache/go-build"
fake_reset
echo "$REPO" >"$FAKE/volume_checkout"
GITHUB_ACTIONS=true LEM_BUILDER=lem bash scripts/go-test.sh >/tmp/gorun.out 2>&1
check "go-test: on CI: no cache volume" not_called "type=volume"
fake_reset
echo /elsewhere >"$FAKE/volume_checkout"
rc=0
bash scripts/go-test.sh >/tmp/gorun.out 2>&1 || rc=$?
check "go-test: a cache volume of another checkout's is refused before any run" \
  bash -c '[ "$1" = 1 ] && grep -q "is not this checkout" /tmp/gorun.out && ! grep -q "^run " "$2"' _ "$rc" "$FAKE/calls"
