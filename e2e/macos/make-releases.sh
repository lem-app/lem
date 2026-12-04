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
#
# ---------------------------------------------------------------------------
# Builds the macOS job's TEST releases, in docker/macos-test-release.
# Dockerfile only (the release builder's marker is required by package.sh).
# Each is made by the real pipeline (scripts/release/package.sh) as a
# lem_testkeys build listing the darwin/arm64 tarball (LEM_TEST_DARWIN=1),
# whose lem and install.sh pin TEST key A only, signed with real minisign
# using test key A (internal/release/testdata/minisign). Nothing here is a
# production key or a real release.
#
#   make-releases.sh SRC OUT [LEGACY_SRC]
#
# OUT/v0.1.0/, OUT/v0.2.0/: the manifest, its signature, install.sh and
# its signature, the tarballs (Linux ones too: the manifest requires them).
# OUT/legacy-0.0.3/: with LEGACY_SRC, v0.1.3's published source tarball,
# built by its own package.sh as version 0.0.3 (grammar v1, the engine's
# job under its old label) for e2e/macos/legacy-test.sh; delete after v0.2
# with internal/install/legacy.go.
# OUT/fixture-darwin-arm64: the HTTPS server for them (e2e/installer/fixture).
# ---------------------------------------------------------------------------

set -euo pipefail
SRC="$1"
OUT="$2"
KEYS="$SRC/internal/release/testdata/minisign"
KEY_A="$(sed -n 2p "$KEYS/test-a.pub")"
EPOCH=1764374400
DATE=2025-11-29
export LEM_BUILD_TAGS=lem_testkeys LEM_TEST_INSTALL_KEY="$KEY_A" LEM_TEST_DARWIN=1
W="$(mktemp -d)"
mkdir -p "$OUT"
for v in 0.1.0 0.2.0; do
  d="$OUT/v$v"
  mkdir "$d"
  bash "$SRC/scripts/release/package.sh" "$SRC" "$d" "$v" \
    "$(printf '%040x' "$(printf '%s' "$v" | cksum | cut -d' ' -f1)")" "$DATE" "$EPOCH" >"$W/$v.log" 2>&1 ||
    { cat "$W/$v.log" >&2; exit 1; }
  rm -f "$d/SHA256SUMS" "$d/lem-$v-src.tar.gz"
  grep -q " lem_${v}_darwin_arm64.tar.gz\$" "$d/lem-release.txt" || { echo "no darwin tarball in v$v's manifest" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$d/lem-release.txt" -t "lem-release v2 $v" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$d/install.sh" -t "lem install.sh v1 $v" >/dev/null
done
# The last release before the rename, as e2e/installer/make-releases.sh
# builds it (delete after v0.2).
if [ -n "${3:-}" ]; then
  mkdir "$W/legacy" "$OUT/legacy-0.0.3"
  tar -xzf "$3" -C "$W/legacy"
  lsrc="$(find "$W/legacy" -mindepth 1 -maxdepth 1 -type d)"
  bash "$lsrc/scripts/release/package.sh" "$lsrc" "$OUT/legacy-0.0.3" 0.0.3 "$(printf '%040x' 3)" "$DATE" "$EPOCH" \
    >"$W/legacy.log" 2>&1 || { cat "$W/legacy.log" >&2; exit 1; }
  rm -rf "$OUT/legacy-0.0.3/SHA256SUMS" "$OUT/legacy-0.0.3/lem-0.0.3-src.tar.gz" "$OUT/legacy-0.0.3/unreleased"
  head -n 1 "$OUT/legacy-0.0.3/lem-release.txt" | grep -qx 'lem-release v1' || { echo "the legacy release is not grammar v1" >&2; exit 1; }
  grep -q " lem_0.0.3_darwin_arm64.tar.gz\$" "$OUT/legacy-0.0.3/lem-release.txt" || { echo "no darwin tarball in the legacy release" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/lem-release.txt" -t "lem-release v1 0.0.3" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/install.sh" -t "lem install.sh v1 0.0.3" >/dev/null
fi
# The release server (the installer harness's fixture), for darwin/arm64:
# what serves these releases over HTTPS on 127.0.0.1 in the macOS jobs, and
# in the owner's checks on a real Mac (docs/macos/manual-checks.md).
(cd "$SRC" && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -mod=vendor -trimpath -o "$OUT/fixture-darwin-arm64" ./e2e/installer/fixture)
chmod -R a+rX "$OUT"
ls -lR "$OUT"
