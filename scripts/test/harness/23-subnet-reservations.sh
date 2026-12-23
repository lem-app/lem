#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Every harness's pick (lib/build.sh), with the fake docker and the fake ip (no
# network and no route unless planted) and a reservation directory of its own.
SN=/tmp/sn
export LEM_SUBNET_DIR="$SN/r"
pick() { bash -c '. "${SN_LIB:-scripts/lib/build.sh}"; lem_pick_subnet test "$@"' _ "$@" 2>&1; }
no_pick() { ! pick "$@" >/dev/null; }
fake_reset
mkdir -p "$SN"
mkdir -p -m 700 "$LEM_SUBNET_DIR"
sn_held() { # PID N...: all of the 4096 but these are reserved by PID
  local n pid="$1"
  shift
  for ((n = 0; n < 4096; n++)); do echo "$pid" >"$LEM_SUBNET_DIR/10.$((48 + n / 256)).$((n % 256))"; done
  for n in "$@"; do : >"$LEM_SUBNET_DIR/$n"; done
}
sleep 300 &
holder=$!
sn_held "$holder" 10.55.77
check "subnets: a /24 a live run reserved is never picked (the one left is)" test "$(pick)" = 10.55.77
check "subnets: the pick is reserved for the picking script" test -s "$LEM_SUBNET_DIR/10.55.77"
# (That pick's script has exited, so its reservation lapsed: the holder's now.)
echo "$holder" >"$LEM_SUBNET_DIR/10.55.77"
check "subnets: all 4096 reserved by live runs: it fails, and says what to do" \
  bash -c '[[ "$1" == *"no free /24 in 10.48.0.0/12"*"Wait for a run to end, or free"* ]]' _ "$(pick)"
{ kill "$holder"; wait "$holder"; } 2>/dev/null
check "subnets: a gone run's reservations hold nothing" bash -c '[[ "$1" =~ ^10\.(4[89]|5[0-9]|6[0-3])\.[0-9]+$ ]]' _ "$(pick)"

# What the machine has already: Docker's networks and its routes, wide and
# narrow, over all but the last two /24s, and one this run named.
SN_USED="10.48.0.0/13 10.56.0.0/14 10.60.0.0/15 10.62.0.0/16 10.63.0.0/17 10.63.128.0/18 10.63.192.0/19 10.63.224.0/20 10.63.240.0/21 10.63.248.0/22 10.63.252.0/23"
sn_over() { # net|route [ADDRESS...]: these are there
  fake_reset
  if [ "$1" = net ]; then
    seq -f 'n%g' $(($# - 1)) >"$FAKE/nets"
    printf '%s\n' "${@:2}" | awk '{print "n" NR, $1}' >"$FAKE/net_subnets"
  else
    printf '%s dev x proto kernel\n' "default via 192.168.1.1" "0.0.0.0/1" "128.0.0.0/1" "192.168.1.0/24" "local 127.0.0.0/8" "${@:2}" >"$FAKE/routes"
  fi
}
for sn_kind in net route; do
  # shellcheck disable=SC2086
  sn_over $sn_kind $SN_USED 10.32.0.0/12 10.64.0.0/10 172.16.0.0/12
  check "subnets: what a $sn_kind of any size covers, and what this run named, is passed over" test "$(pick 10.63.254)" = 10.63.255
  # shellcheck disable=SC2086
  sn_over $sn_kind $SN_USED 10.63.254.9/32
  check "subnets: ... one address of it is enough" test "$(pick)" = 10.63.255
  for a in 10.48.0.0/12 10.0.0.0/8; do
    sn_over $sn_kind "$a"
    check "subnets: a $sn_kind over all of it ($a) fails the pick, naming it and what to do" \
      bash -c '[[ "$1" == *"$2, holds all of 10.48.0.0/12"*"take it down"*LEM_SUBNET_FROM=* ]]' _ "$(pick)" "$a"
  done
  check "subnets: ... which is LEM_SUBNET_FROM=172.16, the whole of 10 being taken" \
    bash -c '[[ "$1" == *": LEM_SUBNET_FROM=172.16 is 172.16.0.0/12" ]]' _ "$(pick)"
  check "subnets: ... and that is a way round" bash -c '[[ "$1" =~ ^172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+$ ]]' _ "$(LEM_SUBNET_FROM=172.16 pick)"
  sn_over $sn_kind 10.0.0.0/8 172.16.0.0/12
  check "subnets: ... with 172.16 taken too, 100.80 is" \
    bash -c '[[ "$1" == *": LEM_SUBNET_FROM=100.80 is"* && "$2" =~ ^100\.(8[0-9]|9[0-5])\.[0-9]+$ ]]' _ "$(pick)" "$(LEM_SUBNET_FROM=100.80 pick)"
  sn_over $sn_kind 10.0.0.0/8 172.16.0.0/12 100.64.0.0/10
  check "subnets: ... with every one taken, none is named" bash -c '[[ "$1" == *"for as long as this runs" ]]' _ "$(pick)"
  sn_over $sn_kind 10.48.0.0/12
  check "subnets: ... with 10.48.0.0/12 alone taken, 10.176 is" bash -c '[[ "$1" == *LEM_SUBNET_FROM=10.176* && "$2" =~ ^10\.1(7[6-9]|8[0-9]|9[01])\.[0-9]+$ ]]' _ \
    "$(pick)" "$(LEM_SUBNET_FROM=10.176 pick)"
  sn_over $sn_kind 172.17.0.0/16 172.18.0.0/15 172.20.0.0/14 172.24.0.0/13 172.16.0.0/17 172.16.128.0/18 172.16.192.0/19 172.16.224.0/20 172.16.240.0/21 172.16.248.0/22 172.16.252.0/23 172.16.254.0/24
  check "subnets: in 172.16 what Docker placed there is passed over" test "$(LEM_SUBNET_FROM=172.16 pick)" = 172.16.255
done
fake_reset
for v in 10.50 10.256 172.32 172.0 100.48 100.128 192.168 8.0 10 10.048; do
  check "subnets: LEM_SUBNET_FROM=$v is refused" bash -c '[[ "$1" == *"not $2" ]]' _ "$(LEM_SUBNET_FROM=$v pick)" "$v"
done
export FAKE_FAIL=network_ls
check "subnets: a failing listing fails the pick" no_pick
unset FAKE_FAIL

# A network whose bridge has a route is not asked of Docker; one with a bridge
# and no route (com.docker.network.bridge.inhibit_ipv4) is.
sn_bridged() { # ROUTE NETWORK: all of the range is held by one of them
  sn_over route "$1"
  echo 0123456789abcdef >"$FAKE/nets"
  echo "0123456789abcdef $2" >"$FAKE/net_subnets"
  [[ "$(pick)" == *"10.48.0.0/12, holds all"* ]]
}
check "subnets: a network whose bridge has a route is found by it, with no inspect" \
  eval 'sn_bridged "10.48.0.0/12 dev br-0123456789ab" 10.48.0.0/12 && ! grep -q "^network inspect" "$FAKE/calls"'
check "subnets: one whose bridge has no address, so no route, is asked of Docker" sn_bridged "192.168.7.0/24" 10.48.0.0/12

# A run that made its network after the listing, and is gone: its route alone
# says so, and is read again under the lock.
mkdir -p "$SN/late"
cat >"$SN/late/ip" <<'EOF'
#!/bin/sh
[ ! -s /tmp/sn/listed ] || echo "10.63.255.0/24 dev br-late proto kernel"
echo 1 >/tmp/sn/listed
EOF
chmod +x "$SN/late/ip"
sn_late() {
  local ok=0
  fake_reset
  sleep 300 &
  holder=$!
  sn_held "$holder" 10.63.254 10.63.255
  for _ in 1 2 3; do
    : >"$SN/listed"; echo "$holder" >"$LEM_SUBNET_DIR/10.63.254"
    PATH="$SN/late:$PATH" no_pick || ok=1
    : >"$SN/listed"; : >"$LEM_SUBNET_DIR/10.63.254"
    [ "$(PATH="$SN/late:$PATH" pick)" = 10.63.254 ] || ok=1
  done
  { kill "$holder"; wait "$holder"; } 2>/dev/null
  return "$ok"
}
check "subnets: a network made since the listing, its run gone, is passed over" sn_late

# Many runs picking at once, each still alive, with few more /24s than runs.
sn_crowd() {
  local n=0 i dir
  dir="$(mktemp -d "$SN/crowd.XXXXXX")"
  fake_reset
  sleep 300 &
  holder=$!
  # shellcheck disable=SC2046 # names
  sn_held "$holder" $(seq -f '10.50.%g' 0 63)
  for i in $(seq 1 60); do
    bash -c '. "${SN_LIB:-scripts/lib/build.sh}"; lem_pick_subnet test >"$1.tmp"; mv "$1.tmp" "$1"
      n=0; while [ ! -e "$2" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done' _ "$dir/got.$i" "$dir/done" 2>/dev/null &
  done
  while [ "$(find "$dir" -name 'got.*' ! -name '*.tmp' | wc -l)" -lt 60 ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done
  touch "$dir/done"
  { kill "$holder"; wait; } 2>/dev/null
  [ "$(cat "$dir"/got.* | grep -c '^10\.50\.')" = 60 ] && [ "$(cat "$dir"/got.* | sort -u | wc -l)" = 60 ]
}
check "subnets: sixty runs at once, for the last 64, get sixty different /24s" sn_crowd
# Each claims only once all sixty have chosen, however many CPUs there are.
cat >"$SN/all.sh" <<'EOF'
sn_all() {
  local n
  : >"$SN_AT/$$"
  for ((n = 0; n < 1200; n++)); do [ "$(ls "$SN_AT" | wc -l)" -lt 60 ] || return 0; sleep 0.1; done
}
EOF
sed -e 's/^  flock --timeout 120 8 .*/  :/' -e 's/^    echo "\$\$" >"\$d\/\$net" || .*/    sn_all\n&/' scripts/lib/build.sh | cat "$SN/all.sh" - >"$SN/build.sh"
mkdir -p "$SN/at"
sn_lockless() {
  [ "$(grep -c '^    sn_all$' "$SN/build.sh")" = 1 ] && ! grep -q 'flock --timeout 120 8' "$SN/build.sh" &&
    ! SN_AT="$SN/at" SN_LIB="$SN/build.sh" sn_crowd && [ "$(ls "$SN/at" | wc -l)" = 60 ]
}
check "subnets guard: without the lock they do not" sn_lockless

# lem_sweep takes away what gone runs reserved, and under the lock alone.
sn_sweep() { # SETUP: what is left of a gone run's, an empty one and a live run's
  local d
  d="$(mktemp -d "$SN/sweep.XXXXXX")"
  sleep 0 & wait "$!"
  echo "$!" >"$d/10.48.1"; : >"$d/172.16.2"; echo "$$" >"$d/10.48.3"
  fake_reset
  LEM_SUBNET_DIR="$d" LEM_MACHINE_DIR="$SN/machine" bash -c '. scripts/lib/build.sh; eval "$1"; lem_sweep' _ "$1"
  (cd "$d" && echo *.*.*)
}
check "subnets: a sweep takes the reservations of gone runs, and no live one's" test "$(sn_sweep :)" = 10.48.3
check "subnets: ... and none without the picker's lock" test "$(sn_sweep 'flock() { [ "$1" = -n ]; }')" = "10.48.1 10.48.3 172.16.2"
# Another user's directory (here: a link) is refused, never written into.
mkdir -p "$SN/elsewhere"
ln -sfn "$SN/elsewhere" "$SN/link"
link_refused() { ! LEM_SUBNET_DIR="$SN/link" pick >/dev/null && [ -z "$(ls -A "$SN/elsewhere")" ]; }
check "subnets: a reservation directory that is a link is refused, nothing written there" link_refused
unset LEM_SUBNET_DIR
