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
# Builds every release asset of one commit (ADR-0005 §4), INSIDE the
# pinned release-builder image only (docker/release.Dockerfile, or a test
# image that pins the same Go image): never on a host. No network: the
# source tree carries vendor/ (go mod vendor), and GOPROXY=off.
#
#   package.sh SRC OUT VERSION COMMIT DATE EPOCH [DASHBOARD_DIST [ADMIN_DIST]]
#
#   SRC        the source tree: `git archive` of COMMIT plus vendor/
#   OUT        an empty directory for the assets
#   VERSION    X.Y.Z (no v)
#   COMMIT     the 40-hex commit
#   DATE       the commit's date, YYYY-MM-DD (UTC): the manifest's date
#   EPOCH      the commit's time (SOURCE_DATE_EPOCH): every tar mtime
#   DASHBOARD_DIST  the built dashboard (vite build): with it, the
#              control-plane tarball is built too (ADR-0005 Q7)
#   ADMIN_DIST the built admin pages (vite build --config
#              vite.admin.config.ts, ADR-0012 §4): the tarball's
#              share/admin; only with DASHBOARD_DIST
#
# LEM_BUILD_TAGS: empty for a release. Test releases (the installer
# harness) set lem_testkeys, which pins test keys only; scripts/release-
# build.sh refuses to build with any tag (R-11).
#
# What it writes into OUT:
#   lem-V-src.tar.gz            the source tree, which everything below is
#                               then built from (extracted afresh)
#   lem_V_linux_{amd64,arm64}.tar.gz
#   lem_V_darwin_arm64.tar.gz   only when DARWIN_IN_RELEASE=1 (below; 0
#                               until the owner's checks on a real Mac), or
#                               in a test-key build with LEM_TEST_DARWIN=1;
#                               otherwise it is built into unreleased/,
#                               listed in SHA256SUMS (R-08), not released
#   lem-control_V_linux_amd64.tar.gz   (with DASHBOARD_DIST)
#   install.sh                  the tree's, pinning the key the binary pins
#   lem-release.txt             the manifest, UNSIGNED (signing is the
#                               maintainer's ceremony, docs/release/README.md)
#   SHA256SUMS                  of all of the above (unreleased/ too), for
#                               the CI comparison
#
# Reproducibility (ADR-0005 §4.3): CGO_ENABLED=0 GOTOOLCHAIN=local go build
# -mod=vendor -trimpath -buildvcs=false -ldflags "-s -w -X main.version=V
# -X main.commit=SHA"; tarballs by GNU tar --format=gnu --mtime=@EPOCH
# --owner=0 --group=0 --numeric-owner, files listed explicitly in byte
# order, modes set to 0644/0755, then gzip -n -9.
# ---------------------------------------------------------------------------

set -euo pipefail

# The image writes the marker and sets the variable; a host has neither.
if [ "${LEM_RELEASE_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-builder ]; then
  echo "package.sh: runs only inside the release-builder image (/etc/lem-release-builder), never on a host" >&2
  exit 2
fi
if [ $# -lt 6 ] || [ $# -gt 8 ]; then
  echo "usage: package.sh SRC OUT VERSION COMMIT DATE EPOCH [DASHBOARD_DIST [ADMIN_DIST]]" >&2
  exit 2
fi
SRC="$(realpath "$1")"
OUT="$(realpath "$2")"
V="$3"
COMMIT="$4"
DATE="$5"
EPOCH="$6"
DASH="${7:-}"
ADMIN="${8:-}"
TAGS="${LEM_BUILD_TAGS:-}"

die() { echo "package.sh: $*" >&2; exit 1; }
[[ "$V" =~ ^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?$ ]] || die "not a version: $V"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "not a commit: $COMMIT"
[[ "$DATE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "not a date: $DATE"
[[ "$EPOCH" =~ ^[0-9]{1,12}$ ]] || die "not an epoch: $EPOCH"
case "$TAGS" in '' | lem_testkeys) ;; *) die "LEM_BUILD_TAGS may be empty or lem_testkeys, not $TAGS" ;; esac
[ -d "$SRC/vendor" ] || die "$SRC has no vendor/ (go mod vendor)"
[ -d "$OUT" ] && [ -z "$(ls -A "$OUT")" ] || die "$OUT must be an empty directory"
# The admin pages go into the control-plane tarball, so only with the dashboard.
if [ -n "$ADMIN" ]; then
  [ -n "$DASH" ] || die "ADMIN_DIST needs DASHBOARD_DIST"
  [ -f "$ADMIN/admin.html" ] || die "$ADMIN holds no built admin pages (admin.html)"
fi

export CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=vendor GOPROXY=off GOOS=linux
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH="$EPOCH"
umask 022
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT

# tarball OUTFILE DIR [PREFIX]: the files under DIR (no directory entries),
# byte-ordered, reproducibly; PREFIX/ is put before every name.
tarball() {
  local out="$1" dir="$2" prefix="${3:-}"
  (cd "$dir" && find . -type f -printf '%P\n' | sort) >"$W/list"
  [ -s "$W/list" ] || die "nothing to pack in $dir"
  local xf=()
  [ -n "$prefix" ] && xf=(--transform "s,^,$prefix/,")
  tar --format=gnu --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner \
    --no-recursion "${xf[@]}" -C "$dir" -T "$W/list" -cf - | gzip -n -9 >"$out"
}
# normalize DIR: directories 0755, files 0644, executables 0755.
normalize() {
  find "$1" -type d -exec chmod 0755 {} +
  find "$1" -type f -perm /0111 -exec chmod 0755 {} +
  find "$1" -type f ! -perm /0111 -exec chmod 0644 {} +
}

# ---- 1. the source asset, and the tree everything is built from ------------
echo "==> source: lem-$V-src.tar.gz"
cp -a "$SRC" "$W/src-in"
normalize "$W/src-in"
tarball "$OUT/lem-$V-src.tar.gz" "$W/src-in" "lem-$V"
mkdir "$W/b"
tar -xzf "$OUT/lem-$V-src.tar.gz" -C "$W/b"
B="$W/b/lem-$V"
cd "$B"

LDFLAGS="-s -w -X main.version=$V -X main.commit=$COMMIT"
build() { # GOARCH OUTPUT PACKAGE [tags]
  GOARCH="$1" go build -mod=vendor -trimpath -buildvcs=false ${4:+-tags "$4"} -ldflags "$LDFLAGS" -o "$2" "$3"
}

# ---- 2. the tool, never tagged ---------------------------------------------
GOARCH="$(go env GOHOSTARCH)" go build -mod=vendor -trimpath -buildvcs=false -o "$W/lem-release" ./internal/release/cmd/lem-release
TOOL="$W/lem-release"

# ---- 3. the engine binaries --------------------------------------------------
for arch in amd64 arm64; do
  echo "==> lem linux/$arch${TAGS:+ (tags $TAGS)}"
  mkdir -p "$W/engine-$arch/units" "$W/engine-$arch/licenses"
  build "$arch" "$W/engine-$arch/lem" ./cmd/lem "$TAGS"
done
host="$(go env GOHOSTARCH)"
"$W/engine-$host/lem" version --formats >"$W/formats"
keys="$("$W/engine-$host/lem" version --keys | tr '\n' ' ' | sed 's/ $//')"
[ -n "$keys" ] || keys=none
if [ -n "$TAGS" ]; then
  "$W/engine-$host/lem" version | grep -q 'TEST BUILD' || die "a lem_testkeys build does not say it is one"
else
  if "$W/engine-$host/lem" version | grep -q 'TEST BUILD'; then die "a release build calls itself a test build"; fi
fi

# ---- 4. install.sh pins what the binary pins ---------------------------------
cp "$B/install.sh" "$OUT/install.sh"
chmod 0644 "$OUT/install.sh"
if [ -n "${LEM_TEST_INSTALL_KEY:-}" ]; then
  # Test releases only: install.sh pins the test key the test build pins,
  # in place of the production key the tree pins.
  [ -n "$TAGS" ] || die "LEM_TEST_INSTALL_KEY is for test-key builds only"
  bash "$B/scripts/release/pin-key.sh" install-sh "$OUT/install.sh" "$LEM_TEST_INSTALL_KEY" ||
    die "LEM_TEST_INSTALL_KEY: install.sh could not be made to pin it"
fi
script_key="$("$TOOL" key-id -installsh "$OUT/install.sh")"
[ "$script_key" = "$keys" ] ||
  die "install.sh pins key $script_key, the binary pins $keys: pin the same key in both (docs/release/README.md, the key ceremony)"
echo "==> release key: $keys"

# ---- 5. licences and the engine tarballs ------------------------------------------
mods() { # the non-main modules a package of this tree links, for both arches
  for arch in "${@:2}"; do
    GOARCH="$arch" go list -mod=vendor ${TAGS:+-tags "$TAGS"} -deps \
      -f '{{with .Module}}{{if not .Main}}{{.Path}}{{end}}{{end}}' "$1"
  done | sort -u
}
# shellcheck disable=SC2046
"$TOOL" licenses -vendor "$B/vendor" -goroot "$(go env GOROOT)" -o "$W/licenses-engine" $(mods ./cmd/lem amd64 arm64)
for arch in amd64 arm64; do
  d="$W/engine-$arch"
  cp internal/engine/resources/internal/tmux/units/lem-engine.service \
    internal/engine/resources/internal/tmux/units/lem-tmux.service \
    internal/engine/resources/internal/tmux/units/tmux.conf "$d/units/"
  cp LICENSE THIRD_PARTY_NOTICES.md "$d/"
  cp "$W"/licenses-engine/* "$d/licenses/"
  printf 'commit %s\nsource lem-%s-src.tar.gz\n' "$COMMIT" "$V" >"$d/SOURCE"
  normalize "$d"
  tarball "$OUT/lem_${V}_linux_${arch}.tar.gz" "$d"
done
names=(install.sh "lem-$V-src.tar.gz" "lem_${V}_linux_amd64.tar.gz" "lem_${V}_linux_arm64.tar.gz")

# ---- 5b. the darwin/arm64 tarball (ADR-0008 §4.4) ------------------------------------
# Built by every run, the same way (CGO_ENABLED=0 cross-build; the Go linker
# signs darwin/arm64 ad hoc, reproducibly), so that it keeps building and
# stays reproducible. THE GATE, open since the owner's checks on a real Mac
# (docs/macos/manual-checks.md): its allowlist and placeholders froze at the
# first release that listed it, and every release lists it now. Three
# owners flip together in one reviewed change (TestDarwinGateOwnersAgree):
# DARWIN_IN_RELEASE here, lem-release's DarwinReleased, and install.sh's one
# macos_builds line. 0 builds the tarball and keeps it out of the release:
# it is written to OUT/unreleased/ and listed in SHA256SUMS, so that R-08
# compares it with CI's build too, but not in the manifest, so that nothing
# publishes it. 1 ships it. A test-key build (lem_testkeys) may list it with
# LEM_TEST_DARWIN=1, for the macOS CI jobs; a release build never may.
DARWIN_IN_RELEASE=1
darwin_listed="$DARWIN_IN_RELEASE"
if [ -n "${LEM_TEST_DARWIN:-}" ]; then
  [ "$LEM_TEST_DARWIN" = 1 ] && [ -n "$TAGS" ] || die "LEM_TEST_DARWIN=1 is for test-key builds only"
  darwin_listed=1
fi
# install.sh's macos_builds line agrees with the switch: no while it is 0,
# yes once it is 1 (the tree's own line; lem-release verify checks the
# published one).
macos_line=$'\tmacos_builds=no'
[ "$DARWIN_IN_RELEASE" = 1 ] && macos_line=$'\tmacos_builds=yes'
# The guard, verbatim as lem-release verify wants it (darwinGuardLine).
macos_guard=$'\t\t[ "$macos_builds" = yes ] || die "macOS support is coming; no macOS build in this release"'
[ "$(grep -c macos_builds "$OUT/install.sh")" = 2 ] && [ "$(grep -cxF "$macos_line" "$OUT/install.sh")" = 1 ] &&
  [ "$(grep -cxF "$macos_guard" "$OUT/install.sh")" = 1 ] ||
  die "install.sh must hold the one line '${macos_line#$'\t'}' (DARWIN_IN_RELEASE=$DARWIN_IN_RELEASE) and the guard that reads it"
echo "==> lem darwin/arm64${TAGS:+ (tags $TAGS)}"
dd="$W/engine-darwin-arm64"
mkdir -p "$dd/units" "$dd/licenses"
GOOS=darwin GOARCH=arm64 go build -mod=vendor -trimpath -buildvcs=false ${TAGS:+-tags "$TAGS"} -ldflags "$LDFLAGS" -o "$dd/lem" ./cmd/lem
darwin_mods="$(GOOS=darwin GOARCH=arm64 go list -mod=vendor ${TAGS:+-tags "$TAGS"} -deps \
  -f '{{with .Module}}{{if not .Main}}{{.Path}}{{end}}{{end}}' ./cmd/lem | sort -u)"
# shellcheck disable=SC2086
"$TOOL" licenses -vendor "$B/vendor" -goroot "$(go env GOROOT)" -o "$dd/licenses" $darwin_mods
cp internal/engine/resources/internal/tmux/units/gg.lem.engine.plist \
  internal/engine/resources/internal/tmux/units/gg.lem.tmux.plist \
  internal/engine/resources/internal/tmux/units/tmux.conf "$dd/units/"
cp LICENSE THIRD_PARTY_NOTICES.md "$dd/"
printf 'commit %s\nsource lem-%s-src.tar.gz\n' "$COMMIT" "$V" >"$dd/SOURCE"
normalize "$dd"
darwin_tgz="lem_${V}_darwin_arm64.tar.gz"
if [ "$darwin_listed" = 1 ]; then
  tarball "$OUT/$darwin_tgz" "$dd"
  names+=("$darwin_tgz")
  if [ "$DARWIN_IN_RELEASE" = 0 ]; then
    # A test-key release while the gate is closed: its install.sh accepts a
    # Mac (the tree's refuses one at once): exactly its one macos_builds
    # line changes.
    sed -i 's/^\tmacos_builds=no$/\tmacos_builds=yes/' "$OUT/install.sh"
    [ "$(grep -cx $'\tmacos_builds=yes' "$OUT/install.sh")" = 1 ] || die "install.sh: macos_builds was not set"
  fi
else
  mkdir "$OUT/unreleased"
  tarball "$OUT/unreleased/$darwin_tgz" "$dd"
  echo "==> $darwin_tgz built, not released (DARWIN_IN_RELEASE=0): in SHA256SUMS for R-08 as unreleased/$darwin_tgz, not in the manifest: $(sha256sum <"$OUT/unreleased/$darwin_tgz" | cut -c1-64)"
fi

# ---- 6. the control plane (ADR-0005 Q7: shipped, amd64) ---------------------------
if [ -n "$DASH" ]; then
  echo "==> lem-control linux/amd64"
  [ -f "$DASH/index.html" ] || die "$DASH holds no built dashboard (index.html)"
  d="$W/control"
  mkdir -p "$d/share/runtime" "$d/licenses"
  build amd64 "$d/lem-control" ./cmd/lem-control
  cp -a "$DASH" "$d/share/dashboard"
  [ -z "$ADMIN" ] || cp -a "$ADMIN" "$d/share/admin"
  cp -a internal/control/web/. "$d/share/runtime/"
  rm -rf "$d/share/runtime/test" # the runtime's tests are not served
  # shellcheck disable=SC2046
  "$TOOL" licenses -vendor "$B/vendor" -goroot "$(go env GOROOT)" -o "$d/licenses" $(mods ./cmd/lem-control amd64)
  cp LICENSE THIRD_PARTY_NOTICES.md "$d/"
  printf 'commit %s\nsource lem-%s-src.tar.gz\n' "$COMMIT" "$V" >"$d/SOURCE"
  normalize "$d"
  tarball "$OUT/lem-control_${V}_linux_amd64.tar.gz" "$d" "lem-control_${V}_linux_amd64"
  names+=("lem-control_${V}_linux_amd64.tar.gz")
fi

# ---- 7. the manifest (unsigned) and the hashes ------------------------------------
"$TOOL" manifest -version "$V" -commit "$COMMIT" -date "$DATE" -formats "$W/formats" \
  -units internal/engine/resources/internal/tmux/units -dir "$OUT" -o "$OUT/lem-release.txt" "${names[@]}"
# SHA256SUMS: every file in OUT (find, not a glob, so that unreleased/ is
# listed by its files), for the R-08 comparison.
(cd "$OUT" && find . -type f -printf '%P\n' | sort | xargs -d '\n' sha256sum -- | sort -k2 >"$W/sums" && mv "$W/sums" SHA256SUMS)
echo "==> $OUT:"
cat "$OUT/SHA256SUMS"
