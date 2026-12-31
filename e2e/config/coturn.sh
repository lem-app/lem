#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# coturn from the shipped template (deploy/coturn/turnserver.conf), with
# only the lines it marks CHANGE filled in for the run: this host's
# address, the realm, the control plane's secret, the TLS pair, and the
# run's subnet allowed as a peer (the template denies every private range,
# the harness's own included), and the log also written to the
# shared logs volume, where the probe and the relay meter read it
# (TestCoturn). Every other line is the template's, but for stale-nonce: 3600 s
# here and 600 s in production. coturn refuses a request under an older nonce,
# and a browser asks only once to give a closed page's allocation back: closed
# just after the 600 s, as the soak of e2e/tests/specs/long.spec.ts was, the page
# leaves it to expire, and its test fails. No test here is of that expiry.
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
    -e "s|^stale-nonce=.*|stale-nonce=3600|" \
    -e "s|^log-file=stdout$|log-file=/logs/coturn.log|" \
    /etc/coturn/turnserver.conf.template >/tmp/turnserver.conf
printf 'cli\ncli-password=%s\n' "$TURN_CLI_PASSWORD" >>/tmp/turnserver.conf
# The substitutions took. coturn only warns about an option it does not
# know ("Bad configuration format"); the probe fails on that line.
grep -q "^listening-ip=${IP}$" /tmp/turnserver.conf
grep -q "^allowed-peer-ip=" /tmp/turnserver.conf
grep -q "^log-file=/logs/coturn.log$" /tmp/turnserver.conf
grep -q "^stale-nonce=3600$" /tmp/turnserver.conf
# The relay meter's list of this server's relay addresses, as the
# deployment's entrypoint writes it (relay-ip and external-ip).
printf '%s\n' "$IP" >/logs/relay-ips
exec turnserver -c /tmp/turnserver.conf --verbose
