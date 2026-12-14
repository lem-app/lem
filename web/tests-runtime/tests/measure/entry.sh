#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Entry point of the own-tab measurement container (scripts/own-tab-measure.sh),
# which runs on an internal network with no route out: a throwaway CA and one leaf for the
# fixture's names, those names pointed at 127.0.0.1 (the fixture server in
# the test process, measure/fixture.ts), then the runtime harness's own
# entry point, which trusts the CA (system store for WebKit, NSS for
# Chromium; Firefox runs with certificate errors overridden).
set -eu
mkdir -p /certs
cd /certs
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem measurement throwaway CA/CN=Lem measurement root" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=lemhost.test" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:*.lemhost.test,DNS:app.lem.test,DNS:evil.test\nextendedKeyUsage=serverAuth\n' >server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile server.ext -out server.crt 2>/dev/null
cat server.crt ca.crt >server.fullchain.crt
rm -f ca.key ca.srl server.csr server.ext

# The names of measure/fixture.ts.
core=measurecoreaaaaaaaaa
hcore=hostilecoreaaaaaaaaa
printf '127.0.0.1 t%s.lemhost.test a%s.lemhost.test r%s.lemhost.test t%s.lemhost.test a%s.lemhost.test app.lem.test evil.test\n' \
  "$core" "$core" "$core" "$hcore" "$hcore" >>/etc/hosts

cd /rt/tests
exec playwright-entry.sh pnpm exec playwright test -c measure/playwright.config.ts "$@"
