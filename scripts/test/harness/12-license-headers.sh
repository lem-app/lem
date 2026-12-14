#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 12: license-headers.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 12. licence headers: a BitBang-derived file keeps its own ---------------------------
not() { ! "$@"; }
H=/tmp/ht/headers
rm -rf "$H"
up=internal/engine/auth/pin.go
mkdir -p "$H/scripts" "$H/${up%/*}"
cp scripts/check-license-headers.sh "$H/scripts/"
hgit() { (cd "$H" && PATH=/usr/bin:/bin git "$@") >/dev/null 2>&1; }
headers() { (cd "$H" && PATH=/usr/bin:/bin bash scripts/check-license-headers.sh) >/dev/null 2>&1; }
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/$up"
short='// SPDX-License-Identifier: AGPL-3.0-or-later\n// Copyright (c) 2025 Lem\n'
printf "$short\npackage lem\n" >"$H/lem.go"
hgit init -q && hgit add -A
check "license headers: Lem's file with it, the BitBang-derived one without, pass" headers
printf "$short//\n// This file is part of %s.\n//\n// Lem is free software: see the GNU Affero General Public License.\n\npackage lem\n" Lem >"$H/lem.go"
check "license headers: the long notice fails" not headers
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage lem\n' >"$H/lem.go"
check "license headers: the SPDX line without the copyright line fails" not headers
printf "$short\npackage lem\n" >"$H/lem.go"
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage up\n' >"$H/$up"
check "license headers: an AGPL header on a BitBang-derived file fails" not headers
printf 'package lem\n' >"$H/lem.go"
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/$up"
check "license headers: a Lem file without it fails" not headers

