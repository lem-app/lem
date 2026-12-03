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
# Machine c's home router (e2e/README.md, "Machine c"): a NAT between its
# network (LAN, as a VM's or a home network is) and the topology's (NET,
# the internet here), where the control plane, coturn and the browsers are.
#
#   nat.sh router        the router: forwarding, masquerade (Linux's, so
#                        endpoint-independent mapping, address- and
#                        port-dependent filtering, as most home routers),
#                        and no traffic at all between the LAN and the
#                        browsers (.30) or the probe (.31): no direct path.
#   nat.sh route         run once in machine c's network namespace: its
#                        default route is the router.
#   nat.sh udp blocked   no UDP from the LAN but DNS to dns-engine: the
#                        machine reaches coturn over TCP (turns: on 443)
#                        only, as a network that lets only TCP out does.
#   nat.sh udp open      UDP out again (the default).
set -eu
: "${NET:?}" "${LAN:?}"

iface() {
  ip -o -4 addr show | awk -v ip="$1" '{ split($4, a, "/"); if (a[1] == ip) print $2 }'
}

case "${1:-}" in
  router)
    wan="$(iface "$NET.4")"
    lan="$(iface "$LAN.4")"
    [ -n "$wan" ] && [ -n "$lan" ] || { echo "nat: no interface for $NET.4 or $LAN.4" >&2; ip -o -4 addr show >&2; exit 1; }
    [ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || { echo "nat: ip_forward is off" >&2; exit 1; }
    iptables -t nat -A POSTROUTING -s "$LAN.0/24" -o "$wan" -j MASQUERADE
    iptables -N lem_udp
    iptables -A FORWARD -s "$LAN.0/24" -j lem_udp
    for peer in "$NET.30" "$NET.31"; do
      iptables -A FORWARD -s "$LAN.0/24" -d "$peer" -j DROP
      iptables -A FORWARD -s "$peer" -d "$LAN.0/24" -j DROP
    done
    iptables -A FORWARD -i "$lan" -o "$wan" -j ACCEPT
    iptables -A FORWARD -i "$wan" -o "$lan" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    iptables -P FORWARD DROP
    echo "nat: $LAN.0/24 ($lan) masqueraded to $NET.4 ($wan); nothing between it and $NET.30, $NET.31"
    exec sleep 2147483647
    ;;
  route)
    ip route replace default via "$LAN.4"
    ip route show
    ;;
  udp)
    iptables -F lem_udp
    case "${2:-}" in
      blocked)
        iptables -A lem_udp -p udp -d "$NET.3" --dport 53 -j RETURN
        iptables -A lem_udp -p udp -j DROP
        ;;
      open) ;;
      *) echo "usage: nat.sh udp blocked|open" >&2; exit 2 ;;
    esac
    echo "nat: UDP from $LAN.0/24 $2"
    ;;
  *)
    echo "usage: nat.sh router | route | udp blocked|open" >&2
    exit 2
    ;;
esac
