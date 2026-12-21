#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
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
#   nat.sh cut on        the machine's media path cut both ways: every flow
#                        between it and coturn or the browsers open now is
#                        dropped, new ones pass (a network change).
#   nat.sh cut all       nothing between it and coturn (an outage).
#   nat.sh cut off       the cut undone.
#   nat.sh direct on|off a direct path between the LAN and the browsers
#                        (.30), and none again (the default).
#   nat.sh delay MS      every packet through the router held MS ms each
#                        way, so the machine's round trip grows by twice
#                        that, as over a distant relay; 0 takes it away.
#   nat.sh toward MS     run once in another container's network namespace
#                        (the dashboard's edge, coturn): what it sends to the
#                        browsers (.30) held MS ms, so that round trip grows
#                        by MS. Its other traffic is untouched; 0 undoes it.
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
    # Nothing between the LAN and the browsers or the probe, in a chain of
    # its own so that `direct on` can lift the browsers' rule alone.
    iptables -N lem_peers
    iptables -A FORWARD -j lem_peers
    for peer in "$NET.30" "$NET.31"; do
      iptables -A lem_peers -s "$LAN.0/24" -d "$peer" -j DROP
      iptables -A lem_peers -s "$peer" -d "$LAN.0/24" -j DROP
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
  cut)
    # Machine c's media path, cut both ways at its router. Its
    # media are its flows to coturn ($NET.12): its turn: and turns:
    # allocations, and on 'auto' its server-reflexive path to the browser's
    # relay; and with `direct on`, its flows to the browsers ($NET.30). The
    # engine's control channel (edge-engine) and DNS are other flows,
    # untouched, so a restart can still be signalled.
    #   on   a network change: every media flow open now is dropped both
    #        ways from here on (marked 1 in conntrack, and marked packets
    #        dropped first in FORWARD, before the ESTABLISHED accept, which
    #        an appended rule would never get past); a flow opened after
    #        it (a restart's new sockets) passes.
    #   all  an outage: every packet between the machine and coturn,
    #        whatever its flow, dropped both ways.
    #   off  both undone.
    c="$LAN.23"
    case "${2:-}" in
      on)
        iptables -C FORWARD -m connmark --mark 1 -j DROP 2>/dev/null ||
          iptables -I FORWARD 1 -m connmark --mark 1 -j DROP
        n=0
        for dst in "$NET.12" "$NET.30"; do
          k="$(conntrack -U --orig-src "$c" --orig-dst "$dst" -m 1 2>&1 >/dev/null | sed -n 's/.* \([0-9][0-9]*\) flow entr.*/\1/p')"
          n=$((n + ${k:-0}))
        done
        # Nothing to cut is a spec's mistake, never a cut.
        [ "$n" -gt 0 ] || { echo "nat: cut: no flow between $c and $NET.12 or $NET.30" >&2; exit 1; }
        echo "nat: cut: $n flows between $c and $NET.12 or $NET.30 dropped both ways"
        ;;
      all)
        for r in "-s $c -d $NET.12" "-s $NET.12 -d $c"; do
          # shellcheck disable=SC2086 # the rule's words
          iptables -C FORWARD $r -j DROP 2>/dev/null || iptables -I FORWARD 1 $r -j DROP
        done
        echo "nat: cut: everything between $c and $NET.12 dropped both ways"
        ;;
      off)
        while iptables -D FORWARD -m connmark --mark 1 -j DROP 2>/dev/null; do :; done
        for r in "-s $c -d $NET.12" "-s $NET.12 -d $c"; do
          # shellcheck disable=SC2086 # the rule's words
          while iptables -D FORWARD $r -j DROP 2>/dev/null; do :; done
        done
        conntrack -U --orig-src "$c" -m 0 >/dev/null 2>&1 || true
        echo "nat: cut off"
        ;;
      *) echo "usage: nat.sh cut on|all|off" >&2; exit 2 ;;
    esac
    ;;
  direct)
    # A direct path between the machine and the browsers (.30), as a home
    # router that lets a peer-to-peer path through: the router's rule
    # between them lifted, so the machine's own packets to a browser go
    # out masqueraded (the same mapping its server-reflexive candidate
    # names) and the browser's come back on that flow. The probe (.31)
    # stays out of reach. `direct off` puts the rule back.
    case "${2:-}" in
      on)
        while iptables -D lem_peers -s "$LAN.0/24" -d "$NET.30" -j DROP 2>/dev/null; do :; done
        while iptables -D lem_peers -s "$NET.30" -d "$LAN.0/24" -j DROP 2>/dev/null; do :; done
        echo "nat: a direct path between $LAN.0/24 and $NET.30"
        ;;
      off)
        iptables -C lem_peers -s "$LAN.0/24" -d "$NET.30" -j DROP 2>/dev/null ||
          iptables -I lem_peers 1 -s "$LAN.0/24" -d "$NET.30" -j DROP
        iptables -C lem_peers -s "$NET.30" -d "$LAN.0/24" -j DROP 2>/dev/null ||
          iptables -I lem_peers 1 -s "$NET.30" -d "$LAN.0/24" -j DROP
        echo "nat: no direct path between $LAN.0/24 and $NET.30"
        ;;
      *) echo "usage: nat.sh direct on|off" >&2; exit 2 ;;
    esac
    ;;
  delay)
    ms="${2:-}"
    case "$ms" in
      '' | *[!0-9]*) echo "usage: nat.sh delay MS" >&2; exit 2 ;;
    esac
    for i in "$(iface "$NET.4")" "$(iface "$LAN.4")"; do
      if [ "$ms" = 0 ]; then
        tc qdisc del dev "$i" root 2>/dev/null || true
      else
        tc qdisc replace dev "$i" root netem delay "${ms}ms" limit 100000
      fi
    done
    echo "nat: ${ms} ms each way"
    ;;
  toward)
    ms="${2:-}"
    case "$ms" in
      '' | *[!0-9]*) echo "usage: nat.sh toward MS" >&2; exit 2 ;;
    esac
    i="$(ip -o route get "$NET.30" | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
    [ -n "$i" ] || { echo "nat: no interface toward $NET.30" >&2; exit 1; }
    tc qdisc del dev "$i" root 2>/dev/null || true
    if [ "$ms" != 0 ]; then
      # A band nothing falls into by itself: the filter alone sends to it.
      tc qdisc add dev "$i" root handle 1: prio bands 4 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
      tc qdisc add dev "$i" parent 1:4 handle 40: netem delay "${ms}ms" limit 100000
      tc filter add dev "$i" parent 1: protocol ip prio 1 u32 match ip dst "$NET.30/32" flowid 1:4
    fi
    echo "nat: ${ms} ms more toward $NET.30 on $i"
    ;;
  *)
    echo "usage: nat.sh router | route | udp blocked|open | cut on|all|off | direct on|off | delay MS | toward MS" >&2
    exit 2
    ;;
esac
