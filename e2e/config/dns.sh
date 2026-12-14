#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# One of the topology's resolvers. No upstream (no-resolv, no-hosts): a name
# not listed here is never forwarded anywhere, and every query is logged
# with its client address to /logs/<DNS_LOG>, which the egress checks read.
# EDGE_IP is the TLS terminator lem.test and every *.lem.test name, and
# every *.lemhost.test name (the resource origins on their own registrable
# domain), resolve to: the browsers' edge for dns, the engines' own edge for dns-engine (so
# the engines' control channel can blip without touching signaling).
# upstream.test names a machine's own loopback, which a page must not be
# able to make the engine's proxy dial (TestProxyTargetCannotBeChosen).
set -eu
umask 022 # the probe reads the query logs
: "${NET:?}" "${EDGE_IP:?}" "${DNS_LOG:?}"
cat >/etc/dnsmasq.conf <<EOF
no-resolv
no-hosts
log-queries
log-facility=/logs/${DNS_LOG}
address=/lem.test/${EDGE_IP}
address=/lemhost.test/${EDGE_IP}
address=/evil.test/${NET}.10
host-record=turn.test,${NET}.12
host-record=upstream.test,127.0.0.1
EOF
# Readable by the suites (dnsmasq would create it 0640).
touch "/logs/${DNS_LOG}"
chmod 0644 "/logs/${DNS_LOG}"
exec dnsmasq --keep-in-foreground --user=root --conf-file=/etc/dnsmasq.conf
