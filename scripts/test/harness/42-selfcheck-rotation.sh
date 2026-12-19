#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The meter can sample the gap between the rename and coturn reopening its log.
# Make that timing deterministic by writing the meter status at the HUP.
rotation_check() (
  local dir=/tmp/ht/selfcheck-rotation-$1
  mkdir -p "$dir"
  cp deploy/bin/lem-selfcheck "$dir/"
  cat >"$dir/lem-common.sh" <<'EOF'
. /work/repo/deploy/bin/lem-common.sh
d=$(dirname "$0")
LEM_ROLE=turn LEM_STATE_DIR=$d LEM_NET_STATS=$d LEM_BYTE_STOP_GB=1
LEM_CLOCK_SYNCED=yes LEM_DISK_WARN_PCT=100 LEM_PORT_FLOOR_FILE=$d/rx_bytes
LEM_TURN_ALLOWANCE=1 LEM_METER_DIR=$d LEM_COTURN_LOG_DIR=$d LEM_COTURN_LOG_MAX_MB=1
LEM_NO_SYSLOG=1
lem_load() { :; }
lem_gate_open() { :; }
lem_turn_addresses() { :; }
lem_turn_firewall_state() { echo ok; }
lem_cert_cat() { echo pem; }
openssl() { :; }
lem_cert_missing() { :; }
lem_running() { :; }
lem_compose() {
  case "$*" in
    'kill -s HUP coturn') echo "warn coturn's log file is missing" >"$d/status" ;;
    'stop warn') touch "$d/alarm" ;;
    *) return 1 ;;
  esac
}
EOF
  echo 0 >"$dir/rx_bytes"
  echo 0 >"$dir/tx_bytes"
  echo "$1" >"$dir/status"
  head -c 1100000 /dev/zero >"$dir/turn.log"
  LEM_CERT_WARN_DAYS=7 bash "$dir/lem-selfcheck" || return 1
  [ -s "$dir/turn.log.1" ] || return 1
  if [ "$1" != ok ]; then
    [ -e "$dir/alarm" ]
    return
  fi
  [ ! -e "$dir/alarm" ] || return 1
  LEM_CERT_WARN_DAYS=7 bash "$dir/lem-selfcheck" && [ -e "$dir/alarm" ]
)
check "self-check: a missing log at rotation alerts only if still missing at the next check" rotation_check ok
check "self-check: an existing meter warning still alerts on the rotation run" rotation_check "warn no acknowledged report"
