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
# Entry point of the ADR-0015 measurement container (scripts/panes-measure.sh),
# on an internal network with no route out. Everything runs here: a
# throwaway CA and one leaf; dnsmasq as the only resolver (app.lem.test and
# every *.lemhost.test label to the fake CP on 127.0.0.1, the fixture's
# fxdash.test and *.fxlabel.test to 127.0.0.2); the fake host and the fake
# CP (the dashboard and runtime as built from this checkout) with labels on
# lemhost.test, another site than the dashboard's; Xvfb for headed
# browsers; then the runtime harness's own entry point, which trusts the CA.
set -eu
IP="$(hostname -i | awk '{print $1}')"
LOGS=/rt/tests/results/panes-logs
mkdir -p "$LOGS" /certs
cd /certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem measurement throwaway CA/CN=Lem panes measurement root" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=lem.test" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:app.lem.test,DNS:*.lemhost.test,DNS:fxdash.test,DNS:*.fxlabel.test\nextendedKeyUsage=serverAuth\n' >server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile server.ext -out server.crt 2>/dev/null
cat server.crt ca.crt >server.fullchain.crt
rm -f ca.key ca.srl server.csr server.ext

dnsmasq --no-resolv --no-hosts --listen-address=127.0.0.1 --bind-interfaces --user=root \
  --address=/lem.test/127.0.0.1 --address=/lemhost.test/127.0.0.1 \
  --address=/fxdash.test/127.0.0.2 --address=/fxlabel.test/127.0.0.2
printf 'nameserver 127.0.0.1\n' >/etc/resolv.conf

CP_CONTROL_URL=ws://127.0.0.1:8090/v1/engine/control CP_ORIGIN=https://app.lem.test \
  TURN_PUBLIC_IP="$IP" MACHINES=m_01JDX5Q0Z8K3M4N5P6R7S8T9MA,m_01JDX5Q0Z8K3M4N5P6R7S8T9MB fakehost >"$LOGS/fakehost.log" 2>&1 &
SUFFIX="${PANES_LABEL_SUFFIX:-lemhost.test}"
RT_LABEL_SUFFIX="$SUFFIX" TURN_URL="turn:$IP:3478?transport=udp" HOST_API=http://127.0.0.1:8091 \
  node /srv/fakecp/server.mjs >"$LOGS/fakecp.log" 2>&1 &

# Ready when the fake CP answers and has both machines' keys.
i=0
until node -e "require('https').get({host:'127.0.0.1',port:443,path:'/__rt/state',headers:{host:'app.lem.test'},rejectUnauthorized:false},(r)=>{let b='';r.on('data',(c)=>b+=c);r.on('end',()=>{try{process.exit(JSON.parse(b).hosts.length===2?0:1)}catch{process.exit(1)}})}).on('error',()=>process.exit(1))"; do
  i=$((i + 1))
  [ "$i" -lt 120 ] || { echo "panes-measure: the fakes did not start" >&2; cat "$LOGS"/*.log >&2; exit 1; }
  sleep 0.5
done

if [ "${PANES_HEADLESS:-}" != 1 ]; then
  Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp >"$LOGS/xvfb.log" 2>&1 &
  export DISPLAY=:99
  sleep 1
fi

export RT_LABEL_SUFFIX="$SUFFIX" HOST_API=http://127.0.0.1:8091
cd /rt/tests
exec playwright-entry.sh pnpm exec playwright test -c measure-panes/playwright.config.ts "$@"
