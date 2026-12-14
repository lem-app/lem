#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Entry point of the Playwright container. The CA is made fresh for every
# run, so it can only be trusted at start-up: system store (WebKit),
# Chromium's NSS database, and Node. Firefox cannot be made to trust it; see
# the firefox project in e2e/tests/playwright.config.ts.
set -eu
CA=/certs/ca.crt
[ -s "$CA" ] || { echo "playwright-entry: $CA missing" >&2; exit 1; }

cp "$CA" /usr/local/share/ca-certificates/lem-e2e-ca.crt
update-ca-certificates >/dev/null 2>&1

mkdir -p "$HOME/.pki/nssdb"
certutil -d "sql:$HOME/.pki/nssdb" -N --empty-password 2>/dev/null || true
certutil -d "sql:$HOME/.pki/nssdb" -A -t "C,," -n lem-e2e-ca -i "$CA"

export NODE_EXTRA_CA_CERTS="$CA"
exec "$@"
