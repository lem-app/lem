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

# A notice is logged and in status; it raises no warning.
offer_notice() ( # UNIT-STATE PAUSED [ROLE]: what `lem-selfcheck status` gives as its notice
  dir="$(mktemp -d /tmp/ht/selfcheck-offer.XXXXXX)"
  cp deploy/bin/lem-selfcheck "$dir/"
  [ "$2" = no ] || : >"$dir/paused"
  cat >"$dir/lem-common.sh" <<EOF
LEM_ROLE=${3:-cp} LEM_STATE_DIR=$dir LEM_OFFER_STATE=$dir
lem_load() { :; }
lem_turn_addresses() { :; }
lem_turn_firewall_state() { echo ok; }
lem_stun_problem() { :; }
warnings() { :; }
systemctl() { [ "\$*" = "is-failed --quiet lem-offer-release.service" ] && [ $1 = failed ]; }
EOF
  sed -i '/^warnings() {$/,/^}$/d' "$dir/lem-selfcheck"
  bash "$dir/lem-selfcheck" status | sed -n 's/^notice: //p'
)
check "self-check: a lem-offer-release that failed is a notice" grep -q "lem-offer-release failed" <(offer_notice failed no)
check "self-check: one paused by hand is another" grep -q "^the dashboard offers no new release: paused by hand" <(offer_notice inactive yes)
check "self-check: neither: no notice" test -z "$(offer_notice inactive no)"
check "self-check: on the TURN instance, which offers nothing: no notice" test -z "$(offer_notice failed yes turn)"
