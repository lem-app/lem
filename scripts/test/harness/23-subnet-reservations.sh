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
# Harness tests, section 23: subnet-reservations.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 23. lem_pick_subnet: runs picking at once never get the same /24 -------
# e2e.sh's and bundle-test.sh's pick (lib/build.sh), with the fake docker
# (no network in use unless planted) and a reservation directory of its own.
SN=/tmp/sn
export LEM_SUBNET_DIR="$SN/r"
pick() { bash -c '. scripts/lib/build.sh; lem_pick_subnet test "$@"' _ "$@" 2>&1; }
no_pick() { ! pick "$@" >/dev/null; }
fake_reset
mkdir -p "$SN"
# A live process (this test's sleep) holds every /24 but 172.30.77.
sleep 300 &
holder=$!
mkdir -p -m 700 "$LEM_SUBNET_DIR"
for n in $(seq 30 229); do [ "$n" = 77 ] || echo "$holder" >"$LEM_SUBNET_DIR/172.30.$n"; done
got="$(pick)"
check "subnets: a /24 a live run reserved is never picked (the one left is)" test "$got" = 172.30.77
check "subnets: the pick is reserved for the picking script" test -s "$LEM_SUBNET_DIR/172.30.77"
# (That pick's script has exited, so its reservation lapsed: the holder's now.)
echo "$holder" >"$LEM_SUBNET_DIR/172.30.77"
check "subnets: all reserved by live runs: none is free, it fails" no_pick
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null
# Reservations of runs that are gone are dropped.
got="$(pick)"
check "subnets: a gone run's reservations are dropped, and a /24 picked" bash -c '[[ "$1" =~ ^172\.30\.[0-9]+$ ]]' _ "$got"
check "subnets: a gone run's reservations are removed" test "$(find "$LEM_SUBNET_DIR" -name '172.30.*' | wc -l)" = 1
# A /24 a Docker network uses, and one this run named, are never picked.
rm -f "$LEM_SUBNET_DIR"/172.30.*
for n in $(seq 30 229); do [ "$n" = 90 ] || [ "$n" = 91 ] || echo "n$n 172.30.$n.0/24"; done >"$FAKE/net_subnets"
cut -d' ' -f1 "$FAKE/net_subnets" >"$FAKE/nets"
check "subnets: in use by a network or named by this run: skipped" test "$(pick 172.30.90)" = 172.30.91
printf 'n1\n' >"$FAKE/nets"
printf 'n1 172.30.0.0/16\n' >"$FAKE/net_subnets"
check "subnets: a network over all of 172.30.0.0/16 fails the pick" no_pick
export FAKE_FAIL=network_ls
check "subnets: a failing listing fails the pick" no_pick
unset FAKE_FAIL
# Twenty runs picking at once, each still alive: twenty different /24s.
fake_reset
rm -f "$LEM_SUBNET_DIR"/172.30.*
rm -f "$SN"/got.* "$SN/done"
for i in $(seq 1 20); do
  bash -c '. scripts/lib/build.sh; lem_pick_subnet test >"$1.tmp"; mv "$1.tmp" "$1"
    n=0; while [ ! -e "$2" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done' _ "$SN/got.$i" "$SN/done" 2>/dev/null &
done
n=0
while [ "$(find "$SN" -maxdepth 1 -name 'got.*' ! -name '*.tmp' | wc -l)" -lt 20 ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done
touch "$SN/done"
wait
check "subnets: twenty runs at once get twenty different /24s" \
  test "$(cat "$SN"/got.* | grep -c '^172\.30\.')" = 20 -a "$(cat "$SN"/got.* | sort -u | wc -l)" = 20
# Another user's directory (here: a link) is refused, never written into.
mkdir -p "$SN/elsewhere"
ln -sfn "$SN/elsewhere" "$SN/link"
link_refused() { ! LEM_SUBNET_DIR="$SN/link" pick >/dev/null && [ -z "$(ls -A "$SN/elsewhere")" ]; }
check "subnets: a reservation directory that is a link is refused, nothing written there" link_refused
unset LEM_SUBNET_DIR
