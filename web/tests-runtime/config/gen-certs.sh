#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Throwaway PKI for one runtime-harness run, written to /certs (a volume removed at
# teardown). Nothing here is ever committed. One leaf covers lem.test, *.lem.test, the
# one-level wildcard the runtime's label origins need, evil.test and
# turn.test. The CA key is deleted as soon as the leaf is signed.
set -eu
cd /certs
if [ -s ca.crt ]; then
  echo "certs: already present"
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem runtime-harness throwaway CA/CN=Lem runtime-harness root" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=lem.test" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:lem.test,DNS:*.lem.test,DNS:*.u.lem.test,DNS:evil.test\nextendedKeyUsage=serverAuth\n' >server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 2 -sha256 -extfile server.ext -out server.crt 2>/dev/null
cat server.crt ca.crt >server.fullchain.crt
rm -f ca.key ca.srl server.csr server.ext
chmod 644 ./*
echo "certs: generated"
