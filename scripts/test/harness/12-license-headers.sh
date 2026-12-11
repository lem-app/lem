#!/usr/bin/env bash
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
# ---------------------------------------------------------------------------
# Harness tests, section 12: license-headers.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 12. licence headers: an imported file keeps its own ---------------------------------
not() { ! "$@"; }
H=/tmp/ht/headers
rm -rf "$H"
mkdir -p "$H/scripts" "$H/third_party/bitbang"
cp scripts/check-license-headers.sh "$H/scripts/"
hgit() { (cd "$H" && PATH=/usr/bin:/bin git "$@") >/dev/null 2>&1; }
headers() { (cd "$H" && PATH=/usr/bin:/bin bash scripts/check-license-headers.sh) >/dev/null 2>&1; }
echo up.go >"$H/third_party/bitbang/imported-paths.txt"
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/up.go"
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage lem\n' >"$H/lem.go"
hgit init -q && hgit add -A
check "license headers: Lem's file with it, the imported one without, pass" headers
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage up\n' >"$H/up.go"
check "license headers: an AGPL header on an imported file fails" not headers
printf 'package lem\n' >"$H/lem.go"
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/up.go"
check "license headers: a Lem file without it fails" not headers

