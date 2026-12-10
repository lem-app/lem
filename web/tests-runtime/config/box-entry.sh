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
# Entry point of a box (the runtime harness Dockerfile's target box:
# scripts/rt-box.sh, scripts/preview.sh), on an internal network of its own
# with no route out. The runtime harness's topology (compose.yaml) in one
# container: the same throwaway PKI as config/gen-certs.sh, dnsmasq as the
# only resolver (lem.test and evil.test to the fake CP on 127.0.0.1), the
# fake host and the fake CP (the dashboard and runtime as built from this
# checkout), then the harness's own entry point, which trusts the CA, and
# `playwright test` with this script's arguments. The fakes' logs go to
# results/box-logs/.
set -eu
IP="$(hostname -i | awk '{print $1}')"
LOGS=/rt/tests/results/box-logs
mkdir -p "$LOGS" /certs
cd /certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem box throwaway CA/CN=Lem box root" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=lem.test" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:lem.test,DNS:*.lem.test,DNS:*.u.lem.test,DNS:evil.test\nextendedKeyUsage=serverAuth\n' >server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile server.ext -out server.crt 2>/dev/null
cat server.crt ca.crt >server.fullchain.crt
rm -f ca.key ca.srl server.csr server.ext

dnsmasq --no-resolv --no-hosts --listen-address=127.0.0.1 --bind-interfaces --user=root \
  --address=/lem.test/127.0.0.1 --address=/evil.test/127.0.0.1
printf 'nameserver 127.0.0.1\n' >/etc/resolv.conf

CP_CONTROL_URL=ws://127.0.0.1:8090/v1/engine/control CP_ORIGIN=https://app.lem.test \
  TURN_PUBLIC_IP="$IP" MACHINES=m_01JDX5Q0Z8K3M4N5P6R7S8T9MA,m_01JDX5Q0Z8K3M4N5P6R7S8T9MB fakehost >"$LOGS/fakehost.log" 2>&1 &
TURN_URL="turn:$IP:3478?transport=udp" HOST_API=http://127.0.0.1:8091 \
  node /srv/fakecp/server.mjs >"$LOGS/fakecp.log" 2>&1 &

export HOST_API=http://127.0.0.1:8091
cd /rt/tests
# lib/global-setup.ts waits for the fake CP and both machines.
exec playwright-entry.sh pnpm exec playwright test "$@"
