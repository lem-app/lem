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
# The bundle test's throwaway PKI for the world around the bundle (never
# for the bundle itself: its certificates are lego's, from pebble): one CA,
# a leaf for the fake IdP's TLS front (idp.<zone>) and one for pebble's ACME
# endpoint (pebble.<zone>). The CA key is deleted once both are signed.
# scripts/bundle-test.sh later appends pebble's root to /certs/ca.crt, which
# the engines and the probe trust. Also makes the shared logs directory, as
# e2e/config/gen-certs.sh does.
set -eu
: "${ZONE:?}"
cd /certs
if [ -s ca.crt ]; then
  echo "world-certs: already present"
  exit 0
fi
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
  -subj "/O=Lem bundle test throwaway CA/CN=Lem bundle test root" -keyout ca.key -out ca.crt 2>/dev/null
for name in idp pebble; do
  openssl req -newkey rsa:2048 -nodes -sha256 -subj "/CN=$name.$ZONE" -keyout "$name.key" -out "$name.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s.%s\nextendedKeyUsage=serverAuth\n' "$name" "$ZONE" >"$name.ext"
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -sha256 \
    -extfile "$name.ext" -out "$name.crt" 2>/dev/null
  rm -f "$name.csr" "$name.ext"
done
cp ca.crt world-ca.crt
rm -f ca.key ca.srl
chmod 0644 ./*
mkdir -p /logs/ctl
chmod 1777 /logs /logs/ctl
echo "world-certs: generated"
