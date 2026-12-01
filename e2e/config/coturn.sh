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
# coturn from the shipped template (deploy/coturn/turnserver.conf), with
# only the lines it marks CHANGE filled in for the run: this host's
# address, the realm, the control plane's secret, the TLS pair, and the
# run's subnet allowed as a peer (the template denies every private range,
# the harness's 172.30.x/24 included), and the log also written to the
# shared logs volume, where the probe and the relay meter read it
# (TestCoturn; ADR-0006 Appendix C). Every other line is the template's.
# The relay meter's additions are the deployment's (deploy/turn/
# coturn-entrypoint.sh with a CLI password): the telnet CLI on loopback,
# which only the meter, in this container's network namespace, reaches.
set -eu
: "${NET:?}" "${TURN_SECRET:?}" "${TURN_CLI_PASSWORD:?}"
IP="${NET}.12"
sed -e "s|^#listening-ip=.*|listening-ip=${IP}|" \
    -e "s|^#relay-ip=.*|relay-ip=${IP}|" \
    -e "s|^#external-ip=.*|external-ip=${IP}|" \
    -e "s|^realm=.*|realm=lem.test|" \
    -e "s|^static-auth-secret=.*|static-auth-secret=${TURN_SECRET}|" \
    -e "s|^cert=.*|cert=/certs/server.fullchain.crt|" \
    -e "s|^pkey=.*|pkey=/certs/server.key|" \
    -e "s|^#allowed-peer-ip=.*|allowed-peer-ip=${NET}.0-${NET}.255|" \
    -e "s|^log-file=stdout$|log-file=/logs/coturn.log|" \
    /etc/coturn/turnserver.conf.template >/tmp/turnserver.conf
printf 'cli\ncli-password=%s\n' "$TURN_CLI_PASSWORD" >>/tmp/turnserver.conf
# The substitutions took. coturn only warns about an option it does not
# know ("Bad configuration format"); the probe fails on that line.
grep -q "^listening-ip=${IP}$" /tmp/turnserver.conf
grep -q "^allowed-peer-ip=" /tmp/turnserver.conf
grep -q "^log-file=/logs/coturn.log$" /tmp/turnserver.conf
# The relay meter's list of this server's relay addresses, as the
# deployment's entrypoint writes it (relay-ip and external-ip).
printf '%s\n' "$IP" >/logs/relay-ips
exec turnserver -c /tmp/turnserver.conf --verbose
