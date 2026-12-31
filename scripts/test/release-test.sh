#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# The release pipeline's tests. CONTAINER ONLY (scripts/release-test.sh): a
# THROWAWAY minisign key, local git repositories and a fake `gh`. No network,
# no production key, no release.

set -uo pipefail

if [ "${LEM_RELEASE_TEST_CONTAINER:-}" != 1 ] || [ ! -f /etc/lem-release-builder ] || [ "$(id -u)" = 0 ]; then
  echo "release-test: runs only in its container, as a non-root user (scripts/release-test.sh)" >&2
  exit 2
fi

SRC=/work/src
T="$(mktemp -d)"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1" >&2; fails=$((fails + 1)); }
check() { # name, command...
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
refuses() { # name, expected message part, command...
  local name="$1" want="$2" out
  shift 2
  if out="$("$@" 2>&1)"; then
    bad "$name  [accepted: $(tail -n 3 <<<"$out")]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "$name  [refused, but not for \"$want\": $(tail -n 3 <<<"$out")]"
  else
    ok "$name"
  fi
}
# shellcheck source=../release/compare.sh
. "$SRC/scripts/release/compare.sh"

COMMIT=0123456789abcdef0123456789abcdef01234567
PRODID=7203A5CFE7822481
PINKEY="$SRC/scripts/release/pin-key.sh"
EPOCH=1764374400 # 2025-11-29
DATE=2025-11-29
mkdir -p "$T/dash" "$T/admin"
echo '<!doctype html><title>dashboard stand-in</title>' >"$T/dash/index.html"
echo '<!doctype html><title>admin stand-in</title>' >"$T/admin/admin.html"

pkg() { # SRC-COPY OUT COMMIT
  rm -rf "$1" "$2"
  mkdir -p "$(dirname "$1")" && cp -a "$SRC" "$1" && mkdir "$2" &&
    bash "$1/scripts/release/package.sh" "$1" "$2" 0.1.0 "$3" "$DATE" "$EPOCH" "$T/dash" "$T/admin" >"$2.log" 2>&1
}
echo "==> reproducible: building 0.1.0 twice"
check "reproducible: build A" pkg "$T/a/src" "$T/outA" "$COMMIT"
check "reproducible: build B, another directory" pkg "$T/b/deeper/src" "$T/outB" "$COMMIT"
check "reproducible: A and B are identical, asset for asset" release_compare "$T/outA" "$T/outB"
# Gate closed, the darwin tarball is built into unreleased/ and hashed for the
# comparison only; open, it is a release asset.
GATE="$(sed -n 's/^DARWIN_IN_RELEASE=\([01]\)$/\1/p' "$SRC/scripts/release/package.sh")"
if [ "$GATE" = 1 ]; then
  ASSETS="install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem-release.txt lem_0.1.0_darwin_arm64.tar.gz lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz "
else
  ASSETS="install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem-release.txt lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz unreleased/lem_0.1.0_darwin_arm64.tar.gz "
fi
check "reproducible: they hold the engine tarballs (darwin's too; gate ${GATE:-unknown}), the source, the control plane, install.sh, the manifest" \
  test "$(awk '{print $2}' "$T/outA/SHA256SUMS" | tr '\n' ' ')" = "$ASSETS"
check "reproducible: a changed input (another commit) builds" pkg "$T/c/src" "$T/outC" fedcba9876543210fedcba9876543210fedcba98
if release_compare "$T/outA" "$T/outC" >"$T/cmp.log" 2>&1; then
  bad "reproducible: the comparison catches a changed input"
else
  grep -q 'MISMATCH: lem_0.1.0_linux_amd64.tar.gz' "$T/cmp.log" && ok "reproducible: the comparison catches a changed input" ||
    bad "reproducible: the comparison catches a changed input  [$(cat "$T/cmp.log")]"
fi
mkdir -p "$T/short" && grep -v install.sh "$T/outA/SHA256SUMS" >"$T/short/SHA256SUMS" && cp "$T/outA/lem-release.txt" "$T/short/"
check "reproducible: a missing asset is a mismatch" bash -c ". $SRC/scripts/release/compare.sh; ! release_compare $T/short $T/outA 2>/dev/null"
# A differing control-plane tarball (an unreproducible dashboard) changes the
# manifest's lem-control line too: that alone passes, with a note.
cp -a "$T/outB" "$T/dashdiff"
printf 'other dashboard' >>"$T/dashdiff/lem-control_0.1.0_linux_amd64.tar.gz"
newsum="$(sha256sum <"$T/dashdiff/lem-control_0.1.0_linux_amd64.tar.gz" | cut -c1-64)"
newsize="$(stat -c %s "$T/dashdiff/lem-control_0.1.0_linux_amd64.tar.gz")"
sed -i "s/^file [0-9a-f]* [0-9]* lem-control_0.1.0_linux_amd64.tar.gz\$/file $newsum $newsize lem-control_0.1.0_linux_amd64.tar.gz/" "$T/dashdiff/lem-release.txt"
resum() { (cd "$1" && awk '{print $2}' SHA256SUMS | xargs -d '\n' sha256sum -- >"$T/resum" && mv "$T/resum" SHA256SUMS); }
resum "$T/dashdiff"
check "reproducible: only the control-plane tarball (and its manifest line) differs: reported, not refused" bash -c \
  ". $SRC/scripts/release/compare.sh; release_compare $T/outA $T/dashdiff | grep -q 'only in its lem-control line'"
cp -a "$T/dashdiff" "$T/mandiff"
sed -i 's/^date .*/date 2025-11-30/' "$T/mandiff/lem-release.txt"
resum "$T/mandiff"
check "reproducible: a manifest differing beyond the lem-control line is a mismatch" bash -c \
  ". $SRC/scripts/release/compare.sh; ! release_compare $T/outA $T/mandiff 2>/dev/null"

# The version names the assets and is in none of their bytes: a candidate and
# the release promoted from it are the same files.
echo "==> version-free: building 0.1.0-rc.1 of the same commit"
check "version-free: a build of 0.1.0-rc.1 of the same commit" bash -c '
  rm -rf "$1" "$2" && mkdir -p "$(dirname "$1")" && cp -a "$3" "$1" && mkdir "$2" &&
  bash "$1/scripts/release/package.sh" "$1" "$2" 0.1.0-rc.1 "$4" "$5" "$6" "$7" "$8" >"$2.log" 2>&1' \
  _ "$T/rc/src" "$T/outRC" "$SRC" "$COMMIT" "$DATE" "$EPOCH" "$T/dash" "$T/admin"
check "version-free: every asset of 0.1.0-rc.1 is 0.1.0's, byte for byte, under its name" bash -c '
  n=0
  while read -r _ f; do
    [ "$f" = lem-release.txt ] && continue
    cmp -s "$1/$f" "$2/${f/0.1.0-rc.1/0.1.0}" || { echo "differs: $f" >&2; exit 1; }
    n=$((n + 1))
  done <"$1/SHA256SUMS"
  [ "$n" -ge 5 ]' _ "$T/outRC" "$T/outA"
check "version-free: the manifests differ in the version alone (release_manifests_promoted)" \
  release_manifests_promoted "$T/outRC/lem-release.txt" "$T/outA/lem-release.txt" 0.1.0-rc.1 0.1.0
check "version-free: ... which a changed hash breaks" bash -c '
  . "$1/scripts/release/compare.sh"
  sed "s/^file [0-9a-f]\{8\}/file 00000000/" "$2/lem-release.txt" >"$3" && ! cmp -s "$3" "$2/lem-release.txt" &&
  ! release_manifests_promoted "$4/lem-release.txt" "$3" 0.1.0-rc.1 0.1.0' _ "$SRC" "$T/outA" "$T/mandiff-promo" "$T/outRC"
check "version-free: ... and so does another version line" bash -c '
  . "$1/scripts/release/compare.sh"
  ! release_manifests_promoted "$2/lem-release.txt" "$3/lem-release.txt" 0.1.0-rc.2 0.1.0' _ "$SRC" "$T/outRC" "$T/outA"

A="$T/outA"
list="$(tar -tzf "$A/lem_0.1.0_linux_amd64.tar.gz")"
check "tarball: no directory entries, no ./ prefix, the fixed names, licences under licenses/" bash -c '
  ! grep -q "/$" <<<"$1" && ! grep -q "^\./" <<<"$1" &&
  for n in lem units/lem-engine.service LICENSE THIRD_PARTY_NOTICES.md SOURCE licenses/go licenses/golang.org_x_crypto; do grep -qx "$n" <<<"$1" || exit 1; done &&
  ! grep -vE "^(lem|units/lem-engine\.service|LICENSE|THIRD_PARTY_NOTICES\.md|SOURCE|licenses/[a-z0-9][a-z0-9._-]{0,127})$" <<<"$1"' _ "$list"
# The wasm module is no Go module, so nothing but this holds its licences to the binary.
check "tarball: a lem that holds libghostty-vt's module carries its licences, those of what is linked into it, and wazero's; one that does not, none" bash -c '
  held=no; tar -xzOf "$2" lem | grep -qa ghostty_terminal_vt_write && held=yes
  with=no; grep -q "^licenses/libghostty-vt" <<<"$1" && with=yes
  [ "$held" = "$with" ] || exit 1
  [ "$held" = no ] && exit 0
  for n in libghostty-vt libghostty-vt_highway_license libghostty-vt_highway_license-bsd3 libghostty-vt_simdutf_license-apache libghostty-vt_simdutf_license-mit \
    libghostty-vt_translate_c_license libghostty-vt_uucode_license libghostty-vt_uucode_license-unicode libghostty-vt_uucode_license-utf8-decoder \
    libghostty-vt_wuffs_license libghostty-vt_wuffs_license-apache libghostty-vt_wuffs_license-mit libghostty-vt_libghostty-vt-third-party.json \
    github.com_tetratelabs_wazero; do grep -qx "licenses/$n" <<<"$1" || exit 1; done' _ "$list" "$A/lem_0.1.0_linux_amd64.tar.gz"
check "tarball: owner 0/0, mtime the commit's, lem 0755, the rest 0644" bash -c '
  tar -tvzf "$1" --numeric-owner --full-time | awk -v e="$(date -u -d @$2 "+%Y-%m-%d %H:%M:%S")" "
    \$2 != \"0/0\" {exit 1}
    (\$4 \" \" \$5) != e {exit 1}
    \$6 == \"lem\" && \$1 != \"-rwxr-xr-x\" {exit 1}
    \$6 != \"lem\" && \$1 != \"-rw-r--r--\" {exit 1}"' _ "$A/lem_0.1.0_linux_amd64.tar.gz" "$EPOCH"
check "tarball: units/ are the source tree's templates byte for byte" bash -c '
  d=$(mktemp -d); tar -xzf "$1" -C "$d" units && cmp -s "$d/units/lem-engine.service" "$2/lem-engine.service"' _ \
  "$A/lem_0.1.0_linux_arm64.tar.gz" "$SRC/internal/units"
host="$(go env GOHOSTARCH)"
mkdir -p "$T/x" && tar -xzf "$A/lem_0.1.0_linux_${host}.tar.gz" -C "$T/x" lem SOURCE
check "binary: lem version, with no manifest beside it, names the commit and no version, is no test build, pins exactly the production key $PRODID" bash -c '
  v="$("$1"/lem version)" && grep -qx "lem unknown (commit $2)" <<<"$v" && ! grep -q "TEST BUILD" <<<"$v" &&
  test "$("$1"/lem version --keys)" = "$3"' _ "$T/x" "$COMMIT" "$PRODID"
# From 17 on machines reach each other, which no release offers yet. Asked of what is built: the source has
# tests of its own (TestVersion17IsNotOffered, TestNoMachineComesInAtAVersionOffered).
offers_none() { # BINARY: it answers, and with no version from 17 on
  local v
  v="$("$1" version --protocol)" && grep -qx 1 <<<"$v" && [ "$(sort -n <<<"$v" | tail -n 1)" -lt 17 ]
}
control="the packaged lem-control"
tar -xzf "$A/lem-control_0.1.0_linux_amd64.tar.gz" -C "$T/x" lem-control/lem-control
if [ "$host" != amd64 ]; then
  # It is packaged for amd64 alone, which this machine cannot run. CI can.
  control="lem-control, built for $host from the packaged source,"
  (cd "$T/a/src" && go build -mod=vendor -trimpath -buildvcs=false -o "$T/x/lem-control/lem-control" ./cmd/lem-control) || bad "lem-control builds for $host"
fi
check "binary: the packaged lem offers no version from 17 on" offers_none "$T/x/lem"
check "binary: $control offers no version from 17 on" offers_none "$T/x/lem-control/lem-control"
check "install.sh as built pins the production key $PRODID too" test "$(lem-release key-id -installsh "$A/install.sh")" = "$PRODID"
check "SOURCE names the commit, and not the version" bash -c 'grep -qx "commit $2" "$1" && ! grep -q "0\.1\.0" "$1"' _ "$T/x/SOURCE" "$COMMIT"
check "the source asset unpacks to lem/ with vendor/ and no .git" bash -c '
  l=$(tar -tzf "$1"); ! grep -qv "^lem/" <<<"$l" && grep -q "^lem/vendor/modules\.txt$" <<<"$l" && ! grep -q "/\.git/" <<<"$l"' _ "$A/lem-0.1.0-src.tar.gz"
check "the control-plane tarball: binary, dashboard, admin pages, runtime without its tests, licences" bash -c '
  l=$(tar -tzf "$1"); p=lem-control
  grep -qx "$p/lem-control" <<<"$l" && grep -qx "$p/share/dashboard/index.html" <<<"$l" &&
  grep -qx "$p/share/admin/admin.html" <<<"$l" &&
  grep -qx "$p/share/runtime/lem-frame.js" <<<"$l" && ! grep -q "$p/share/runtime/test/" <<<"$l" &&
  grep -qx "$p/licenses/go" <<<"$l" && grep -qx "$p/LICENSE" <<<"$l"' _ "$A/lem-control_0.1.0_linux_amd64.tar.gz"
check "manifest: unsigned, lists every asset but itself, with the binary's format lines" bash -c '
  m="$1/lem-release.txt"; test ! -e "$1/lem-release.txt.minisig" &&
  test "$(sed -n 1,4p "$m")" = "$(printf "lem-release v3\nversion 0.1.0\ncommit %s\ndate %s" "$2" "$3")" &&
  test "$(grep -c "^file " "$m")" = $((5 + $5)) && "$4/lem" version --formats | while read -r l; do grep -qx "$l" "$m" || exit 1; done' _ "$A" "$COMMIT" "$DATE" "$T/x" "$GATE"

check "package.sh refuses install.sh pinning another key than the binary" bash -c '
  rm -rf "$1/k" && cp -a "$2" "$1/k" && sed -i "s|^\trelease_key=.*|\trelease_key='"'"'RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn'"'"'|" "$1/k/install.sh" &&
  mkdir -p "$1/outK" && ! bash "$1/k/scripts/release/package.sh" "$1/k" "$1/outK" 0.1.0 "$3" 2025-11-29 1 >"$1/k.log" 2>&1 &&
  grep -q "install.sh pins key 2D44DC0FC8A4922B, the binary pins $4" "$1/k.log"' _ "$T" "$SRC" "$COMMIT" "$PRODID"
refuses "package.sh refuses LEM_TEST_INSTALL_KEY for a production build" "for test-key builds only" bash -c '
  mkdir -p "$1/outP" && LEM_TEST_INSTALL_KEY="$(sed -n 2p "$2/internal/release/testdata/minisign/test-a.pub")" \
    bash "$2/scripts/release/package.sh" "$2" "$1/outP" 0.1.0 "$3" 2025-11-29 1' _ "$T" "$SRC" "$COMMIT"
# pin-key.sh fails closed: install.sh without exactly one pinned-key line is refused.
TKA="$(sed -n 2p "$SRC/internal/release/testdata/minisign/test-a.pub")"
refuses "pin-key.sh refuses an install.sh with two pinned-key lines" "has 2 pinned-key lines" bash -c '
  f="$1/pk2.sh" && cp "$2/install.sh" "$f" && sed -i "/^\trelease_key=/p" "$f" && bash "$3" install-sh "$f" "$4"' _ "$T" "$SRC" "$PINKEY" "$TKA"
refuses "pin-key.sh refuses an install.sh with no pinned-key line" "has 0 pinned-key lines" bash -c '
  f="$1/pk0.sh" && grep -v "^.release_key=" "$2/install.sh" >"$f" && bash "$3" install-sh "$f" "$4"' _ "$T" "$SRC" "$PINKEY" "$TKA"
refuses "pin-key.sh refuses a keys_production.go with two key sets" "pinnedKeys declarations, not one" bash -c '
  rm -rf "$1/pkt" && mkdir -p "$1/pkt/internal/release" && cp "$2/install.sh" "$1/pkt/" &&
  { cat "$2/internal/release/keys_production.go"; grep "^var pinnedKeys" "$2/internal/release/keys_production.go"; } >"$1/pkt/internal/release/keys_production.go" &&
  bash "$3" tree "$1/pkt" "$4"' _ "$T" "$SRC" "$PINKEY" "$TKA"
refuses "package.sh refuses ADMIN_DIST without admin.html" "holds no built admin pages (admin.html)" bash -c '
  mkdir -p "$1/outA8" && bash "$2/scripts/release/package.sh" "$2" "$1/outA8" 0.1.0 "$3" 2025-11-29 1 "$1/dash" "$1/dash"' _ "$T" "$SRC" "$COMMIT"
refuses "package.sh refuses ADMIN_DIST without DASHBOARD_DIST" "ADMIN_DIST needs DASHBOARD_DIST" bash -c '
  mkdir -p "$1/outA9" && bash "$2/scripts/release/package.sh" "$2" "$1/outA9" 0.1.0 "$3" 2025-11-29 1 "" "$1/admin"' _ "$T" "$SRC" "$COMMIT"
check "package.sh refuses any build tag but lem_testkeys" bash -c '
  mkdir -p "$1/outT" && ! LEM_BUILD_TAGS=netgo bash "$2/scripts/release/package.sh" "$2" "$1/outT" 0.1.0 "$3" 2025-11-29 1 >/dev/null 2>&1' _ "$T" "$SRC" "$COMMIT"
check "package.sh refuses to run without the builder image's marker" bash -c '
  mkdir -p "$1/outM" && ! LEM_RELEASE_CONTAINER= bash "$2/scripts/release/package.sh" "$2" "$1/outM" 0.1.0 "$3" 2025-11-29 1 >/dev/null 2>&1' _ "$T" "$SRC" "$COMMIT"

echo "==> a throwaway key, generated here, never the production key"
K="$T/keys"
mkdir -p "$K"
minisign -G -W -p "$K/lem-THROWAWAY-TEST-KEY.pub" -s "$K/lem-THROWAWAY-TEST-KEY.key" >/dev/null 2>&1
minisign -G -W -p "$K/lem-OTHER-THROWAWAY-KEY.pub" -s "$K/lem-OTHER-THROWAWAY-KEY.key" >/dev/null 2>&1
PUB="$K/lem-THROWAWAY-TEST-KEY.pub"
KEY="$(sed -n 2p "$PUB")"
KEYID="$(lem-release key-id -pub "$PUB")"
# The tree as the key ceremony leaves it, with the throwaway key in place of
# the production one.
PRODKEY="$(sed -n "s|^\trelease_key='\(RW[A-Za-z0-9+/]*\)'\$|\1|p" "$SRC/install.sh")"
ceremony_src() { # DIR: the production key replaced by the throwaway one
  rm -rf "$1" && mkdir -p "$(dirname "$1")" && cp -a "$SRC" "$1" &&
    bash "$PINKEY" tree "$1" "$KEY" &&
    grep -qF "\"$KEY\"" "$1/internal/release/keys_production.go" &&
    test -n "$PRODKEY" && ! grep -qF "$PRODKEY" "$1/internal/release/keys_production.go" "$1/install.sh"
}
CER="$T/outCer"
ceremony_src "$T/cer/src" && mkdir -p "$CER" &&
  bash "$T/cer/src/scripts/release/package.sh" "$T/cer/src" "$CER" 0.1.0 "$COMMIT" "$DATE" "$EPOCH" "$T/dash" >"$CER.log" 2>&1
check "ceremony tree: a production build whose lem and install.sh pin the (throwaway) release key" bash -c '
  d=$(mktemp -d) && tar -xzf "$1/lem_0.1.0_linux_$2.tar.gz" -C "$d" lem && test "$("$d/lem" version --keys)" = "$3" &&
  ! "$d/lem" version | grep -q "TEST BUILD"' _ "$CER" "$host" "$KEYID"
# signed DIR [VERSION [COMMIT]]: a signed copy of the ceremony build, with its
# CI-COMPARED record. With VERSION or COMMIT the copy is relabelled as that
# release before it is signed (the manifest's version and commit lines, and the
# version in the file names), which stands in for a build of it: the publish
# tests need a directory that is the release of their tag and commit.
signed() {
  local v="${2:-0.1.0}" c="${3:-}" f
  rm -rf "$1" && cp -a "$CER" "$1" || return 1
  if [ "$v" != 0.1.0 ]; then
    for f in "$1"/*0.1.0*; do mv "$f" "${f//0.1.0/$v}" || return 1; done
    sed -i "s/0\\.1\\.0/$v/g" "$1/lem-release.txt" "$1/SHA256SUMS" || return 1
  fi
  [ -z "$c" ] || sed -i "3s/^commit .*/commit $c/" "$1/lem-release.txt" || return 1
  minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$1/lem-release.txt" -t "lem-release v3 $v" >/dev/null 2>&1 &&
    minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$1/install.sh" -t "lem install.sh v1 $v" >/dev/null 2>&1 &&
    release_record "$1" "$1" >/dev/null
}
S="$T/signed"
check "sign: the documented minisign commands sign the manifest and install.sh" signed "$S"
check "sign: minisign itself verifies both" bash -c 'minisign -Vqm "$1/lem-release.txt" -p "$2" && minisign -Vqm "$1/install.sh" -p "$2"' _ "$S" "$PUB"
# lem reads its version from the signed manifest beside it, as the installer keeps it.
LV="$T/lemver"
mkdir -p "$LV" && tar -xzf "$S/lem_0.1.0_linux_$host.tar.gz" -C "$LV" lem
check "version: lem with no manifest beside it says unknown, and its commit" \
  test "$("$LV/lem" version | sed -n 1p)" = "lem unknown (commit $COMMIT)"
cp "$S/lem-release.txt" "$S/lem-release.txt.minisig" "$LV/"
check "version: lem beside its release's signed manifest names that release" \
  test "$("$LV/lem" version | sed -n 1p)" = "lem 0.1.0 (commit $COMMIT)"
check "version: reached through symlinks (~/.local/bin/lem, current/), the same" bash -c '
  ln -s "$1" "$1.current" && ln -s "$1.current/lem" "$1.bin" && test "$("$1.bin" version | sed -n 1p)" = "lem 0.1.0 (commit $2)"' _ "$LV" "$COMMIT"
check "version: the same bytes beside a candidate's signed manifest name the candidate" bash -c '
  '"$(declare -f signed release_record release_compare)"'; CER=$1 K=$2
  signed "$3" 0.1.0-rc.1 >/dev/null 2>&1 && cp "$3/lem-release.txt" "$3/lem-release.txt.minisig" "$4/" &&
  test "$("$4/lem" version | sed -n 1p)" = "lem 0.1.0-rc.1 (commit $5)"' _ "$CER" "$K" "$T/signed-rcv" "$LV" "$COMMIT"
check "version: a manifest of another commit is not the binary's own: unknown" bash -c '
  '"$(declare -f signed release_record release_compare)"'; CER=$1 K=$2
  signed "$3" 0.1.0 fedcba9876543210fedcba9876543210fedcba98 >/dev/null 2>&1 && cp "$3/lem-release.txt" "$3/lem-release.txt.minisig" "$4/" &&
  test "$("$4/lem" version | sed -n 1p)" = "lem unknown (commit $5)"' _ "$CER" "$K" "$T/signed-oc" "$LV" "$COMMIT"
check "version: a manifest signed by a key the binary does not pin: unknown" bash -c '
  cp "$1/lem-release.txt" "$3/" && minisign -S -s "$2" -m "$3/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null 2>&1 &&
  test "$("$3/lem" version | sed -n 1p)" = "lem unknown (commit $4)"' _ "$S" "$K/lem-OTHER-THROWAWAY-KEY.key" "$LV" "$COMMIT"
check "gate: a correctly signed release verifies, and lists what to publish" bash -c '
  l=$(lem-release verify -pub "$2" -list "$1" 2>/dev/null) && test "$(wc -l <<<"$l")" = $((8 + $3)) && grep -qx install.sh.minisig <<<"$l"' _ "$S" "$PUB" "$GATE"
gate_refuses() { # name, message, mutation
  local name="$1" want="$2" mut="$3"
  signed "$T/g" >/dev/null 2>&1 && (cd "$T/g" && eval "$mut") &&
    refuses "gate: $name" "$want" lem-release verify -pub "$PUB" "$T/g"
}
gate_refuses "unsigned manifest" "lem-release.txt.minisig" 'rm lem-release.txt.minisig'
gate_refuses "manifest signed by another key" "does not trust" \
  'minisign -S -s '"$K"'/lem-OTHER-THROWAWAY-KEY.key -m lem-release.txt -t "lem-release v3 0.1.0" >/dev/null 2>&1'
gate_refuses "legacy (non-prehashed) signature" "legacy" \
  'minisign -S -l -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m lem-release.txt -t "lem-release v3 0.1.0" >/dev/null 2>&1'
gate_refuses "trusted comment of another version" "trusted comment" \
  'minisign -S -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m lem-release.txt -t "lem-release v3 0.0.1" >/dev/null 2>&1'
gate_refuses "trusted comment with the old header (lem-release v2)" "trusted comment" \
  'minisign -S -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m lem-release.txt -t "lem-release v2 0.1.0" >/dev/null 2>&1'
gate_refuses "a tarball changed after signing" "does not match" 'printf x >>lem_0.1.0_linux_arm64.tar.gz'
gate_refuses "the manifest changed after signing" "does not verify" 'sed -i "s/^date .*/date 2025-11-30/" lem-release.txt'
gate_refuses "install.sh unsigned" "install.sh.minisig" 'rm install.sh.minisig'
gate_refuses "install.sh signed for another version" "trusted comment" \
  'minisign -S -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m install.sh -t "lem install.sh v1 0.0.1" >/dev/null 2>&1'
check "gate: verified with the wrong public key" bash -c '! lem-release verify -pub "$2" "$1" >/dev/null 2>&1' _ "$S" "$K/lem-OTHER-THROWAWAY-KEY.pub"
refuses "gate: -pinned (the production key $PRODID) refuses a release signed by a throwaway key" "does not trust" \
  lem-release verify -pinned "$S"
refuses "gate: -pinned refuses an unsigned release" "lem-release.txt.minisig" \
  bash -c 'rm -rf "$2" && cp -a "$1" "$2" && rm "$2/lem-release.txt.minisig" && lem-release verify -pinned "$2"' _ "$S" "$T/unsignedP"
# A build signed by another key than its binaries pin is refused, even with
# install.sh pinning the signing key; so is a lem_testkeys build, whose test
# key A secret is in the repository.
refuses "gate: binaries that pin another key than the signing one, though install.sh and the signature are right" "does not pin" \
  bash -c 'rm -rf "$2/nopin" && cp -a "$1" "$2/nopin" && bash "${10}" install-sh "$2/nopin/install.sh" "$5" &&
    "$6" version --formats >"$2/formats" && rm "$2/nopin/lem-release.txt" &&
    lem-release manifest -version 0.1.0 -commit "$7" -date "$8" -formats "$2/formats" -units "$9" -dir "$2/nopin" -o "$2/nopin/lem-release.txt" \
      install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz ${11} &&
    minisign -S -s "$3" -m "$2/nopin/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null 2>&1 &&
    minisign -S -s "$3" -m "$2/nopin/install.sh" -t "lem install.sh v1 0.1.0" >/dev/null 2>&1 && lem-release verify -pub "$4" "$2/nopin"' \
  _ "$A" "$T" "$K/lem-THROWAWAY-TEST-KEY.key" "$PUB" "$KEY" "$T/x/lem" "$COMMIT" "$DATE" "$SRC/internal/units" "$PINKEY" \
  "$([ "$GATE" = 1 ] && echo lem_0.1.0_darwin_arm64.tar.gz)"
TK="$SRC/internal/release/testdata/minisign"
TKEY="$(sed -n 2p "$TK/test-a.pub")"
rm -rf "$T/tk" "$T/outTK" && mkdir -p "$T/tk" "$T/outTK" && cp -a "$SRC" "$T/tk/src" &&
  LEM_BUILD_TAGS=lem_testkeys LEM_TEST_INSTALL_KEY="$TKEY" \
    bash "$T/tk/src/scripts/release/package.sh" "$T/tk/src" "$T/outTK" 0.1.0 "$COMMIT" "$DATE" "$EPOCH" "$T/dash" >"$T/outTK.log" 2>&1 &&
  minisign -S -s "$TK/test-a.key" -m "$T/outTK/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null 2>&1 &&
  minisign -S -s "$TK/test-a.key" -m "$T/outTK/install.sh" -t "lem install.sh v1 0.1.0" >/dev/null 2>&1
refuses "gate: a test-key release (lem_testkeys, signed by test key A) is refused: its lem pins test key A" "pins test key A" \
  lem-release verify -pub "$TK/test-a.pub" "$T/outTK"

# Gate closed (DARWIN_IN_RELEASE=0): the darwin tarball is in unreleased/ and
# SHA256SUMS, so the comparison covers it, but not in the manifest.
if [ "$GATE" = 1 ]; then
  check "darwin gate (open): a release build lists the darwin tarball, and nothing is unreleased" bash -c '
    test -f "$1/lem_0.1.0_darwin_arm64.tar.gz" && grep -q " lem_0.1.0_darwin_arm64.tar.gz$" "$1/lem-release.txt" && test ! -e "$1/unreleased"' _ "$T/outA"
  check "darwin gate (open): a release build's install.sh accepts a Mac (macos_builds=yes)" grep -qx $'\tmacos_builds=yes' "$T/outA/install.sh"
else
  check "darwin gate (closed): a release build lists no darwin tarball; it is in unreleased/ and in SHA256SUMS only" bash -c '
    ! ls "$1" | grep -q "^lem_.*darwin" && ! grep -q darwin "$1/lem-release.txt" &&
    test -f "$1/unreleased/lem_0.1.0_darwin_arm64.tar.gz" &&
    test "$(grep darwin "$1/SHA256SUMS" | cut -d" " -f3-)" = unreleased/lem_0.1.0_darwin_arm64.tar.gz &&
    grep -q "lem_0.1.0_darwin_arm64.tar.gz built, not released" "$1.log"' _ "$T/outA"
  check "darwin gate (closed): a release build's install.sh refuses a Mac at once (macos_builds=no)" grep -qx $'\tmacos_builds=no' "$T/outA/install.sh"
fi
# A darwin-only change is a mismatch in the darwin tarball and nowhere else.
echo "==> reproducible: a build with a darwin-only change"
check "reproducible: a build whose source differs in a darwin-only file builds" bash -c '
  rm -rf "$1" "$2" && mkdir -p "$(dirname "$1")" "$2" && cp -a "$3" "$1" &&
  printf "package main\n\nvar darwinOnlyProbe string\n\nfunc init() { darwinOnlyProbe = \"darwin-only change\" }\n" >"$1/cmd/lem/darwinonlyprobe_darwin.go" &&
  bash "$1/scripts/release/package.sh" "$1" "$2" 0.1.0 "$4" "$5" "$6" "$7" >"$2.log" 2>&1' _ "$T/e/src" "$T/outE" "$SRC" "$COMMIT" "$DATE" "$EPOCH" "$T/dash"
if release_compare "$T/outA" "$T/outE" >"$T/cmpE.log" 2>&1; then
  bad "reproducible: a change to the darwin build alone is a mismatch  [the comparison passed]"
elif grep -q 'MISMATCH: \(unreleased/\)\{0,1\}lem_0.1.0_darwin_arm64.tar.gz' "$T/cmpE.log" && ! grep -q 'MISMATCH: lem_0.1.0_linux' "$T/cmpE.log"; then
  ok "reproducible: a change to the darwin build alone is a mismatch (the darwin tarball, not the Linux ones)"
else
  bad "reproducible: a change to the darwin build alone is a mismatch  [$(cat "$T/cmpE.log")]"
fi
refuses "darwin gate: package.sh refuses a tree whose install.sh disagrees with DARWIN_IN_RELEASE" "install.sh must hold the one line" bash -c '
  rm -rf "$1" && cp -a "$2" "$1" && sed -i -e "s/^\tmacos_builds=no\$/\tmacos_builds=X/" -e "s/^\tmacos_builds=yes\$/\tmacos_builds=no/" -e "s/^\tmacos_builds=X\$/\tmacos_builds=yes/" "$1/install.sh" &&
  mkdir -p "$1.out" && bash "$1/scripts/release/package.sh" "$1" "$1.out" 0.1.0 "$3" 2025-11-29 1' _ "$T/disagree" "$SRC" "$COMMIT"
refuses "darwin gate: package.sh refuses an install.sh with another line mentioning macos_builds" "install.sh must hold the one line" bash -c '
  rm -rf "$1" && cp -a "$2" "$1" && sed -i "s/^\(\tmacos_builds=.*\)\$/\1\n\tmacos_builds+=yes/" "$1/install.sh" &&
  mkdir -p "$1.out" && bash "$1/scripts/release/package.sh" "$1" "$1.out" 0.1.0 "$3" 2025-11-29 1' _ "$T/thirdline" "$SRC" "$COMMIT"
refuses "darwin gate: package.sh refuses an install.sh whose guard line is not verbatim" "install.sh must hold the one line" bash -c '
  rm -rf "$1" && cp -a "$2" "$1" && sed -i "s/\[ \"\$macos_builds\" = yes \] || die/[ \"\$macos_builds\" = yes ] || true/" "$1/install.sh" &&
  grep -q "macos_builds\" = yes ] || true" "$1/install.sh" &&
  mkdir -p "$1.out" && bash "$1/scripts/release/package.sh" "$1" "$1.out" 0.1.0 "$3" 2025-11-29 1' _ "$T/guard" "$SRC" "$COMMIT"
refuses "darwin gate: LEM_TEST_DARWIN=1 is refused for a release build" "for test-key builds only" bash -c '
  mkdir -p "$1/outD" && LEM_TEST_DARWIN=1 bash "$2/scripts/release/package.sh" "$2" "$1/outD" 0.1.0 "$3" 2025-11-29 1' _ "$T" "$SRC" "$COMMIT"
tkd() { # DIR: a test-key build listing the darwin tarball
  rm -rf "$1" "$1.src" && mkdir -p "$1" && cp -a "$SRC" "$1.src" &&
    LEM_BUILD_TAGS=lem_testkeys LEM_TEST_INSTALL_KEY="$TKEY" LEM_TEST_DARWIN=1 \
      bash "$1.src/scripts/release/package.sh" "$1.src" "$1" 0.1.0 "$COMMIT" "$DATE" "$EPOCH" >"$1.log" 2>&1
}
D1="$T/outTKD1"
D2="$T/deeper/outTKD2"
check "darwin: a test-key build with LEM_TEST_DARWIN=1 lists lem_0.1.0_darwin_arm64.tar.gz, and nothing is unreleased" bash -c '
  '"$(declare -f tkd)"'; SRC=$2 TKEY=$3 COMMIT=$4 DATE=$5 EPOCH=$6 tkd "$1" &&
  test -f "$1/lem_0.1.0_darwin_arm64.tar.gz" && grep -q " lem_0.1.0_darwin_arm64.tar.gz$" "$1/lem-release.txt" && test ! -e "$1/unreleased"' _ "$D1" "$SRC" "$TKEY" "$COMMIT" "$DATE" "$EPOCH"
check "darwin: two test-key builds in different directories give the same darwin tarball" bash -c '
  '"$(declare -f tkd)"'; SRC=$2 TKEY=$3 COMMIT=$4 DATE=$5 EPOCH=$6 tkd "$7" && cmp -s "$1/lem_0.1.0_darwin_arm64.tar.gz" "$7/lem_0.1.0_darwin_arm64.tar.gz"' \
  _ "$D1" "$SRC" "$TKEY" "$COMMIT" "$DATE" "$EPOCH" "$D2"
check "darwin: the tarball holds exactly the darwin allowlist, no directory entries" bash -c '
  l="$(tar -tzf "$1/lem_0.1.0_darwin_arm64.tar.gz")" && ! grep -q "/$" <<<"$l" &&
  for n in lem units/gg.lem.engine.plist LICENSE THIRD_PARTY_NOTICES.md SOURCE licenses/go; do grep -qx "$n" <<<"$l" || exit 1; done &&
  ! grep -vE "^(lem|units/gg\.lem\.engine\.plist|LICENSE|THIRD_PARTY_NOTICES\.md|SOURCE|licenses/[a-z0-9][a-z0-9._-]{0,127})$" <<<"$l"' _ "$D1"
check "darwin: units/ are the source tree's plist templates byte for byte" bash -c '
  d=$(mktemp -d); tar -xzf "$1/lem_0.1.0_darwin_arm64.tar.gz" -C "$d" units &&
  cmp -s "$d/units/gg.lem.engine.plist" "$2/gg.lem.engine.plist"' _ "$D1" "$SRC/internal/units"
check "darwin: lem is a 64-bit Mach-O arm64 executable (cf fa ed fe, CPU 0x0100000c), mode 0755" bash -c '
  d=$(mktemp -d); tar -xzf "$1/lem_0.1.0_darwin_arm64.tar.gz" -C "$d" lem && test -x "$d/lem" &&
  test "$(od -An -v -tx1 -N8 "$d/lem" | tr -d " \n")" = cffaedfe0c000001 &&
  tar -tvzf "$1/lem_0.1.0_darwin_arm64.tar.gz" --numeric-owner lem | grep -q "^-rwxr-xr-x 0/0 "' _ "$D1"
if [ "$GATE" = 1 ]; then
  check "darwin: the test-key build's install.sh is the same with or without LEM_TEST_DARWIN (both accept a Mac)" \
    cmp -s "$D1/install.sh" "$T/outTK/install.sh"
else
  check "darwin: the test-key build's install.sh accepts a Mac, and differs only in that line" bash -c '
    grep -qx "$(printf "\tmacos_builds=yes")" "$1/install.sh" &&
    diff <(sed "s/^\tmacos_builds=yes\$/\tmacos_builds=no/" "$1/install.sh") "$2/install.sh" >/dev/null' _ "$D1" "$T/outTK"
fi
check "darwin: the Linux tarballs of that build are the same with or without LEM_TEST_DARWIN" bash -c '
  cmp -s "$1/lem_0.1.0_linux_amd64.tar.gz" "$2/lem_0.1.0_linux_amd64.tar.gz" && cmp -s "$1/lem_0.1.0_linux_arm64.tar.gz" "$2/lem_0.1.0_linux_arm64.tar.gz"' _ "$D1" "$T/outTK"

# Shipping Macs is one reviewed change of three lines together:
# DARWIN_IN_RELEASE=1, lem-release's DarwinReleased = true and install.sh's
# macos_builds=yes. The flipped ceremony tree must build, sign and verify with
# its own lem-release, today's lem-release must refuse it, and its Linux
# assets must equal the ceremony build's byte for byte.
if [ "$GATE" = 0 ]; then
  echo "==> the gate flip, rehearsed"
  F="$T/flip/src"
  FO="$T/outFlip"
  flip_ok=no
  ceremony_src "$F" &&
    sed -i 's/^DARWIN_IN_RELEASE=0$/DARWIN_IN_RELEASE=1/' "$F/scripts/release/package.sh" &&
    sed -i 's/^const DarwinReleased = false$/const DarwinReleased = true/' "$F/internal/release/cmd/lem-release/main.go" &&
    sed -i 's/^\tmacos_builds=no$/\tmacos_builds=yes/' "$F/install.sh" &&
    test "$(diff -r "$T/cer/src" "$F" | grep -c '^[<>]')" = 6 &&
    mkdir -p "$FO" && bash "$F/scripts/release/package.sh" "$F" "$FO" 0.1.0 "$COMMIT" "$DATE" "$EPOCH" "$T/dash" >"$FO.log" 2>&1 &&
    (cd "$F" && go build -mod=vendor -trimpath -o "$T/lem-release-open" ./internal/release/cmd/lem-release) &&
    minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$FO/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null 2>&1 &&
    minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$FO/install.sh" -t "lem install.sh v1 0.1.0" >/dev/null 2>&1 && flip_ok=yes
  check "flip: the ceremony tree with the three owners flipped (and nothing else) builds and signs [$(tail -n 2 "$FO.log" 2>/dev/null | tr '\n' ' ')]" test "$flip_ok" = yes
  check "flip: its release lists lem_0.1.0_darwin_arm64.tar.gz, nothing is unreleased, install.sh accepts a Mac" bash -c '
    test -f "$1/lem_0.1.0_darwin_arm64.tar.gz" && grep -q " lem_0.1.0_darwin_arm64.tar.gz$" "$1/lem-release.txt" &&
    test ! -e "$1/unreleased" && grep -qx "$(printf "\tmacos_builds=yes")" "$1/install.sh" &&
    test "$(awk "{print \$2}" "$1/SHA256SUMS" | tr "\n" " ")" = "install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem-release.txt lem_0.1.0_darwin_arm64.tar.gz lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz "' _ "$FO"
  check "flip: the flipped lem-release verifies it, the darwin tarball among the files to publish" bash -c '
    l=$("$1" verify -pub "$2" -list "$3" 2>/dev/null) && test "$(wc -l <<<"$l")" = 9 && grep -qx lem_0.1.0_darwin_arm64.tar.gz <<<"$l"' _ "$T/lem-release-open" "$PUB" "$FO"
  refuses "flip: today's lem-release (the gate closed) refuses that release" "the darwin gate" lem-release verify -pub "$PUB" "$FO"
  check "flip: the flipped tree's own darwin gate tests pass (TestDarwinGate*, TestVerify*)" bash -c '
    cd "$1" && go test -count=1 -run "DarwinGate|Verify" ./internal/release/cmd/lem-release/ >"$2" 2>&1' _ "$F" "$T/flip-go-test.log"
  check "flip: the Linux engine and control-plane tarballs are the ceremony build's byte for byte; install.sh differs in its macos_builds line only" bash -c '
    for n in lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz lem-control_0.1.0_linux_amd64.tar.gz; do cmp -s "$1/$n" "$2/$n" || exit 1; done &&
    diff <(sed "s/^\tmacos_builds=yes\$/\tmacos_builds=no/" "$1/install.sh") "$2/install.sh" >/dev/null' _ "$FO" "$CER"
fi

echo "==> the ceremony scripts against a local origin"
export GIT_CONFIG_GLOBAL="$T/gitconfig"
git config --global user.email t@example.invalid
git config --global user.name test
git config --global init.defaultBranch main
git config --global advice.detachedHead false
git init -q --bare "$T/origin.git"
R="$T/repo"
git init -q "$R"
mkdir -p "$R/scripts"
cp -a "$SRC/scripts/." "$R/scripts/"
cp "$SRC/install.sh" "$R/install.sh" && bash "$PINKEY" install-sh "$R/install.sh" "$KEY"
cp "$PUB" "$R/lem-release.pub"
echo '[]' >"$R/quarantine.json"
(cd "$R" && git add -A && git commit -qm one && git remote add origin "$T/origin.git" && git push -q origin main 2>/dev/null)
SHA1="$(git -C "$R" rev-parse HEAD)"
(cd "$R" && echo two >two && git add two && git commit -qm two && git push -q origin main 2>/dev/null)
SHA2="$(git -C "$R" rev-parse HEAD)"
held='[{"id": "runtime › webkit › a.spec.ts › x", "since": "2026-12-23", "until": "9999-01-01", "issue": 900, "cause": "unknown"}]'
main_holds() { # LIST: origin's main gets that quarantine.json, and no checkout is touched
  local tree
  tree="$(git -C "$T/origin.git" ls-tree main | sed "s/ blob [0-9a-f]*\tquarantine.json\$/ blob $(git -C "$T/origin.git" hash-object -w --stdin <<<"$1")\tquarantine.json/" | git -C "$T/origin.git" mktree)" &&
    git -C "$T/origin.git" update-ref refs/heads/main "$(git -C "$T/origin.git" commit-tree -p main -m "quarantine.json" "$tree")"
}
main_held_nothing() { git -C "$T/origin.git" update-ref refs/heads/main main~1; } # main_holds undone, its commit with it
git -C "$R" tag v0.1.0 "$SHA2" && git -C "$R" push -q origin v0.1.0 2>/dev/null
# CI's release-hashes artifact; its content does not matter to the guards.
CIH="$T/cihashes"
mkdir -p "$CIH" && cp "$T/outA/SHA256SUMS" "$T/outA/lem-release.txt" "$CIH/"
build_guard() { (cd "$R" && LEM_RELEASE_GUARDS_ONLY=1 bash scripts/release-build.sh "$@"); }
G="$(declare -f build_guard); R=$R"
check "guard: clean, HEAD = SHA = the remote tag: the guards pass" bash -c "$G; build_guard v0.1.0 $SHA2 --ci-hashes $CIH >/dev/null 2>&1"
refuses "reproducible: a release build without CI's hashes" "--ci-hashes DIR is required" bash -c "$G; build_guard v0.1.0 $SHA2"
refuses "guard: a dirty checkout" "not clean" bash -c "echo x >$R/untracked; $G; build_guard v0.1.0 $SHA2 --ci-hashes $CIH; r=\$?; rm $R/untracked; exit \$r"
refuses "guard: HEAD is not SHA" "check out the commit" bash -c "$G; build_guard v0.1.0 $SHA1 --ci-hashes $CIH"
refuses "guard: a short SHA" "full 40-hex" bash -c "$G; build_guard v0.1.0 ${SHA2:0:12} --ci-hashes $CIH"
refuses "guard: the tag missing on origin" "does not exist on origin" bash -c "$G; build_guard v0.2.0 $SHA2 --ci-hashes $CIH"
git -C "$R" tag -f v0.1.1 "$SHA1" >/dev/null && git -C "$R" push -q origin v0.1.1 2>/dev/null
refuses "guard: the remote tag names another commit" "names $SHA1, not $SHA2" bash -c "$G; build_guard v0.1.1 $SHA2 --ci-hashes $CIH"
refuses "no build tags: LEM_BUILD_TAGS=lem_testkeys" "without build tags" bash -c "$G; LEM_BUILD_TAGS=lem_testkeys build_guard v0.1.0 $SHA2 --ci-hashes $CIH"
refuses "no build tags: GOFLAGS=-tags=lem_testkeys" "without build tags" bash -c "$G; GOFLAGS=-tags=lem_testkeys build_guard v0.1.0 $SHA2 --ci-hashes $CIH"
git -C "$R" checkout -q "$SHA2"
sed -i "s|^\trelease_key=.*|\trelease_key=''|" "$R/install.sh"
git -C "$R" commit -qam nokey
SHA3="$(git -C "$R" rev-parse HEAD)"
git -C "$R" tag v0.3.0 && git -C "$R" push -q origin v0.3.0 2>/dev/null
refuses "the ceremony first: a tree pinning no key" "run the key ceremony first" \
  bash -c "$G; build_guard v0.3.0 $SHA3 --ci-hashes $CIH"
check "... while CI's comparison build (--ci) of that tree passes the guards" \
  bash -c "$G; build_guard v0.3.0 $SHA3 --ci >/dev/null 2>&1"
git -C "$R" checkout -q main

FB="$T/fakebin"
mkdir -p "$FB"
cat >"$FB/gh" <<'EOF'
#!/usr/bin/env bash
# A fake gh with one release's state (none, draft, published) in GH_STATE.
echo "gh $*" >>"$GH_LOG"
st="$(cat "$GH_STATE" 2>/dev/null || echo none)"
case "$1 $2" in
  "release view")
    [ "$st" = none ] && exit 1
    case "$*" in *isDraft*) if [ "$st" = draft ]; then echo true; else echo false; fi ;; esac
    ;;
  "release create") echo draft >"$GH_STATE" ;;
  "release upload")
    [ -n "${GH_FAIL_UPLOAD:-}" ] && { echo "upload failed" >&2; exit 1; }
    # The race: the tag moves on origin between upload and publish.
    if [ -n "${GH_MOVE_TAG_ON_UPLOAD:-}" ]; then
      git -C "$GH_REPO" tag -f "$GH_MOVE_TAG_ON_UPLOAD" HEAD~1 >/dev/null && git -C "$GH_REPO" push -qf origin "$GH_MOVE_TAG_ON_UPLOAD" 2>/dev/null
    fi
    ;;
  "release edit") case "$*" in *--draft=false*) echo published >"$GH_STATE" ;; esac ;;
  "release delete") echo none >"$GH_STATE" ;;
esac
exit 0
EOF
chmod +x "$FB/gh"
publish() { # extra env..., then args; GH_INIT=STATE among them: the release's state before
  local init=none a
  for a in "$@"; do case "$a" in GH_INIT=*) init="${a#GH_INIT=}" ;; esac; done
  : >"$T/gh.log"
  echo "$init" >"$T/gh.state"
  (cd "$R" && env PATH="$FB:$PATH" GH_LOG="$T/gh.log" GH_STATE="$T/gh.state" GH_REPO="$R" \
    LEM_RELEASE_VERIFY="lem-release verify -pub $PUB -list" "$@")
}
signed "$S" 0.1.0 "$SHA2" >/dev/null 2>&1
SRC1="$T/signed-rc"
check "publish: a candidate's directory for the tests below (0.2.0-rc.1 at the tagged commit) verifies" bash -c "
  $(declare -f signed release_record release_compare); CER=$CER K=$K
  signed $SRC1 0.2.0-rc.1 $SHA2 && lem-release verify -pub $PUB $SRC1 2>&1 | grep -q 'verified release 0.2.0-rc.1 (.*commit $SHA2)'"
check "publish: a verified release: draft, upload exactly the verified copy, then publish" bash -c "
  $(declare -f publish); T=$T R=$R FB=$FB PUB=$PUB
  publish bash scripts/release-publish.sh v0.1.0 $SHA2 --dir $S >/dev/null 2>&1 &&
  test \"\$(cut -d' ' -f1-3 $T/gh.log | tr '\n' '|')\" = 'gh release view|gh release create|gh release upload|gh release edit|' &&
  up=\$(sed -n 3p $T/gh.log | tr ' ' '\n' | grep '^/') && test \"\$(wc -l <<<\"\$up\")\" = $((8 + GATE)) && ! grep -q '^$S/' <<<\"\$up\" &&
  grep -q -- '--draft=false' $T/gh.log && grep -q -- '--verify-tag' $T/gh.log && test \"\$(cat $T/gh.state)\" = published"
check "publish: the default notes carry the key ID and the key itself, from the commit's lem-release.pub" bash -c '
  c="$(grep "^gh release create" "$1")" && grep -qF "release key $2: $3 " <<<"$c" && grep -qF -- "-P $3" <<<"$c"' _ "$T/gh.log" "$KEYID" "$KEY"
check "publish: the default notes say to upgrade the control plane before the machines" bash -c '
  grep "^gh release create" "$1" | grep -qF "Upgrading: the control plane first, then the machines"' _ "$T/gh.log"
# What gh was told about the release: on both the draft's creation and its publication.
gh_kind() { # LOG, then the wanted --latest value, then yes or no: --prerelease is passed
  local n=0 line
  while read -r line; do
    n=$((n + 1))
    grep -qF -- " --latest=$2" <<<"$line" && [ "$(grep -o -- '--latest=' <<<"$line" | wc -l)" = 1 ] || return 1
    if [ "$3" = yes ]; then grep -qF -- ' --prerelease' <<<"$line" || return 1; else ! grep -qF -- '--prerelease' <<<"$line" || return 1; fi
  done < <(grep -E '^gh release (create|edit) ' "$1")
  [ "$n" = 2 ]
}
check "publish: a stable tag is the latest release and no pre-release" gh_kind "$T/gh.log" true no
publishes() { # name, latest, prerelease, tag, flags...
  local name="$1" latest="$2" pre="$3" tag="$4" out dir="$S"
  shift 4
  [ "$tag" = v0.1.0 ] || dir="$SRC1"
  if ! out="$(publish bash scripts/release-publish.sh "$tag" "$SHA2" --dir "$dir" "$@" 2>&1)"; then
    bad "publish: $name  [refused: $(tail -n 2 <<<"$out")]"
  elif ! gh_kind "$T/gh.log" "$latest" "$pre" || [ "$(cat "$T/gh.state")" != published ]; then
    bad "publish: $name  [$(grep -E '^gh release (create|edit) ' "$T/gh.log" | cut -c1-160 | tr '\n' '|')]"
  else
    ok "publish: $name"
  fi
}
publishes "a stable tag with --latest: the same" true no v0.1.0 --latest
publishes "a stable tag with --not-latest: not the latest, no pre-release" false no v0.1.0 --not-latest
git -C "$R" tag v0.2.0-rc.1 "$SHA2" && git -C "$R" push -q origin v0.2.0-rc.1 2>/dev/null
publishes "a release candidate: a pre-release, and not the latest, with no flag" false yes v0.2.0-rc.1
publishes "a release candidate with --not-latest: the same" false yes v0.2.0-rc.1 --not-latest
rc_refuses() { # flags...
  local out
  if out="$(publish bash scripts/release-publish.sh v0.2.0-rc.1 "$SHA2" --dir "$SRC1" "$@" 2>&1)"; then
    bad "publish: a release candidate asked to be the latest ($*)  [published]"
  elif ! grep -qF -- "v0.2.0-rc.1 is a release candidate" <<<"$out"; then
    bad "publish: a release candidate asked to be the latest ($*)  [refused, not for being a candidate: $(tail -n 2 <<<"$out")]"
  elif [ -s "$T/gh.log" ]; then
    bad "publish: a release candidate asked to be the latest ($*)  [gh was called: $(cat "$T/gh.log")]"
  else
    ok "publish: a release candidate asked to be the latest ($*) is refused before gh is called"
  fi
}
rc_refuses --latest
rc_refuses --notes /dev/null --latest
# Every other check holds the directory against its own manifest: these hold it against the tag.
not_this_tag() { # name, message, tag, the directory's version, its commit
  local name="$1" want="$2" tag="$3" out
  signed "$T/p" "$4" "$5" >/dev/null 2>&1
  if out="$(publish bash scripts/release-publish.sh "$tag" "$SHA2" --dir "$T/p" 2>&1)"; then
    bad "publish: $name  [published: $(grep -E '^gh release (create|edit) ' "$T/gh.log" | cut -c1-90 | tr '\n' '|')]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "publish: $name  [refused, not for \"$want\": $(tail -n 2 <<<"$out")]"
  elif grep -qE '^gh release (create|upload|edit|delete)' "$T/gh.log"; then
    bad "publish: $name  [gh was asked to change something: $(cat "$T/gh.log")]"
  else
    ok "publish: $name (nothing created or uploaded)"
  fi
}
not_this_tag "a candidate's signed directory under the stable tag" "holds release 0.2.0-rc.1, not 0.1.0" v0.1.0 0.2.0-rc.1 "$SHA2"
not_this_tag "a stable release's signed directory under a candidate's tag" "holds release 0.1.0, not 0.2.0-rc.1" v0.2.0-rc.1 0.1.0 "$SHA2"
not_this_tag "a directory built from another commit than the tag's" "was built from commit $SHA1, not $SHA2" v0.1.0 0.1.0 "$SHA1"
no_gh() { ! grep -qE '^gh release (create|upload|edit|delete)' "$T/gh.log"; }
pub_refuses() { # name, message, setup [env...]
  local name="$1" want="$2" setup="$3" out
  shift 3
  signed "$T/p" 0.1.0 "$SHA2" >/dev/null 2>&1 && (cd "$T/p" && eval "$setup")
  if out="$(publish env "$@" bash scripts/release-publish.sh v0.1.0 "$SHA2" --dir "$T/p" 2>&1)"; then
    bad "publish: $name  [published]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "publish: $name  [refused, not for \"$want\": $(tail -n 2 <<<"$out")]"
  elif ! no_gh; then
    bad "publish: $name  [gh was asked to change something: $(cat "$T/gh.log")]"
  else
    ok "publish: $name (nothing created or uploaded)"
  fi
}
pub_refuses "unsigned" "sign the manifest first" 'rm lem-release.txt.minisig'
pub_refuses "signed by another key" "does not verify" \
  'minisign -S -s '"$K"'/lem-OTHER-THROWAWAY-KEY.key -m lem-release.txt -t "lem-release v3 0.1.0" >/dev/null 2>&1'
pub_refuses "a file altered after the comparison" "is not the file the comparison with CI's build" 'printf x >>lem-0.1.0-src.tar.gz'
pub_refuses "no comparison record" "has no CI-COMPARED record" 'rm CI-COMPARED'
pub_refuses "a comparison record of other hashes" "has no CI-COMPARED record" 'echo "x y" >>SHA256SUMS'
pub_refuses "a draft of this tag exists already" "a draft release v0.1.0 exists" ':' GH_INIT=draft
pub_refuses "this tag is published already" "already published" ':' GH_INIT=published
main_holds "$held"
pub_refuses "a stable release built without a candidate, a quarantined test of unknown cause" "its cause is unknown" ':'
main_held_nothing
pub_refuses "LEM_RELEASE_VERIFY outside the release-test image" "honoured only inside the release-test image" ':' LEM_RELEASE_TEST_CONTAINER=
git -C "$R" tag -f v0.1.0 "$SHA1" >/dev/null && git -C "$R" push -qf origin v0.1.0 2>/dev/null
pub_refuses "guard: the tag moved on origin since the build" "it moved since the build" ':'
git -C "$R" tag -f v0.1.0 "$SHA2" >/dev/null && git -C "$R" push -qf origin v0.1.0 2>/dev/null
pub_cleans() { # name, message, env...
  local name="$1" want="$2" out
  shift 2
  signed "$T/p" 0.1.0 "$SHA2" >/dev/null 2>&1
  if out="$(publish env "$@" bash scripts/release-publish.sh v0.1.0 "$SHA2" --dir "$T/p" 2>&1)"; then
    bad "publish: $name  [published]"
  elif ! grep -qF -- "$want" <<<"$out" || grep -q -- '--draft=false' "$T/gh.log" ||
    ! grep -q '^gh release delete v0.1.0 --yes' "$T/gh.log" || [ "$(cat "$T/gh.state")" != none ]; then
    bad "publish: $name  [$(tail -n 2 <<<"$out") | $(tr '\n' '|' <"$T/gh.log")]"
  else
    ok "publish: $name: never published, and the draft is removed again"
  fi
}
pub_cleans "guard: the tag moved between upload and publish" "it moved since the build" GH_MOVE_TAG_ON_UPLOAD=v0.1.0
git -C "$R" tag -f v0.1.0 "$SHA2" >/dev/null && git -C "$R" push -qf origin v0.1.0 2>/dev/null
pub_cleans "the upload failed" "the upload failed" GH_FAIL_UPLOAD=1


echo "==> a stable release ships what its candidate shipped (scripts/release/candidate.sh)"
FBR="$T/fakebin-rc"
mkdir -p "$FBR" "$T/assets" "$T/builds"
cat >"$FBR/gh" <<'EOF'
#!/usr/bin/env bash
# A fake gh: GitHub's API answers from the local origin (GH_ORIGIN) and the
# releases in GH_RELEASES (JSON), the published assets from GH_ASSETS/<tag>/,
# workflow runs from GH_RUNS/runs.json and each run's artifacts from
# GH_RUNS/<run id>/<name>/ (any workflow's, any event's, as on GitHub), and
# the one release being
# published here has its state (none, draft, published) in GH_STATE.
echo "gh $*" >>"$GH_LOG"
[ -z "${GH_FAIL_API:-}" ] || { echo "HTTP 502" >&2; exit 1; }
[ "${GH_REPO:-}" = lem-app/lem ] || { echo "fake gh: asked about ${GH_REPO:-no repository}, not origin's lem-app/lem" >&2; exit 1; }
if [ "$1" = api ]; then
  shift
  path="" jqx=.
  while [ $# -gt 0 ]; do
    case "$1" in --jq) jqx="$2"; shift 2 ;; -*) shift ;; *) path="$1"; shift ;; esac
  done
  case "$path" in
    'repos/{owner}/{repo}/releases?per_page=100') cat "$GH_RELEASES" ;;
    'repos/{owner}/{repo}/actions/workflows/'*'/runs?'*)
      # GitHub's own filters: the workflow file, and the query's event and head_sha.
      wf="${path#*/workflows/}" && wf="${wf%%/runs?*}" && q="${path#*\?}"
      ev="$(tr '&' '\n' <<<"$q" | sed -n 's/^event=//p')" sha="$(tr '&' '\n' <<<"$q" | sed -n 's/^head_sha=//p')"
      jq --arg p ".github/workflows/$wf" --arg e "$ev" --arg s "$sha" \
        '{workflow_runs: [.[] | select(.path == $p and ($e == "" or .event == $e) and ($s == "" or .head_sha == $s))]}' "$GH_RUNS/runs.json" ;;
    'repos/{owner}/{repo}/git/ref/tags/'*)
      o="$(git -C "$GH_ORIGIN" rev-parse -q --verify "refs/tags/${path##*/}")" || exit 1
      jq -n --arg t "$(git -C "$GH_ORIGIN" cat-file -t "$o")" --arg s "$o" '{object: {type: $t, sha: $s}}' ;;
    'repos/{owner}/{repo}/git/tags/'*)
      t="$(git -C "$GH_ORIGIN" cat-file tag "${path##*/}")" || exit 1
      sed '1,/^$/d' <<<"$t" | jq -Rs --arg o "$(sed -n 's/^object //p' <<<"$t" | head -n 1)" --arg y "$(sed -n 's/^type //p' <<<"$t" | head -n 1)" \
        '{message: ., object: {sha: $o, type: $y}}' ;;
    *) echo "fake gh: no answer for $path" >&2; exit 1 ;;
  esac | jq -r "$jqx"
  exit "${PIPESTATUS[0]}"
fi
if [ "$1 $2" = "release download" ]; then
  tag="$3" dir=""
  pats=()
  shift 3
  while [ $# -gt 0 ]; do
    case "$1" in --pattern) pats+=("$2"); shift 2 ;; --dir) dir="$2"; shift 2 ;; *) shift ;; esac
  done
  [ -d "$GH_ASSETS/$tag" ] || { echo "release not found" >&2; exit 1; }
  [ "${#pats[@]}" != 0 ] || pats=($(ls "$GH_ASSETS/$tag"))
  for p in "${pats[@]}"; do
    [ ! -e "$dir/$p" ] || { echo "$dir/$p already exists" >&2; exit 1; }
    cp "$GH_ASSETS/$tag/$p" "$dir/" || exit 1
  done
  exit 0
fi
if [ "$1 $2" = "run download" ]; then
  name="" dir=. id=""
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in --name) name="$2"; shift 2 ;; --dir) dir="$2"; shift 2 ;; --repo) shift 2 ;; -*) shift ;; *) id="$1"; shift ;; esac
  done
  # Without a run ID, gh takes the newest artifact of that name, from whatever run uploaded it.
  [ -n "$id" ] || id="$(ls "$GH_RUNS" | grep -E '^[0-9]+$' | sort -n | while read -r r; do [ -d "$GH_RUNS/$r/$name" ] && echo "$r"; done | tail -n 1)"
  [ -n "$name" ] && [ -n "$id" ] && [ -d "$GH_RUNS/$id/$name" ] || { echo "no artifact $name in run ${id:-(none)}" >&2; exit 1; }
  mkdir -p "$dir" && cp "$GH_RUNS/$id/$name"/* "$dir/"
  exit
fi
st="$(cat "$GH_STATE" 2>/dev/null || echo none)"
case "$1 $2" in
  "release view")
    [ "$st" = none ] && exit 1
    case "$*" in *isDraft*) if [ "$st" = draft ]; then echo true; else echo false; fi ;; esac
    exit 0
    ;;
  "release create") echo draft >"$GH_STATE"; exit 0 ;;
  "release upload") exit 0 ;;
  "release edit") case "$*" in *--draft=false*) echo published >"$GH_STATE" ;; esac; exit 0 ;;
  "release delete") echo none >"$GH_STATE"; exit 0 ;;
esac
exit 1
EOF
chmod +x "$FBR/gh"
# The container build's stand-in: the prepared build of VERSION.
cat >"$T/fakebuild" <<'EOF'
#!/usr/bin/env bash
echo "build $1" >>"$BUILD_LOG"
cp -a "$BUILDS/$1/." "$2/" && rm -f "$2"/*.minisig "$2/CI-COMPARED"
EOF
chmod +x "$T/fakebuild"
# Published releases, tag:published or tag:draft.
jq -n '[$ARGS.positional[] | split(":") | {tag_name: .[0], draft: (.[1] == "draft")}]' --args \
  v0.4.0-rc.1:published v0.4.0-rc.9:published v0.4.0-rc.10:published v0.4.0-rc.11:draft \
  v0.5.0-rc.1:published v0.5.0-rc.2:published \
  v0.8.0-rc.1:published v0.8.1-rc.1:published v0.8.2-rc.1:published v0.8.3-rc.1:published v0.8.4-rc.1:published \
  v0.6.1-rc.1:draft >"$T/releases.json"
(
  cd "$R" &&
    git tag v0.4.0-rc.1 "$SHA1" && git tag v0.4.0-rc.9 "$SHA1" && git tag -a -m 'Lem 0.4.0-rc.10' v0.4.0-rc.10 "$SHA2" && git tag v0.4.0-rc.11 "$SHA1" &&
    git tag v0.4.0 "$SHA2" &&
    git tag v0.5.0-rc.1 "$SHA2" && git tag v0.5.0-rc.2 "$SHA1" &&
    git tag -a -m $'Lem 0.5.0\n\nNo-candidate: says so, while a candidate exists' v0.5.0 "$SHA2" &&
    git tag v0.6.0 "$SHA2" &&
    git tag v0.6.1-rc.1 "$SHA2" && git tag -a -m 'Lem 0.6.1' v0.6.1 "$SHA2" &&
    git tag -a -m $'Lem 0.7.0\n\nNo-candidate: a fix that could not wait for one' v0.7.0 "$SHA2" &&
    git tag -a -m $'Lem 0.7.1\n\nNo-candidate:   ' v0.7.1 "$SHA2" &&
    for v in 0.8.0 0.8.1 0.8.2 0.8.3 0.8.4; do git tag "v$v-rc.1" "$SHA2" && git tag "v$v" "$SHA2" || exit 1; done &&
    git push -q origin --tags 2>/dev/null &&
    git remote set-url origin https://github.com/lem-app/lem.git &&
    git remote add upstream https://github.com/someone-else/lem.git &&
    git config --global url."$T/origin.git".insteadOf https://github.com/lem-app/lem.git
) || bad "candidate: the test's tags"
# From here origin is GitHub's lem-app/lem by its URL (git reaches the local
# origin in its place); the fake gh answers for no other repository.
cand() { # command...: in the checkout, with the fake gh
  (cd "$R" && env PATH="$FBR:$PATH" GH_LOG="$T/ghr.log" GH_RELEASES="$T/releases.json" GH_ORIGIN="$T/origin.git" \
    GH_ASSETS="$T/assets" GH_STATE="$T/ghr.state" GH_RUNS="$T/runs" BUILDS="$T/builds" BUILD_LOG="$T/build.log" "$@")
}
cand_passes() { # name, wanted output line (grep -E), tag, then env...
  local name="$1" want="$2" tag="$3" out
  shift 3
  : >"$T/ghr.log"
  if ! out="$(cand env "$@" bash scripts/release/candidate.sh "$tag" "$SHA2" 2>&1)"; then
    bad "candidate: $name  [refused: $(tail -n 2 <<<"$out")]"
  elif ! grep -qE -- "$want" <<<"$out"; then
    bad "candidate: $name  [passed, without \"$want\": $out]"
  else
    ok "candidate: $name"
  fi
}
cand_refuses() { # name, message, tag, then env...
  local name="$1" want="$2" tag="$3"
  shift 3
  : >"$T/ghr.log"
  refuses "candidate: $name" "$want" cand env "$@" bash scripts/release/candidate.sh "$tag" "$SHA2"
}
cand_passes "a stable tag on its latest published candidate's commit (rc.10 over rc.9, the draft rc.11 not counted)" \
  "on $SHA2, the commit of its latest published candidate v0.4.0-rc.10\$" v0.4.0
cand_refuses "a stable tag on another commit than its latest published candidate (rc.1 on its commit does not count), its No-candidate: line not applying" \
  "its latest published candidate v0.5.0-rc.2 is on $SHA1" v0.5.0
cand_refuses "a stable tag with no published candidate" "No-candidate: <why>" v0.6.0
cand_refuses "a stable tag whose only candidate is a draft, its tag annotated with no reason" "No-candidate: <why>" v0.6.1
cand_refuses "a No-candidate: line with no reason" "No-candidate: <why>" v0.7.1
cand_passes "the override: no candidate, and the annotated tag's reason, logged" \
  "^candidate: OVERRIDE: v0.7.0 at $SHA2 is released without a candidate. The tag's reason: a fix that could not wait for one\$" v0.7.0
cand_passes "the override is a warning on CI" \
  "^::warning title=Released without a candidate::v0.7.0 at $SHA2 has no published candidate. The tag's reason: a fix that could not wait for one\$" \
  v0.7.0 GITHUB_ACTIONS=true
cand_refuses "GitHub's API failing refuses (fail closed)" "cannot list the published releases" v0.4.0 GH_FAIL_API=1
cand_passes "gh asks about origin's repository, not GH_REPO's or another remote's (an annotated candidate tag peeled)" \
  "latest published candidate v0.4.0-rc.10\$" v0.4.0 GH_REPO=someone-else/lem
cand_refuses "an origin that is not on GitHub" "is not a GitHub repository" v0.4.0 \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url GIT_CONFIG_VALUE_0=/srv/elsewhere.git
cand_passes "a candidate's own tag is not checked against anything" "is a release candidate itself" v0.4.0-rc.10
check "... and asks GitHub nothing" test ! -s "$T/ghr.log"

# What the candidates published: every asset of a build of them at SHA2.
prep() { # VERSION: a build of it at SHA2, and for a candidate what it published
  signed "$T/builds/$1" "$1" "$SHA2" >/dev/null 2>&1 || return 1
  case "$1" in *-rc.*)
    mkdir -p "$T/assets/v$1" &&
      (cd "$T/builds/$1" && find . -maxdepth 1 -type f ! -name SHA256SUMS ! -name CI-COMPARED -exec cp {} "$T/assets/v$1/" \;) ;;
  esac
  mkdir -p "$T/cih/$1" && cp "$T/builds/$1/SHA256SUMS" "$T/builds/$1/lem-release.txt" "$T/cih/$1/"
}
for v in 0.4.0-rc.10 0.7.0 0.8.0-rc.1 0.8.1-rc.1 0.8.2-rc.1 0.8.3-rc.1 0.8.4-rc.1; do prep "$v" || bad "candidate: preparing the build of $v"; done
# 0.8.0-rc.1 published a manifest whose linux/amd64 hash is not its tarball's (signed, so only the content differs).
awk '$1 == "file" && $4 ~ /^lem_.*_linux_amd64\.tar\.gz$/ {$2 = (substr($2, 1, 1) == "0" ? "1" : "0") substr($2, 2); d = 1} {print}' \
  "$T/builds/0.8.0-rc.1/lem-release.txt" >"$T/assets/v0.8.0-rc.1/lem-release.txt"
! cmp -s "$T/assets/v0.8.0-rc.1/lem-release.txt" "$T/builds/0.8.0-rc.1/lem-release.txt" ||
  bad "candidate: altering 0.8.0-rc.1's published manifest"
minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$T/assets/v0.8.0-rc.1/lem-release.txt" -t "lem-release v3 0.8.0-rc.1" >/dev/null 2>&1
# 0.8.4-rc.1 published a lem-control tarball that is not the one its manifest lists.
printf x >>"$T/assets/v0.8.4-rc.1/lem-control_0.8.4-rc.1_linux_amd64.tar.gz"
# 0.8.3-rc.1's published manifest is signed by the key, with another release's trusted comment.
minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$T/assets/v0.8.3-rc.1/lem-release.txt" -t "lem-release v3 0.8.3" >/dev/null 2>&1
# 0.8.1-rc.1's published manifest is signed by another key.
minisign -S -s "$K/lem-OTHER-THROWAWAY-KEY.key" -m "$T/assets/v0.8.1-rc.1/lem-release.txt" -t "lem-release v3 0.8.1-rc.1" >/dev/null 2>&1
# 0.8.2-rc.1 lists a file it did not publish.
rm "$T/assets/v0.8.2-rc.1/lem-0.8.2-rc.1-src.tar.gz"
# Workflow runs: release-check.yml's run for the push of each stable tag, with
# its record of what passed there. runs DIR, then id:path:event:sha:branch:conclusion:record...
runs() {
  local dir="$1" r id wf ev sha br co rec
  shift
  rm -rf "$dir" && mkdir -p "$dir" && echo '[]' >"$dir/runs.json"
  for r in "$@"; do
    IFS=: read -r id wf ev sha br co rec <<<"$r"
    jq --argjson i "$id" --arg p ".github/workflows/$wf" --arg e "$ev" --arg s "$sha" --arg b "$br" --arg c "$co" \
      '. + [{id: $i, path: $p, event: $e, head_sha: $s, head_branch: $b, status: "completed", conclusion: $c, head_repository: {full_name: "lem-app/lem"}}]' \
      "$dir/runs.json" >"$dir/runs.new" && mv "$dir/runs.new" "$dir/runs.json"
    mkdir -p "$dir/$id/release-promotable-$br" && echo "${rec//_/ }" >"$dir/$id/release-promotable-$br/promotable"
  done
}
good_runs=()
n=100
for t in v0.4.0:v0.4.0-rc.10 v0.5.0:v0.5.0-rc.2 v0.8.0:v0.8.0-rc.1 v0.8.1:v0.8.1-rc.1 v0.8.2:v0.8.2-rc.1 v0.8.3:v0.8.3-rc.1 v0.8.4:v0.8.4-rc.1; do
  good_runs+=("$n:release-check.yml:push:$SHA2:${t%%:*}:success:${t%%:*}_${SHA2}_${t#*:}")
  n=$((n + 1))
done
runs "$T/runs" "${good_runs[@]}"
# A forged record, the newest artifact of its name, from a run that is not release-check.yml's for the push of the tag.
forged="v0.4.0_${SHA2}_v0.4.0-rc.10"
runs "$T/runs-pr" "900:release-check.yml:pull_request:$SHA2:v0.4.0:success:$forged"
runs "$T/runs-otherwf" "900:other.yml:push:$SHA2:v0.4.0:success:$forged"
runs "$T/runs-failed" "900:release-check.yml:push:$SHA2:v0.4.0:failure:$forged"
runs "$T/runs-othersha" "900:release-check.yml:push:$SHA1:v0.4.0:success:$forged"
runs "$T/runs-two" "900:release-check.yml:push:$SHA2:v0.4.0:success:$forged" "901:release-check.yml:push:$SHA2:v0.4.0:success:$forged"
runs "$T/runs-newer-pr" "100:release-check.yml:push:$SHA2:v0.4.0:failure:$forged" "900:release-check.yml:pull_request:$SHA2:v0.4.0:success:$forged"
runs "$T/runs-other" "100:release-check.yml:push:$SHA2:v0.4.0:success:v0.4.0_${SHA2}_v0.4.0-rc.9"

echo "==> a stable release is its candidate, promoted (scripts/release-promote.sh)"
promote() { # TAG OUT, then env...
  local tag="$1" out="$2"
  shift 2
  : >"$T/ghr.log"
  rm -rf "$out"
  cand env GH_RUNS="$T/runs" "$@" bash scripts/release-promote.sh "$tag" "$SHA2" --out "$out"
}
P="$T/promoted"
check "promote: v0.4.0 from v0.4.0-rc.10, which it downloads and checks" bash -c "
  $(declare -f promote cand); T=$T R=$R FBR=$FBR SHA2=$SHA2
  out=\$(promote v0.4.0 $P 2>&1) || { echo \"\$out\" >&2; exit 1; }
  grep -q \"minisign -S -s <path to the release key> -m $P/lem-release.txt -t 'lem-release v3 0.4.0'\" <<<\"\$out\" &&
  grep -q \"minisign -S -s <path to the release key> -m $P/install.sh -t 'lem install.sh v1 0.4.0'\" <<<\"\$out\""
check "promote: every file the candidate published, byte for byte, under 0.4.0's names; nothing else" bash -c '
  n=0
  while read -r _ _ _ f; do
    cmp -s "$2/$f" "$1/${f/0.4.0-rc.10/0.4.0}" || { echo "differs: $f" >&2; exit 1; }
    n=$((n + 1))
  done < <(awk "\$1 == \"file\"" "$2/lem-release.txt")
  test "$(ls "$1" | grep -cv "^\(lem-release.txt\|SHA256SUMS\|PROMOTED\|candidate\)$")" = "$n" && [ "$n" -ge 6 ]' _ "$P" "$T/assets/v0.4.0-rc.10"
check "promote: the manifest is the candidate's with the version changed, and nothing else" bash -c '
  diff <(sed -e "2s/^version 0.4.0-rc.10$/version 0.4.0/" -e "s/_0\.4\.0-rc\.10_/_0.4.0_/; s/lem-0\.4\.0-rc\.10-src/lem-0.4.0-src/" "$2/lem-release.txt") "$1/lem-release.txt" &&
  test "$(sed -n 2p "$1/lem-release.txt")" = "version 0.4.0" && test "$(sed -n 3p "$1/lem-release.txt")" = "commit $3"' _ "$P" "$T/assets/v0.4.0-rc.10" "$SHA2"
check "promote: it signs nothing; it keeps the candidate's signed manifest and records the promotion" bash -c '
  test ! -e "$1/lem-release.txt.minisig" && test ! -e "$1/install.sh.minisig" &&
  cmp -s "$1/candidate/lem-release.txt" "$2/lem-release.txt" && cmp -s "$1/candidate/lem-release.txt.minisig" "$2/lem-release.txt.minisig" &&
  grep -qx "candidate $(sha256sum <"$2/lem-release.txt" | cut -c1-64)" "$1/PROMOTED" &&
  grep -qx "ours $(sha256sum <"$1/SHA256SUMS" | cut -c1-64)" "$1/PROMOTED"' _ "$P" "$T/assets/v0.4.0-rc.10"
minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$P/lem-release.txt" -t "lem-release v3 0.4.0" >/dev/null 2>&1
minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$P/install.sh" -t "lem install.sh v1 0.4.0" >/dev/null 2>&1
check "promote: signed as printed, the release passes the publication gate (the same reader as every installed lem's)" bash -c '
  lem-release verify -pub "$2" "$1" 2>&1 | grep -q "verified release 0.4.0 (.*commit $3)"' _ "$P" "$PUB" "$SHA2"
# The stand-in builds are the ceremony build relabelled to SHA2, while its lem
# carries COMMIT: the manifests beside it here name COMMIT, signed again.
check "promote: its lem is the candidate's, byte for byte; beside the promoted manifest it is 0.4.0, beside the candidate's 0.4.0-rc.10" bash -c '
  d="$(mktemp -d)" && e="$(mktemp -d)" && tar -xzf "$1/lem_0.4.0_linux_$4.tar.gz" -C "$d" lem && tar -xzf "$2/lem_0.4.0-rc.10_linux_$4.tar.gz" -C "$e" lem &&
  cmp -s "$d/lem" "$e/lem" &&
  sed "3s/^commit .*/commit $3/" "$1/lem-release.txt" >"$d/lem-release.txt" && sed "3s/^commit .*/commit $3/" "$2/lem-release.txt" >"$e/lem-release.txt" &&
  minisign -S -s "$5" -m "$d/lem-release.txt" -t "lem-release v3 0.4.0" >/dev/null 2>&1 &&
  minisign -S -s "$5" -m "$e/lem-release.txt" -t "lem-release v3 0.4.0-rc.10" >/dev/null 2>&1 &&
  test "$("$d/lem" version | sed -n 1p)" = "lem 0.4.0 (commit $3)" && test "$("$e/lem" version | sed -n 1p)" = "lem 0.4.0-rc.10 (commit $3)"' \
  _ "$P" "$T/assets/v0.4.0-rc.10" "$COMMIT" "$host" "$K/lem-THROWAWAY-TEST-KEY.key"
promote_refuses() { # name, message, tag, then env...: refused, and nothing written
  local name="$1" want="$2" tag="$3" out
  shift 3
  if out="$(promote "$tag" "$T/pout" "$@" 2>&1)"; then
    bad "promote: $name  [promoted]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "promote: $name  [refused, not for \"$want\": $(tail -n 3 <<<"$out")]"
  elif [ -e "$T/pout" ]; then
    bad "promote: $name  [refused, but $T/pout was written]"
  else
    ok "promote: $name (nothing written)"
  fi
}
promote_refuses "a candidate's tag" "not a stable release tag" v0.4.0-rc.10
promote_refuses "a stable tag on another commit than its latest candidate" "its latest published candidate v0.5.0-rc.2 is on $SHA1" v0.5.0
promote_refuses "a stable tag with no published candidate" "No-candidate: <why>" v0.6.0
promote_refuses "a stable tag whose only candidate is a draft" "No-candidate: <why>" v0.6.1
promote_refuses "a stable tag released without a candidate: built, not promoted" "is built, not promoted" v0.7.0
runs "$T/no-runs"
promote_refuses "release-check.yml not run on the tag" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/no-runs"
promote_refuses "a forged record from a pull request's run of release-check.yml" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/runs-pr"
promote_refuses "a forged record from another workflow's run" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/runs-otherwf"
promote_refuses "a record from a failed run of release-check.yml" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/runs-failed"
promote_refuses "a record from a run of another commit" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/runs-othersha"
promote_refuses "the tag's run failed, and a newer pull request's run holds a record" "release-check.yml has not passed on v0.4.0" v0.4.0 GH_RUNS="$T/runs-newer-pr"
promote_refuses "two successful runs for the tag: no choosing" "more than one successful run" v0.4.0 GH_RUNS="$T/runs-two"
promote_refuses "release-check.yml passed on another candidate" "not \"v0.4.0 $SHA2 v0.4.0-rc.10\"" v0.4.0 GH_RUNS="$T/runs-other"
promote_refuses "a candidate whose published tarball is not the one its signed manifest lists" \
  "v0.8.0-rc.1's published lem_0.8.0-rc.1_linux_amd64.tar.gz is not the file its signed manifest lists" v0.8.0
promote_refuses "... the control plane's too (no exception: these are the very bytes)" \
  "v0.8.4-rc.1's published lem-control_0.8.4-rc.1_linux_amd64.tar.gz is not the file" v0.8.4
promote_refuses "a candidate's manifest signed by another key" "does not verify with" v0.8.1
promote_refuses "a candidate's manifest signed with another release's trusted comment" \
  'signed with the trusted comment "lem-release v3 0.8.3", not "lem-release v3 0.8.3-rc.1"' v0.8.3
promote_refuses "a candidate that lists a file it did not publish" "v0.8.2-rc.1 lists lem-0.8.2-rc.1-src.tar.gz, which it did not publish" v0.8.2
main_holds "$held"
promote_refuses "a quarantined test of unknown cause (scripts/release/quarantine.sh)" "runtime › webkit › a.spec.ts › x (#900): its cause is unknown" v0.4.0
main_held_nothing
promote_refuses "GitHub's API failing (fail closed)" "cannot list the published releases" v0.4.0 GH_FAIL_API=1
check "promote: an existing output directory is refused, not overwritten" bash -c "
  $(declare -f promote cand); T=$T R=$R FBR=$FBR SHA2=$SHA2
  mkdir -p $T/pexists && echo keep >$T/pexists/f &&
  ! cand env GH_RUNS=$T/runs bash scripts/release-promote.sh v0.4.0 $SHA2 --out $T/pexists >/dev/null 2>&1 && test \"\$(cat $T/pexists/f)\" = keep"

echo "==> publishing a promotion: checked against the candidate GitHub serves, again"
pub_promoted() { # DIR, then env...
  local dir="$1"
  shift
  : >"$T/ghr.log"
  echo none >"$T/ghr.state"
  cand env GH_STATE="$T/ghr.state" LEM_RELEASE_VERIFY="lem-release verify -pub $PUB -list" "$@" \
    bash scripts/release-publish.sh v0.4.0 "$SHA2" --dir "$dir"
}
check "publish: the promoted, signed v0.4.0 is published, its notes naming the candidate" bash -c "
  $(declare -f pub_promoted cand); T=$T R=$R FBR=$FBR SHA2=$SHA2 PUB=$PUB
  out=\$(pub_promoted $P 2>&1) || { echo \"\$out\" >&2; exit 1; }
  grep -q 'v0.4.0 is v0.4.0-rc.10.s files, byte for byte' <<<\"\$out\" &&
  test \"\$(cat $T/ghr.state)\" = published &&
  grep '^gh release create' $T/ghr.log | grep -qF 'The files of v0.4.0-rc.10, byte for byte, as 0.4.0.'"
pub_promoted_refuses() { # name, message, mutation of a copy of the promoted directory
  local name="$1" want="$2" mut="$3" out
  rm -rf "$T/pp" && cp -a "$P" "$T/pp" && (cd "$T/pp" && eval "$mut") || { bad "publish: $name  [the setup failed]"; return; }
  if out="$(pub_promoted "$T/pp" 2>&1)"; then
    bad "publish: $name  [published]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "publish: $name  [refused, not for \"$want\": $(tail -n 3 <<<"$out")]"
  elif grep -qE '^gh release (create|upload|edit|delete)' "$T/ghr.log"; then
    bad "publish: $name  [gh was asked to change something: $(grep -E '^gh release' "$T/ghr.log" | tr '\n' '|')]"
  else
    ok "publish: $name (nothing created or uploaded)"
  fi
}
resign() { # in a promoted copy: the manifest signed again, SHA256SUMS and PROMOTED's own line recomputed
  minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m lem-release.txt -t "lem-release v3 0.4.0" >/dev/null 2>&1 &&
    find . -maxdepth 1 -type f ! -name SHA256SUMS ! -name PROMOTED ! -name '*.minisig' -printf '%P\n' | sort | xargs -d '\n' sha256sum -- >SHA256SUMS &&
    sed -i "s/^ours .*/ours $(sha256sum <SHA256SUMS | cut -c1-64)/" PROMOTED
}
RS="K=$K; $(declare -f resign)"
pub_promoted_refuses "a stable manifest whose hashes differ from the candidate's (a rebuilt tarball in place of the candidate's), signed" \
  "is not v0.4.0-rc.10's signed manifest with the version 0.4.0" \
  "$RS; printf x >>lem_0.4.0_linux_arm64.tar.gz && awk -v s=\"\$(sha256sum <lem_0.4.0_linux_arm64.tar.gz | cut -c1-64)\" -v z=\"\$(stat -c %s lem_0.4.0_linux_arm64.tar.gz)\" '\$1 == \"file\" && \$4 == \"lem_0.4.0_linux_arm64.tar.gz\" {\$2 = s; \$3 = z} {print}' lem-release.txt >m && mv m lem-release.txt && resign"
pub_promoted_refuses "a stable manifest that differs from the candidate's beyond its version (another date), signed" \
  "is not v0.4.0-rc.10's signed manifest with the version 0.4.0" "$RS; sed -i 's/^date .*/date 2025-11-30/' lem-release.txt && resign"
pub_promoted_refuses "a file changed after the promotion" "is not the file the comparison with CI's build, or the promotion, saw" \
  'printf x >>install.sh'
pub_promoted_refuses "a PROMOTED record of other files" "PROMOTED record does not match its SHA256SUMS" 'echo "x y" >>SHA256SUMS'
pub_promoted_refuses "promoted from another manifest of the candidate than GitHub serves" "from another manifest of v0.4.0-rc.10" \
  'sed -i "s/^candidate .*/candidate $(printf %064d 0)/" PROMOTED'
main_holds "$held"
check "publish: a test quarantined since the promotion holds it back, and nothing is created" bash -c "
  $(declare -f pub_promoted cand); T=$T R=$R FBR=$FBR SHA2=$SHA2 PUB=$PUB
  ! out=\$(pub_promoted $P 2>&1) && grep -qF 'its cause is unknown' <<<\"\$out\" && ! grep -qE '^gh release (create|upload|edit|delete)' $T/ghr.log"
main_held_nothing
check "verify (release-verify.yml): the published v0.4.0 is its candidate's files (scripts/release/promoted.sh)" bash -c "
  $(declare -f cand); T=$T R=$R FBR=$FBR
  cand bash scripts/release/promoted.sh v0.4.0 $SHA2 $P/lem-release.txt 2>&1 | grep -q 'v0.4.0 is v0.4.0-rc.10.s files, byte for byte'"
check "verify: ... and refuses a stable manifest whose hashes are not the candidate's" bash -c "
  $(declare -f cand); T=$T R=$R FBR=$FBR
  sed 's/^file [0-9a-f]\{8\}/file 00000000/' $P/lem-release.txt >$T/badstable.txt &&
  ! cand bash scripts/release/promoted.sh v0.4.0 $SHA2 $T/badstable.txt >/dev/null 2>&1"
check "verify: a candidate's own release has nothing to compare" bash -c "
  $(declare -f cand); T=$T R=$R FBR=$FBR
  cand bash scripts/release/promoted.sh v0.4.0-rc.10 $SHA2 $T/assets/v0.4.0-rc.10/lem-release.txt 2>&1 | grep -q 'is a release candidate itself'"
check "verify: a stable release built without a candidate (No-candidate:) has nothing to compare" bash -c "
  $(declare -f cand); T=$T R=$R FBR=$FBR
  cand bash scripts/release/promoted.sh v0.7.0 $SHA2 $T/builds/0.7.0/lem-release.txt 2>&1 | grep -q 'OVERRIDE: v0.7.0'"

echo "==> release-build.sh builds candidates, and a stable release only without one"
rbuild() { # TAG, then env...: release-build.sh with the stand-in build into $T/bout
  local tag="$1" cih="$T/cih/${1#v}"
  shift
  [ -d "$cih" ] || cih="$T/cihashes" # refused before any comparison with CI's build
  : >"$T/ghr.log"
  : >"$T/build.log"
  rm -rf "$T/bout"
  cand env LEM_RELEASE_BUILD="$T/fakebuild" "$@" bash scripts/release-build.sh "$tag" "$SHA2" --ci-hashes "$cih" --out "$T/bout"
}
check "build: a candidate's own build is as before: no candidate step, gh not asked" bash -c "
  $(declare -f rbuild cand); T=$T R=$R FBR=$FBR SHA2=$SHA2
  rbuild v0.4.0-rc.10 >/dev/null 2>&1 && test \"\$(cat $T/build.log)\" = 'build 0.4.0-rc.10' && test ! -s $T/ghr.log && test ! -e $T/bout/CANDIDATE &&
  test -f $T/bout/CI-COMPARED"
build_refuses() { # name, message, tag, env...: refused before anything is built
  local name="$1" want="$2" tag="$3" out
  shift 3
  if out="$(rbuild "$tag" "$@" 2>&1)"; then
    bad "build: $name  [built]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "build: $name  [refused, not for \"$want\": $(tail -n 3 <<<"$out")]"
  elif [ -s "$T/build.log" ] || [ -e "$T/bout" ]; then
    bad "build: $name  [refused, but only after building: $(cat "$T/build.log")]"
  else
    ok "build: $name (nothing built)"
  fi
}
build_refuses "a stable tag with a published candidate: promoted, not built" \
  "promoted, not built: scripts/release-promote.sh v0.4.0 $SHA2" v0.4.0
build_refuses "a stable tag on another commit than its candidate" "its latest published candidate v0.5.0-rc.2 is on $SHA1" v0.5.0
build_refuses "a stable tag with no candidate and no reason" "No-candidate: <why>" v0.6.0
main_holds "$held"
build_refuses "a stable tag without a candidate, a quarantined test of unknown cause" "its cause is unknown" v0.7.0
main_held_nothing
check "build: the override builds without a candidate, logs and records the reason" bash -c "
  $(declare -f rbuild cand); T=$T R=$R FBR=$FBR SHA2=$SHA2
  out=\$(rbuild v0.7.0 2>&1) || { echo \"\$out\" >&2; exit 1; }
  grep -q 'OVERRIDE: v0.7.0 at $SHA2 is released without a candidate' <<<\"\$out\" &&
  test \"\$(cat $T/build.log)\" = 'build 0.7.0' &&
  grep -qx \"no candidate: released without one; the tag's reason: a fix that could not wait for one\" $T/bout/CANDIDATE"
build_refuses "LEM_RELEASE_BUILD outside the release-test image" "honoured only inside the release-test image" v0.7.0 LEM_RELEASE_TEST_CONTAINER=
rm -rf "$T/bout"

echo "release-test: $fails failed"
[ "$fails" = 0 ]
