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
# Throwaway PKI for one harness run, written to /certs (a volume removed at
# teardown). Nothing here is ever committed. One leaf covers the dashboard
# (app.lem.test), the resource origins in both layouts, one level as the
# runtime labels need (*.lemhost.test, another registrable domain than the
# dashboard's: the default, as the hosted service's lemhosted.app; and
# *.u.lem.test, the same-site self-host layout of the samesite lane), the
# fake issuers (idp.lem.test, github.lem.test), evil.test and turn.test. The
# CA key is deleted as soon as the leaf is signed.

set -eu
cd /certs
if [ -s ca.crt ]; then
  echo "certs: already present"
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem e2e throwaway CA/CN=Lem e2e root" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=lem.test" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:app.lem.test,DNS:*.lemhost.test,DNS:*.u.lem.test,DNS:idp.lem.test,DNS:github.lem.test,DNS:evil.test,DNS:turn.test\nextendedKeyUsage=serverAuth\n' >server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile server.ext -out server.crt 2>/dev/null
cat server.crt ca.crt >server.fullchain.crt
rm -f ca.key ca.srl server.csr server.ext
chmod 644 ./*
echo "certs: generated"
