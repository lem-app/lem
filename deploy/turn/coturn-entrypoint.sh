#!/bin/sh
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
#
# coturn's entrypoint on the TURN instance (deploy/turn/compose.yaml): the
# shipped template (deploy/coturn/turnserver.conf) with only its CHANGE
# lines filled in, at every start, so that a rebuilt instance's new
# addresses are used (ADR-0006 §3.1):
#   listening-ip, relay-ip   LEM_TURN_PRIVATE_IP (the address on the NIC)
#   external-ip              LEM_TURN_PUBLIC_IP[/LEM_TURN_PRIVATE_IP] (1:1 NAT)
#   realm                    LEM_TURN_REALM
#   static-auth-secret       /run/secrets/turn-secret
#   total-quota              LEM_TURN_TOTAL_QUOTA
#   cert, pkey               lego's turn.crt and turn.key
#   denied-peer-ip,          one line per range in LEM_TURN_DENIED_PEERS and
#   allowed-peer-ip          LEM_TURN_ALLOWED_PEERS (each refused at start
#                            unless coturn reads it as written: range())
# Every other line is the template's. With LEM_TURN_METER=1 (a relay
# allowance, ADR-0006 Appendix C) it also sets what the relay meter needs:
#   verbose                  the allocation and usage lines the meter reads
#   log-file                 /var/log/coturn/turn.log instead of stdout
#   cli, cli-password        coturn's telnet CLI on 127.0.0.1:5766, the
#                            password from /run/secrets/turn-cli-password
# The result, which holds the secrets, is written to /tmp (a tmpfs), mode
# 0600. No secret ever appears in a command line or the environment.
set -eu

fail() {
  echo "coturn-entrypoint: $*" >&2
  exit 1
}

ipv4() {
  case "$1" in
    "" | *[!0-9.]* | *..* | .* | *.) return 1 ;;
  esac
  # Four dotted numbers, each 0-255.
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose
  set -- $1
  IFS=$old_ifs
  [ "$#" = 4 ] || return 1
  for o in "$@"; do
    # No leading zero: shell arithmetic would read 010 as octal.
    case "$o" in 0?*) return 1 ;; esac
    [ "$o" -le 255 ] 2>/dev/null || return 1
  done
}

# v4int A: a checked IPv4 address as a number.
v4int() {
  old_ifs=$IFS
  IFS=.
  # shellcheck disable=SC2086 # split on the dots on purpose
  set -- $1
  IFS=$old_ifs
  echo $((($1 << 24) + ($2 << 16) + ($3 << 8) + $4))
}

# v6groups G: colon-separated groups, each printed as 4 hex digits.
v6groups() {
  [ -n "$1" ] || return 0
  case "$1" in :* | *:) return 1 ;; esac
  old_ifs=$IFS
  IFS=:
  # shellcheck disable=SC2086 # split on the colons on purpose
  set -- $1
  IFS=$old_ifs
  for g in "$@"; do
    case "$g" in "" | ?????* | *[!0-9A-Fa-f]*) return 1 ;; esac
    printf '%04x' "0x$g"
  done
}

# v6hex A: an IPv6 address as 32 lower-case hex digits, or failure.
v6hex() {
  a=$1
  case "$a" in "" | *[!0-9A-Fa-f:.]* | *:::* | *::*::*) return 1 ;; esac
  case "$a" in
    *.*)
      t=${a##*:}
      ipv4 "$t" || return 1
      n=$(v4int "$t")
      a="${a%:*}:$(printf '%x:%x' $((n >> 16)) $((n & 65535)))"
      ;;
  esac
  case "$a" in
    *::*) l=${a%%::*} r=${a#*::} comp=1 ;;
    *) l=$a r="" comp=0 ;;
  esac
  hl=$(v6groups "$l") || return 1
  hr=$(v6groups "$r") || return 1
  fill=$((8 - ${#hl} / 4 - ${#hr} / 4))
  if [ "$comp" = 1 ]; then [ "$fill" -ge 1 ] || return 1; else [ "$fill" = 0 ] || return 1; fi
  z=""
  while [ "$fill" -gt 0 ]; do
    z="${z}0000"
    fill=$((fill - 1))
  done
  echo "$hl$z$hr"
}

# hexle A B: A <= B, both 32 hex digits.
hexle() {
  a=$1 b=$2
  while [ -n "$a" ]; do
    x=$((0x$(printf %.8s "$a")))
    y=$((0x$(printf %.8s "$b")))
    [ "$x" -lt "$y" ] && return 0
    [ "$x" -gt "$y" ] && return 1
    a=${a#????????} b=${b#????????}
  done
  return 0
}

# range R: a first-last range coturn reads as written, or it prints why
# not and fails. coturn 4.19.2 reads an all-zero end as "no bound" on that
# side, and orders every IPv4 address below every IPv6 one
# (ioa_addr_in_range, addr_less_eq): so ::-<IPv6>, 0.0.0.0-0.0.0.0,
# 10.0.0.0-0.0.0.0 or 10.0.0.0-::1 would each match far more than it says,
# and in LEM_TURN_ALLOWED_PEERS open the relay to every private network. An
# IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d) end is refused
# too: it reads as bounded, but coturn compares it as IPv6, so on this IPv4
# relay it matches nothing.
range() {
  case "$1" in
    *[!0-9A-Fa-f.:-]* | -* | *- | *-*-*) echo "not one first-last range" && return 1 ;;
    *-*) ;;
    *) echo "not a first-last range" && return 1 ;;
  esac
  lo=${1%-*} hi=${1#*-}
  case "$lo" in *:*) flo=6 ;; *) flo=4 ;; esac
  case "$hi" in *:*) fhi=6 ;; *) fhi=4 ;; esac
  [ "$flo" = "$fhi" ] || { echo "its ends are of two families (coturn orders every IPv4 address below every IPv6 one)" && return 1; }
  if [ "$flo" = 4 ]; then
    { ipv4 "$lo" && ipv4 "$hi"; } || { echo "not two IPv4 addresses" && return 1; }
    a=$(v4int "$lo") b=$(v4int "$hi")
    { [ "$a" != 0 ] && [ "$b" != 0 ]; } || { echo "an end is 0.0.0.0, which coturn reads as no bound" && return 1; }
    [ "$a" -le "$b" ] || { echo "its first address is above its last" && return 1; }
  else
    { a=$(v6hex "$lo") && b=$(v6hex "$hi"); } || { echo "not two IPv6 addresses" && return 1; }
    zero=00000000000000000000000000000000
    { [ "$a" != "$zero" ] && [ "$b" != "$zero" ]; } || { echo "an end is ::, which coturn reads as no bound" && return 1; }
    # coturn compares an IPv4-mapped or IPv4-compatible range as IPv6, and
    # this relay is IPv4 only: ::ffff:10.0.0.0-::ffff:10.255.255.255 or
    # ::10.0.0.0-::10.255.255.255 would match no peer. ::1 is IPv6's
    # loopback, not an IPv4 address (:: is refused above).
    for e in "$a" "$b"; do
      case "$e" in
        00000000000000000000ffff*)
          echo "an end is IPv4-mapped (::ffff:a.b.c.d), which coturn compares as IPv6 and never matches an IPv4 peer: write it as IPv4" && return 1
          ;;
        00000000000000000000000000000001) ;;
        000000000000000000000000*)
          echo "an end is IPv4-compatible (::a.b.c.d), which coturn compares as IPv6 and never matches an IPv4 peer: write it as IPv4" && return 1
          ;;
      esac
    done
    hexle "$a" "$b" || { echo "its first address is above its last" && return 1; }
  fi
}

: "${LEM_TURN_REALM:?}" "${LEM_TURN_PUBLIC_IP:?}" "${LEM_TURN_PRIVATE_IP:?}"
total="${LEM_TURN_TOTAL_QUOTA:-160}"
ipv4 "$LEM_TURN_PUBLIC_IP" || fail "LEM_TURN_PUBLIC_IP is not an IPv4 address: $LEM_TURN_PUBLIC_IP"
ipv4 "$LEM_TURN_PRIVATE_IP" || fail "LEM_TURN_PRIVATE_IP is not an IPv4 address: $LEM_TURN_PRIVATE_IP"
# coturn allows external-ip's private part as a peer by itself: 0.0.0.0
# there would allow every peer.
[ "$(v4int "$LEM_TURN_PUBLIC_IP")" != 0 ] || fail "LEM_TURN_PUBLIC_IP is 0.0.0.0, which coturn reads as any address"
[ "$(v4int "$LEM_TURN_PRIVATE_IP")" != 0 ] || fail "LEM_TURN_PRIVATE_IP is 0.0.0.0, which coturn reads as any address: every peer would be allowed"
for r in ${LEM_TURN_DENIED_PEERS:-}; do
  why="$(range "$r")" || fail "LEM_TURN_DENIED_PEERS: $r: $why"
done
for r in ${LEM_TURN_ALLOWED_PEERS:-}; do
  why="$(range "$r")" || fail "LEM_TURN_ALLOWED_PEERS: $r: $why"
done
case "$LEM_TURN_REALM" in
  *[!A-Za-z0-9.-]* | "") fail "LEM_TURN_REALM is not a host name: $LEM_TURN_REALM" ;;
esac
case "$total" in
  *[!0-9]* | "") fail "LEM_TURN_TOTAL_QUOTA is not a number: $total" ;;
esac
[ "$total" -ge 48 ] && [ "$total" -le 840 ] || fail "LEM_TURN_TOTAL_QUOTA must be 48-840 (3 x user-quota, the relay port range): $total"
# A person has two relay handles (their own machines', and what is shared
# with them: ADR-0015 §8.4), so holds up to 2 x user-quota = 32: below 96
# one person can take a third of the relay or more. A configuration from
# before still starts (refusing it would take relay away on an update);
# it says so at every start.
if [ "$total" -lt 96 ]; then
  echo "coturn-entrypoint: warning: LEM_TURN_TOTAL_QUOTA $total is below 96: one person holds up to 32 allocations (2 relay handles x user-quota 16), so set it to 96 or more (docs/operations/coturn.md)" >&2
fi

secret_file=/run/secrets/turn-secret
[ -r "$secret_file" ] || fail "$secret_file is missing or unreadable (0600, uid 64534)"
secret="$(cat "$secret_file")"
case "$secret" in
  *[!A-Za-z0-9+/=_-]*) fail "$secret_file holds characters other than base64 or base64url" ;;
esac
[ "${#secret}" -ge 32 ] || fail "$secret_file is shorter than 32 characters"

ext="$LEM_TURN_PUBLIC_IP"
[ "$LEM_TURN_PUBLIC_IP" = "$LEM_TURN_PRIVATE_IP" ] || ext="$LEM_TURN_PUBLIC_IP/$LEM_TURN_PRIVATE_IP"

meter="${LEM_TURN_METER:-}"
cli=""
if [ "$meter" = 1 ]; then
  cli_file=/run/secrets/turn-cli-password
  [ -r "$cli_file" ] || fail "$cli_file is missing or unreadable (0600, uid 64534): the relay meter needs it"
  cli="$(cat "$cli_file")"
  case "$cli" in
    *[!A-Za-z0-9_-]*) fail "$cli_file holds characters other than base64url" ;;
  esac
  [ "${#cli}" -ge 32 ] || fail "$cli_file is shorter than 32 characters"
  [ -d /var/log/coturn ] && [ -w /var/log/coturn ] || fail "/var/log/coturn is not a writable directory (deploy/bin/lem-up makes it)"
fi

template="${1:?usage: coturn-entrypoint.sh <turnserver.conf template>}"
out=/tmp/turnserver.conf
umask 077
: >"$out"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    "#listening-ip="*) line="listening-ip=$LEM_TURN_PRIVATE_IP" ;;
    "#relay-ip="*) line="relay-ip=$LEM_TURN_PRIVATE_IP" ;;
    "#external-ip="*) line="external-ip=$ext" ;;
    "realm="*) line="realm=$LEM_TURN_REALM" ;;
    "static-auth-secret="*) line="static-auth-secret=$secret" ;;
    "total-quota="*) line="total-quota=$total" ;;
    "cert="*) line="cert=/etc/coturn/tls/turn.crt" ;;
    "pkey="*) line="pkey=/etc/coturn/tls/turn.key" ;;
    "log-file=stdout") [ "$meter" = 1 ] && line="log-file=/var/log/coturn/turn.log" ;;
  esac
  printf '%s\n' "$line" >>"$out"
done <"$template"
if [ "$meter" = 1 ]; then
  printf 'verbose\ncli\ncli-password=%s\n' "$cli" >>"$out"
fi
# Each range checked at the top (range()).
for r in ${LEM_TURN_DENIED_PEERS:-}; do
  printf 'denied-peer-ip=%s\n' "$r" >>"$out"
done
for r in ${LEM_TURN_ALLOWED_PEERS:-}; do
  printf 'allowed-peer-ip=%s\n' "$r" >>"$out"
done

# Every substitution took, and the template's placeholder secret is gone.
for want in "listening-ip=$LEM_TURN_PRIVATE_IP" "relay-ip=$LEM_TURN_PRIVATE_IP" "external-ip=$ext" \
  "realm=$LEM_TURN_REALM" "total-quota=$total" "cert=/etc/coturn/tls/turn.crt" "pkey=/etc/coturn/tls/turn.key"; do
  grep -qxF "$want" "$out" || fail "the template has no line for ${want%%=*}"
done
[ "$(grep -c '^static-auth-secret=' "$out")" = 1 ] || fail "the template must have exactly one static-auth-secret line"
if [ "$meter" = 1 ]; then
  grep -qxF "log-file=/var/log/coturn/turn.log" "$out" || fail "the template has no log-file=stdout line for the meter's log file"
elif grep -q '^cli' "$out"; then
  fail "the template opens coturn's CLI without a relay meter"
fi
! grep -q 'CHANGE-ME' "$out" || fail "a CHANGE-ME placeholder is left"
for f in /etc/coturn/tls/turn.crt /etc/coturn/tls/turn.key; do
  [ -r "$f" ] || fail "$f is missing: run deploy/bin/lem-renew first"
done
if [ "$meter" = 1 ]; then
  # The relay meter's list of this server's relay addresses: exactly the
  # relay-ip and external-ip just written (ADR-0006 §17 R8.20).
  printf '%s\n%s\n' "$LEM_TURN_PUBLIC_IP" "$LEM_TURN_PRIVATE_IP" >/var/log/coturn/relay-ips.new
  mv /var/log/coturn/relay-ips.new /var/log/coturn/relay-ips
fi
exec turnserver -c "$out"
