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
# One of the topology's resolvers. No upstream (no-resolv, no-hosts): a name
# not listed here is never forwarded anywhere, and every query is logged
# with its client address to /logs/<DNS_LOG>, which the egress checks read.
# EDGE_IP is the TLS terminator lem.test and every *.lem.test name, and
# every *.lemhost.test name (the resource origins on their own registrable
# domain, ADR-0013 §7.1), resolve to: the browsers' edge for dns, the engines' own edge for dns-engine (so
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
