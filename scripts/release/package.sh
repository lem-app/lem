#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Builds every release asset of one commit, only inside the pinned
# release-builder image (or a test image pinning the same Go image), with no
# network: the tree carries vendor/ and GOPROXY=off.
#
#   package.sh SRC OUT VERSION COMMIT DATE EPOCH [DASHBOARD_DIST [ADMIN_DIST]]
#
#   SRC        `git archive` of COMMIT plus vendor/
#   OUT        an empty directory for the assets
#   VERSION    X.Y.Z (no v)
#   DATE       the commit's date, YYYY-MM-DD (UTC): the manifest's date
#   EPOCH      the commit's time (SOURCE_DATE_EPOCH): every tar mtime
#   DASHBOARD_DIST  the built dashboard: with it, the control-plane tarball too
#   ADMIN_DIST the built admin pages, for the control-plane tarball
#
# LEM_BUILD_TAGS: empty for a release; lem_testkeys (test keys only) for the
# installer harness's test releases.
#
# The manifest, lem-release.txt, is UNSIGNED: signing is the maintainer's
# ceremony.
#
# VERSION names the assets and the manifest and is in no asset's bytes: the
# binaries carry the commit alone and read their version from the signed
# manifest the installer keeps beside them, so a candidate X.Y.Z-rc.N and the
# release X.Y.Z of the same commit have the same bytes under other names, and
# a stable release is promoted from its candidate, not built
# (scripts/release-promote.sh).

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
if [ -n "$ADMIN" ]; then
  [ -n "$DASH" ] || die "ADMIN_DIST needs DASHBOARD_DIST"
  [ -f "$ADMIN/admin.html" ] || die "$ADMIN holds no built admin pages (admin.html)"
fi

export CGO_ENABLED=0 GOTOOLCHAIN=local GOFLAGS=-mod=vendor GOPROXY=off GOOS=linux
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH="$EPOCH"
umask 022
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT

tarball() {
  local out="$1" dir="$2" prefix="${3:-}"
  (cd "$dir" && find . -type f -printf '%P\n' | sort) >"$W/list"
  [ -s "$W/list" ] || die "nothing to pack in $dir"
  local xf=()
  [ -n "$prefix" ] && xf=(--transform "s,^,$prefix/,")
  tar --format=gnu --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner \
    --no-recursion "${xf[@]}" -C "$dir" -T "$W/list" -cf - | gzip -n -9 >"$out"
}
source_file() { # PATH: names the commit, never the version
  printf 'commit %s\nsource lem-<version>-src.tar.gz of a release of this commit, or https://github.com/lem-app/lem/tree/%s\n' "$COMMIT" "$COMMIT" >"$1"
}
normalize() {
  find "$1" -type d -exec chmod 0755 {} +
  find "$1" -type f -perm /0111 -exec chmod 0755 {} +
  find "$1" -type f ! -perm /0111 -exec chmod 0644 {} +
}

echo "==> source: lem-$V-src.tar.gz"
cp -a "$SRC" "$W/src-in"
normalize "$W/src-in"
tarball "$OUT/lem-$V-src.tar.gz" "$W/src-in" lem
mkdir "$W/b"
tar -xzf "$OUT/lem-$V-src.tar.gz" -C "$W/b"
B="$W/b/lem"
cd "$B"

LDFLAGS="-s -w -X main.commit=$COMMIT"
build() { # GOARCH OUTPUT PACKAGE [tags]
  GOARCH="$1" go build -mod=vendor -trimpath -buildvcs=false ${4:+-tags "$4"} -ldflags "$LDFLAGS" -o "$2" "$3"
}

# The tool is never tagged.
GOARCH="$(go env GOHOSTARCH)" go build -mod=vendor -trimpath -buildvcs=false -o "$W/lem-release" ./internal/release/cmd/lem-release
TOOL="$W/lem-release"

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
  "$W/engine-$host/lem" version | grep 'TEST BUILD' >/dev/null || die "a lem_testkeys build does not say it is one"
else
  if "$W/engine-$host/lem" version | grep 'TEST BUILD' >/dev/null; then die "a release build calls itself a test build"; fi
fi

cp "$B/install.sh" "$OUT/install.sh"
chmod 0644 "$OUT/install.sh"
if [ -n "${LEM_TEST_INSTALL_KEY:-}" ]; then
  # Test releases only: install.sh pins the test key the test build pins.
  [ -n "$TAGS" ] || die "LEM_TEST_INSTALL_KEY is for test-key builds only"
  bash "$B/scripts/release/pin-key.sh" install-sh "$OUT/install.sh" "$LEM_TEST_INSTALL_KEY" ||
    die "LEM_TEST_INSTALL_KEY: install.sh could not be made to pin it"
fi
script_key="$("$TOOL" key-id -installsh "$OUT/install.sh")"
[ "$script_key" = "$keys" ] ||
  die "install.sh pins key $script_key, the binary pins $keys: pin the same key in both (docs/release/README.md, the key ceremony)"
echo "==> release key: $keys"

mods() { # the non-main modules a package of this tree links, for both arches
  for arch in "${@:2}"; do
    GOARCH="$arch" go list -mod=vendor ${TAGS:+-tags "$TAGS"} -deps \
      -f '{{with .Module}}{{if not .Main}}{{.Path}}{{end}}{{end}}' "$1"
  done | sort -u
}
# A lem that links the package which keeps terminals in libghostty-vt holds
# that wasm module, which no Go module accounts for: its licence, and those of
# the code linked into it, go beside the Go modules'.
vt_licenses() { # GOOS DIR
  local deps w=internal/engine/resources/screen/wasm f
  # Asked on its own: in a pipe into grep, a go list that failed would read
  # as a lem that does not link the package, and the licences would be left out.
  deps="$(GOOS="$1" GOARCH=arm64 go list -mod=vendor ${TAGS:+-tags "$TAGS"} -deps ./cmd/lem)" ||
    die "go list ./cmd/lem ($1): what lem links is not known, so neither is whether it holds libghostty-vt's module"
  grep -qx 'github.com/lem-app/lem/internal/engine/resources/screen' <<<"$deps" || return 0
  cp "$w/LICENSE" "$2/libghostty-vt"
  (cd "$w/licenses" && find . -type f -printf '%P\n' | sort) >"$W/vt-licenses"
  while read -r f; do
    cp "$w/licenses/$f" "$2/libghostty-vt_$(printf '%s' "$f" | tr 'A-Z/' 'a-z_')"
  done <"$W/vt-licenses"
}
# shellcheck disable=SC2046
"$TOOL" licenses -vendor "$B/vendor" -goroot "$(go env GOROOT)" -o "$W/licenses-engine" $(mods ./cmd/lem amd64 arm64)
vt_licenses linux "$W/licenses-engine"
for arch in amd64 arm64; do
  d="$W/engine-$arch"
  cp internal/units/lem-engine.service "$d/units/"
  cp LICENSE THIRD_PARTY_NOTICES.md "$d/"
  cp "$W"/licenses-engine/* "$d/licenses/"
  source_file "$d/SOURCE"
  normalize "$d"
  tarball "$OUT/lem_${V}_linux_${arch}.tar.gz" "$d"
done
names=(install.sh "lem-$V-src.tar.gz" "lem_${V}_linux_amd64.tar.gz" "lem_${V}_linux_arm64.tar.gz")

# The darwin/arm64 tarball is built by every run so that it keeps building
# and stays reproducible. Three owners flip together in one change
# (TestDarwinGateOwnersAgree): DARWIN_IN_RELEASE here, lem-release's
# DarwinReleased, and install.sh's macos_builds line. 0 keeps it out of the
# manifest, so nothing publishes it, but in OUT/unreleased/ and SHA256SUMS,
# so the comparison with CI still covers it. A test-key build may list it
# with LEM_TEST_DARWIN=1 for the macOS CI jobs; a release build never may.
DARWIN_IN_RELEASE=1
darwin_listed="$DARWIN_IN_RELEASE"
if [ -n "${LEM_TEST_DARWIN:-}" ]; then
  [ "$LEM_TEST_DARWIN" = 1 ] && [ -n "$TAGS" ] || die "LEM_TEST_DARWIN=1 is for test-key builds only"
  darwin_listed=1
fi
# lem-release verify checks the published macos_builds line; this, the tree's.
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
vt_licenses darwin "$dd/licenses"
cp internal/units/gg.lem.engine.plist "$dd/units/"
cp LICENSE THIRD_PARTY_NOTICES.md "$dd/"
source_file "$dd/SOURCE"
normalize "$dd"
darwin_tgz="lem_${V}_darwin_arm64.tar.gz"
if [ "$darwin_listed" = 1 ]; then
  tarball "$OUT/$darwin_tgz" "$dd"
  names+=("$darwin_tgz")
  if [ "$DARWIN_IN_RELEASE" = 0 ]; then
    # A test-key release while the gate is closed: its install.sh accepts a
    # Mac, so exactly its one macos_builds line changes.
    sed -i 's/^\tmacos_builds=no$/\tmacos_builds=yes/' "$OUT/install.sh"
    [ "$(grep -cx $'\tmacos_builds=yes' "$OUT/install.sh")" = 1 ] || die "install.sh: macos_builds was not set"
  fi
else
  mkdir "$OUT/unreleased"
  tarball "$OUT/unreleased/$darwin_tgz" "$dd"
  echo "==> $darwin_tgz built, not released (DARWIN_IN_RELEASE=0): in SHA256SUMS for the comparison as unreleased/$darwin_tgz, not in the manifest: $(sha256sum <"$OUT/unreleased/$darwin_tgz" | cut -c1-64)"
fi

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
  # What it serves to browsers, hashed: scripts/verify-served.sh compares a deployment with it.
  "$TOOL" served -dashboard "$d/share/dashboard" -runtime "$d/share/runtime" -o "$d/share/served-manifest.txt"
  # shellcheck disable=SC2046
  "$TOOL" licenses -vendor "$B/vendor" -goroot "$(go env GOROOT)" -o "$d/licenses" $(mods ./cmd/lem-control amd64)
  cp LICENSE THIRD_PARTY_NOTICES.md "$d/"
  source_file "$d/SOURCE"
  normalize "$d"
  tarball "$OUT/lem-control_${V}_linux_amd64.tar.gz" "$d" lem-control
  tar -tzf "$OUT/lem-control_${V}_linux_amd64.tar.gz" | grep -x lem-control/share/served-manifest.txt >/dev/null ||
    die "the control-plane tarball carries no share/served-manifest.txt"
  names+=("lem-control_${V}_linux_amd64.tar.gz")
fi

"$TOOL" manifest -version "$V" -commit "$COMMIT" -date "$DATE" -formats "$W/formats" \
  -units internal/units -dir "$OUT" -o "$OUT/lem-release.txt" "${names[@]}"
# find, not a glob, so that unreleased/ is listed by its files.
(cd "$OUT" && find . -type f -printf '%P\n' | sort | xargs -d '\n' sha256sum -- | sort -k2 >"$W/sums" && mv "$W/sums" SHA256SUMS)
echo "==> $OUT:"
cat "$OUT/SHA256SUMS"
