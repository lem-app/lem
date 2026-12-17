#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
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
#   make-releases.sh SRC OUT [LEGACY_SRC [TMUX_SRC]]
#
# OUT/v0.1.0/, OUT/v0.2.0/: the manifest, its signature, install.sh and
# its signature, the tarballs (Linux ones too: the manifest requires them).
# OUT/legacy-0.0.3/: with LEGACY_SRC, v0.1.3's published source tarball,
# built by its own package.sh as version 0.0.3 (grammar v1, the engine's
# job under its old label) for e2e/macos/legacy-test.sh; delete after v0.2
# with internal/install/legacy.go.
# OUT/tmux-0.0.11/: with TMUX_SRC, v0.1.11's published source tarball, built
# by its own package.sh as version 0.0.11 (grammar v2, the last release that
# kept its terminals in tmux) for e2e/macos/tmux-test.sh.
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
# Three builds of three source trees at once: the tree's own releases (one
# after the other, sharing the build cache), v0.1.3's and v0.1.11's. Each
# writes its own directory of OUT and its own logs.
current() {
for v in 0.1.0 0.2.0; do
  d="$OUT/v$v"
  mkdir "$d"
  bash "$SRC/scripts/release/package.sh" "$SRC" "$d" "$v" \
    "$(printf '%040x' "$(printf '%s' "$v" | cksum | cut -d' ' -f1)")" "$DATE" "$EPOCH" >"$W/$v.log" 2>&1 ||
    { cat "$W/$v.log" >&2; exit 1; }
  rm -f "$d/SHA256SUMS" "$d/lem-$v-src.tar.gz"
  grep -q " lem_${v}_darwin_arm64.tar.gz\$" "$d/lem-release.txt" || { echo "no darwin tarball in v$v's manifest" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$d/lem-release.txt" -t "$(head -n 1 "$d/lem-release.txt") $v" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$d/install.sh" -t "lem install.sh v1 $v" >/dev/null
done
}
# The last release before the rename, as e2e/installer/make-releases.sh
# builds it (delete after v0.2).
legacy() {
if [ -n "${1:-}" ]; then
  mkdir "$W/legacy" "$OUT/legacy-0.0.3"
  tar -xzf "$1" -C "$W/legacy"
  lsrc="$(find "$W/legacy" -mindepth 1 -maxdepth 1 -type d)"
  bash "$lsrc/scripts/release/package.sh" "$lsrc" "$OUT/legacy-0.0.3" 0.0.3 "$(printf '%040x' 3)" "$DATE" "$EPOCH" \
    >"$W/legacy.log" 2>&1 || { cat "$W/legacy.log" >&2; exit 1; }
  rm -rf "$OUT/legacy-0.0.3/SHA256SUMS" "$OUT/legacy-0.0.3/lem-0.0.3-src.tar.gz" "$OUT/legacy-0.0.3/unreleased"
  head -n 1 "$OUT/legacy-0.0.3/lem-release.txt" | grep -qx 'lem-release v1' || { echo "the legacy release is not grammar v1" >&2; exit 1; }
  grep -q " lem_0.0.3_darwin_arm64.tar.gz\$" "$OUT/legacy-0.0.3/lem-release.txt" || { echo "no darwin tarball in the legacy release" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/lem-release.txt" -t "lem-release v1 0.0.3" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/install.sh" -t "lem install.sh v1 0.0.3" >/dev/null
fi
}
# The last release that kept its terminals in tmux, as e2e/installer/make-releases.sh builds it.
tmuxera() {
if [ -n "${1:-}" ]; then
  mkdir "$W/tmuxera" "$OUT/tmux-0.0.11"
  tar -xzf "$1" -C "$W/tmuxera"
  tsrc="$(find "$W/tmuxera" -mindepth 1 -maxdepth 1 -type d)"
  bash "$tsrc/scripts/release/package.sh" "$tsrc" "$OUT/tmux-0.0.11" 0.0.11 "$(printf '%040x' 11)" "$DATE" "$EPOCH" \
    >"$W/tmuxera.log" 2>&1 || { cat "$W/tmuxera.log" >&2; exit 1; }
  rm -rf "$OUT/tmux-0.0.11/SHA256SUMS" "$OUT/tmux-0.0.11/lem-0.0.11-src.tar.gz" "$OUT/tmux-0.0.11/unreleased"
  head -n 1 "$OUT/tmux-0.0.11/lem-release.txt" | grep -qx 'lem-release v2' || { echo "the tmux-era release is not grammar v2" >&2; exit 1; }
  grep -q " lem_0.0.11_darwin_arm64.tar.gz\$" "$OUT/tmux-0.0.11/lem-release.txt" || { echo "no darwin tarball in the tmux-era release" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/tmux-0.0.11/lem-release.txt" -t "lem-release v2 0.0.11" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/tmux-0.0.11/install.sh" -t "lem install.sh v1 0.0.11" >/dev/null
fi
}
current &
pc=$!
legacy "${3:-}" &
pl=$!
tmuxera "${4:-}" &
pt=$!
fail=0
wait "$pc" || { echo "the tree's own test releases failed" >&2; fail=1; }
wait "$pl" || { echo "the legacy release failed" >&2; fail=1; }
wait "$pt" || { echo "the tmux-era release failed" >&2; fail=1; }
[ "$fail" = 0 ] || exit 1
# The release server (the installer harness's fixture), for darwin/arm64:
# what serves these releases over HTTPS on 127.0.0.1 in the macOS jobs and
# in checks on a real Mac.
(cd "$SRC" && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -mod=vendor -trimpath -o "$OUT/fixture-darwin-arm64" ./e2e/installer/fixture)
chmod -R a+rX "$OUT"
ls -lR "$OUT"
