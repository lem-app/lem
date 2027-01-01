#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# coturn-edge.sh MS: until the container ends, another coturn in it, on port 3000 + MS, whose relay
# threads began MS into a second (coturn-clock.c). Run in coturn's container.
set -eu
at="$1" port=$((3000 + $1))
[ ! -e "/tmp/turnserver-$at.conf" ] || exit 0 # it is up
sed -e '/^cli/d' -e "s|^listening-port=.*|listening-port=$port|" -e '/^tls-listening-port=/d' \
  -e "s|^min-port=.*|min-port=$((50000 + at))|" -e "s|^max-port=.*|max-port=$((50099 + at))|" \
  -e "s|^log-file=.*|log-file=/logs/coturn-$at.log|" /tmp/turnserver.conf >"/tmp/turnserver-$at.conf"
printf 'no-tls\npidfile=/tmp/turnserver-%s.pid\n' "$at" >>"/tmp/turnserver-$at.conf"
# A copy has no file capability, with which nothing is preloaded.
cp /usr/bin/turnserver "/tmp/turnserver-$at"
COTURN_CLOCK_MS="$at" LD_PRELOAD=/usr/local/lib/coturn-clock.so setsid "/tmp/turnserver-$at" -c "/tmp/turnserver-$at.conf" --verbose >/dev/null 2>&1 </dev/null &
for _ in $(seq 100); do
  ! grep -qs 'Total relay threads' "/logs/coturn-$at.log" || exit 0
  sleep 0.1
done
echo "coturn-edge: coturn did not start" >&2
exit 1
