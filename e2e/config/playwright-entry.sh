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
