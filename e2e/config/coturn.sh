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
# the harness's 172.30.x/24 included). Every other line is the template's.
set -eu
: "${NET:?}" "${TURN_SECRET:?}"
IP="${NET}.12"
sed -e "s|^#listening-ip=.*|listening-ip=${IP}|" \
    -e "s|^#relay-ip=.*|relay-ip=${IP}|" \
    -e "s|^#external-ip=.*|external-ip=${IP}|" \
    -e "s|^realm=.*|realm=lem.test|" \
    -e "s|^static-auth-secret=.*|static-auth-secret=${TURN_SECRET}|" \
    -e "s|^cert=.*|cert=/certs/server.fullchain.crt|" \
    -e "s|^pkey=.*|pkey=/certs/server.key|" \
    -e "s|^#allowed-peer-ip=.*|allowed-peer-ip=${NET}.0-${NET}.255|" \
    /etc/coturn/turnserver.conf.template >/tmp/turnserver.conf
# Prove the template's option names against this coturn (control-live
# review 2, section 3): an option it does not know stops it here.
grep -q "^listening-ip=${IP}$" /tmp/turnserver.conf
grep -q "^allowed-peer-ip=" /tmp/turnserver.conf
exec turnserver -c /tmp/turnserver.conf --verbose
