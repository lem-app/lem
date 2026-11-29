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
# The release pipeline's tests. CONTAINER ONLY (docker/release-test.
# Dockerfile, through scripts/release-test.sh): it builds releases, makes a
# THROWAWAY minisign key, and runs the ceremony scripts against local git
# repositories and a fake `gh`. No network, no production key, no release.
#
#   R-08  two builds of one commit, in different directories, are
#         identical; a changed input (another commit ID) is caught
#   R-11  release-build.sh refuses any build tag; the release binary is not
#         a test build and pins exactly what install.sh pins
#   R-13  the tarballs' units/ are the templates (lem-release manifest)
#         and the tarballs hold exactly the allowlisted names
#   R-09  release-build.sh: dirty checkout, HEAD != SHA, tag missing or
#         elsewhere on origin; release-publish.sh: tag moved after the
#         build, or between upload and publish
#   gate  lem-release verify and release-publish.sh refuse an unsigned,
#         wrongly signed, wrongly commented or altered release, and any
#         release with the production key set (empty before the ceremony)
# ---------------------------------------------------------------------------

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
EPOCH=1764374400 # 2025-11-29
DATE=2025-11-29
mkdir -p "$T/dash"
echo '<!doctype html><title>dashboard stand-in</title>' >"$T/dash/index.html"

# ---- R-08: reproducible ------------------------------------------------------------
pkg() { # SRC-COPY OUT COMMIT
  rm -rf "$1" "$2"
  mkdir -p "$(dirname "$1")" && cp -a "$SRC" "$1" && mkdir "$2" &&
    bash "$1/scripts/release/package.sh" "$1" "$2" 0.1.0 "$3" "$DATE" "$EPOCH" "$T/dash" >"$2.log" 2>&1
}
echo "==> R-08: building 0.1.0 twice"
check "R-08: build A" pkg "$T/a/src" "$T/outA" "$COMMIT"
check "R-08: build B, another directory" pkg "$T/b/deeper/src" "$T/outB" "$COMMIT"
check "R-08: A and B are identical, asset for asset" release_compare "$T/outA/SHA256SUMS" "$T/outB/SHA256SUMS"
check "R-08: they hold the agent tarballs, the source, the control plane, install.sh, the manifest" \
  test "$(awk '{print $2}' "$T/outA/SHA256SUMS" | tr '\n' ' ')" = "install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem-release.txt lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz "
check "R-08: a changed input (another commit) builds" pkg "$T/c/src" "$T/outC" fedcba9876543210fedcba9876543210fedcba98
if release_compare "$T/outA/SHA256SUMS" "$T/outC/SHA256SUMS" >"$T/cmp.log" 2>&1; then
  bad "R-08: the comparison catches a changed input"
else
  grep -q 'MISMATCH: lem_0.1.0_linux_amd64.tar.gz' "$T/cmp.log" && ok "R-08: the comparison catches a changed input" ||
    bad "R-08: the comparison catches a changed input  [$(cat "$T/cmp.log")]"
fi
check "R-08: a missing asset is a mismatch" bash -c ". $SRC/scripts/release/compare.sh; grep -v install.sh $T/outA/SHA256SUMS >$T/short; ! release_compare $T/short $T/outA/SHA256SUMS 2>/dev/null"

# ---- the tarballs as built -----------------------------------------------------------
A="$T/outA"
list="$(tar -tzf "$A/lem_0.1.0_linux_amd64.tar.gz")"
check "tarball: no directory entries, no ./ prefix, the fixed names, licences under licenses/" bash -c '
  ! grep -q "/$" <<<"$1" && ! grep -q "^\./" <<<"$1" &&
  for n in lem units/lem-agent.service units/lem-tmux.service units/tmux.conf LICENSE THIRD_PARTY_NOTICES.md SOURCE licenses/go licenses/golang.org_x_crypto; do grep -qx "$n" <<<"$1" || exit 1; done &&
  ! grep -vE "^(lem|units/(lem-agent\.service|lem-tmux\.service|tmux\.conf)|LICENSE|THIRD_PARTY_NOTICES\.md|SOURCE|licenses/[a-z0-9][a-z0-9._-]{0,127})$" <<<"$1"' _ "$list"
check "tarball: owner 0/0, mtime the commit's, lem 0755, the rest 0644" bash -c '
  tar -tvzf "$1" --numeric-owner --full-time | awk -v e="$(date -u -d @$2 "+%Y-%m-%d %H:%M:%S")" "
    \$2 != \"0/0\" {exit 1}
    (\$4 \" \" \$5) != e {exit 1}
    \$6 == \"lem\" && \$1 != \"-rwxr-xr-x\" {exit 1}
    \$6 != \"lem\" && \$1 != \"-rw-r--r--\" {exit 1}"' _ "$A/lem_0.1.0_linux_amd64.tar.gz" "$EPOCH"
check "tarball: units/ are the source tree's templates byte for byte (R-13)" bash -c '
  d=$(mktemp -d); tar -xzf "$1" -C "$d" units && cmp -s "$d/units/lem-agent.service" "$2/lem-agent.service" &&
  cmp -s "$d/units/lem-tmux.service" "$2/lem-tmux.service" && cmp -s "$d/units/tmux.conf" "$2/tmux.conf"' _ \
  "$A/lem_0.1.0_linux_arm64.tar.gz" "$SRC/internal/agent/resources/internal/tmux/units"
host="$(go env GOHOSTARCH)"
mkdir -p "$T/x" && tar -xzf "$A/lem_0.1.0_linux_${host}.tar.gz" -C "$T/x" lem SOURCE
check "binary: lem version names the version and commit, is no test build, pins no key yet (R-11)" bash -c '
  v="$("$1"/lem version)" && grep -qx "lem 0.1.0 (commit $2)" <<<"$v" && ! grep -q "TEST BUILD" <<<"$v" &&
  test -z "$("$1"/lem version --keys)"' _ "$T/x" "$COMMIT"
check "SOURCE names the commit and the source asset" grep -qx "commit $COMMIT" "$T/x/SOURCE"
check "the source asset unpacks to lem-0.1.0/ with vendor/ and no .git" bash -c '
  l=$(tar -tzf "$1"); ! grep -qv "^lem-0\.1\.0/" <<<"$l" && grep -q "^lem-0\.1\.0/vendor/modules\.txt$" <<<"$l" && ! grep -q "/\.git/" <<<"$l"' _ "$A/lem-0.1.0-src.tar.gz"
check "the control-plane tarball: binary, dashboard, runtime without its tests, licences" bash -c '
  l=$(tar -tzf "$1"); p=lem-control_0.1.0_linux_amd64
  grep -qx "$p/lem-control" <<<"$l" && grep -qx "$p/share/dashboard/index.html" <<<"$l" &&
  grep -qx "$p/share/runtime/lem-frame.js" <<<"$l" && ! grep -q "$p/share/runtime/test/" <<<"$l" &&
  grep -qx "$p/licenses/go" <<<"$l" && grep -qx "$p/LICENSE" <<<"$l"' _ "$A/lem-control_0.1.0_linux_amd64.tar.gz"
check "manifest: unsigned, lists every asset but itself, with the binary's format lines" bash -c '
  m="$1/lem-release.txt"; test ! -e "$1/lem-release.txt.minisig" &&
  test "$(sed -n 1,4p "$m")" = "$(printf "lem-release v1\nversion 0.1.0\ncommit %s\ndate %s" "$2" "$3")" &&
  test "$(grep -c "^file " "$m")" = 5 && "$4/lem" version --formats | while read -r l; do grep -qx "$l" "$m" || exit 1; done' _ "$A" "$COMMIT" "$DATE" "$T/x"

# R-11 in package.sh: install.sh and the binary must pin the same key.
check "package.sh refuses install.sh pinning another key than the binary" bash -c '
  rm -rf "$1/k" && cp -a "$2" "$1/k" && sed -i "s|^\trelease_key=.*|\trelease_key='"'"'RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn'"'"'|" "$1/k/install.sh" &&
  mkdir -p "$1/outK" && ! bash "$1/k/scripts/release/package.sh" "$1/k" "$1/outK" 0.1.0 "$3" 2025-11-29 1 >"$1/k.log" 2>&1 &&
  grep -q "install.sh pins key 2D44DC0FC8A4922B, the binary pins none" "$1/k.log"' _ "$T" "$SRC" "$COMMIT"
check "package.sh refuses any build tag but lem_testkeys" bash -c '
  mkdir -p "$1/outT" && ! LEM_BUILD_TAGS=netgo bash "$2/scripts/release/package.sh" "$2" "$1/outT" 0.1.0 "$3" 2025-11-29 1 >/dev/null 2>&1' _ "$T" "$SRC" "$COMMIT"
check "package.sh refuses to run without the builder image's marker" bash -c '
  mkdir -p "$1/outM" && ! LEM_RELEASE_CONTAINER= bash "$2/scripts/release/package.sh" "$2" "$1/outM" 0.1.0 "$3" 2025-11-29 1 >/dev/null 2>&1' _ "$T" "$SRC" "$COMMIT"

# ---- the signing step, with a THROWAWAY key, and the verification gate ---------------
echo "==> a throwaway key, generated here, never the production key"
K="$T/keys"
mkdir -p "$K"
minisign -G -W -p "$K/lem-THROWAWAY-TEST-KEY.pub" -s "$K/lem-THROWAWAY-TEST-KEY.key" >/dev/null 2>&1
minisign -G -W -p "$K/lem-OTHER-THROWAWAY-KEY.pub" -s "$K/lem-OTHER-THROWAWAY-KEY.key" >/dev/null 2>&1
PUB="$K/lem-THROWAWAY-TEST-KEY.pub"
KEY="$(sed -n 2p "$PUB")"
# A test copy of the release whose install.sh pins the throwaway key (as
# the ceremony's tree pins K), with its manifest made again by the tool.
signed() { # DIR: a signed copy of release A in DIR
  rm -rf "$1" && cp -a "$A" "$1" &&
    sed -i "s|^\trelease_key=''\$|\trelease_key='$KEY'|" "$1/install.sh" &&
    "$T/x/lem" version --formats >"$T/formats" &&
    rm "$1/lem-release.txt" &&
    lem-release manifest -version 0.1.0 -commit "$COMMIT" -date "$DATE" -formats "$T/formats" \
      -units "$SRC/internal/agent/resources/internal/tmux/units" -dir "$1" -o "$1/lem-release.txt" \
      install.sh lem-0.1.0-src.tar.gz lem-control_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_amd64.tar.gz lem_0.1.0_linux_arm64.tar.gz &&
    minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$1/lem-release.txt" -t "lem-release v1 0.1.0" >/dev/null 2>&1 &&
    minisign -S -s "$K/lem-THROWAWAY-TEST-KEY.key" -m "$1/install.sh" -t "lem install.sh v1 0.1.0" >/dev/null 2>&1
}
S="$T/signed"
check "sign: the documented minisign commands sign the manifest and install.sh" signed "$S"
check "sign: minisign itself verifies both" bash -c 'minisign -Vqm "$1/lem-release.txt" -p "$2" && minisign -Vqm "$1/install.sh" -p "$2"' _ "$S" "$PUB"
check "gate: a correctly signed release verifies, and lists what to publish" bash -c '
  l=$(lem-release verify -pub "$2" -list "$1" 2>/dev/null) && test "$(wc -l <<<"$l")" = 8 && grep -qx install.sh.minisig <<<"$l"' _ "$S" "$PUB"
gate_refuses() { # name, message, mutation
  local name="$1" want="$2" mut="$3"
  signed "$T/g" >/dev/null 2>&1 && (cd "$T/g" && eval "$mut") &&
    refuses "gate: $name" "$want" lem-release verify -pub "$PUB" "$T/g"
}
gate_refuses "unsigned manifest" "lem-release.txt.minisig" 'rm lem-release.txt.minisig'
gate_refuses "manifest signed by another key" "does not trust" \
  'minisign -S -s '"$K"'/lem-OTHER-THROWAWAY-KEY.key -m lem-release.txt -t "lem-release v1 0.1.0" >/dev/null 2>&1'
gate_refuses "legacy (non-prehashed) signature" "legacy" \
  'minisign -S -l -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m lem-release.txt -t "lem-release v1 0.1.0" >/dev/null 2>&1'
gate_refuses "trusted comment of another version" "trusted comment" \
  'minisign -S -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m lem-release.txt -t "lem-release v1 0.0.1" >/dev/null 2>&1'
gate_refuses "a tarball changed after signing" "does not match" 'printf x >>lem_0.1.0_linux_arm64.tar.gz'
gate_refuses "the manifest changed after signing" "does not verify" 'sed -i "s/^date .*/date 2025-11-30/" lem-release.txt'
gate_refuses "install.sh unsigned" "install.sh.minisig" 'rm install.sh.minisig'
gate_refuses "install.sh signed for another version" "trusted comment" \
  'minisign -S -s '"$K"'/lem-THROWAWAY-TEST-KEY.key -m install.sh -t "lem install.sh v1 0.0.1" >/dev/null 2>&1'
check "gate: verified with the wrong public key" bash -c '! lem-release verify -pub "$2" "$1" >/dev/null 2>&1' _ "$S" "$K/lem-OTHER-THROWAWAY-KEY.pub"
refuses "gate: -pinned (the production key set) before the key ceremony" "no release can be published before the key ceremony" \
  lem-release verify -pinned "$S"
refuses "gate: a release built before the ceremony (install.sh pins nothing) is refused even signed" "install.sh pins" \
  bash -c 'cp -a "$1" "$2/nokey" && minisign -S -s "$3" -m "$2/nokey/lem-release.txt" -t "lem-release v1 0.1.0" >/dev/null 2>&1 &&
    minisign -S -s "$3" -m "$2/nokey/install.sh" -t "lem install.sh v1 0.1.0" >/dev/null 2>&1 && lem-release verify -pub "$4" "$2/nokey"' \
  _ "$A" "$T" "$K/lem-THROWAWAY-TEST-KEY.key" "$PUB"

# ---- R-09, R-11: release-build.sh's guards, against real git ------------------------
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
sed "s|^\trelease_key=''\$|\trelease_key='$KEY'|" "$SRC/install.sh" >"$R/install.sh"
(cd "$R" && git add -A && git commit -qm one && git remote add origin "$T/origin.git" && git push -q origin main 2>/dev/null)
SHA1="$(git -C "$R" rev-parse HEAD)"
(cd "$R" && echo two >two && git add two && git commit -qm two && git push -q origin main 2>/dev/null)
SHA2="$(git -C "$R" rev-parse HEAD)"
git -C "$R" tag v0.1.0 "$SHA2" && git -C "$R" push -q origin v0.1.0 2>/dev/null
build_guard() { (cd "$R" && LEM_RELEASE_GUARDS_ONLY=1 bash scripts/release-build.sh "$@"); }
check "R-09: clean, HEAD = SHA = the remote tag: the guards pass" bash -c "$(declare -f build_guard); R=$R; build_guard v0.1.0 $SHA2 >/dev/null 2>&1"
refuses "R-09: a dirty checkout" "not clean" bash -c "echo x >$R/untracked; $(declare -f build_guard); R=$R; build_guard v0.1.0 $SHA2; r=\$?; rm $R/untracked; exit \$r"
refuses "R-09: HEAD is not SHA" "check out the commit" bash -c "$(declare -f build_guard); R=$R; build_guard v0.1.0 $SHA1"
refuses "R-09: a short SHA" "full 40-hex" bash -c "$(declare -f build_guard); R=$R; build_guard v0.1.0 ${SHA2:0:12}"
refuses "R-09: the tag missing on origin" "does not exist on origin" bash -c "$(declare -f build_guard); R=$R; build_guard v0.2.0 $SHA2"
git -C "$R" tag -f v0.1.1 "$SHA1" >/dev/null && git -C "$R" push -q origin v0.1.1 2>/dev/null
refuses "R-09: the remote tag names another commit" "names $SHA1, not $SHA2" bash -c "$(declare -f build_guard); R=$R; build_guard v0.1.1 $SHA2"
refuses "R-11: LEM_BUILD_TAGS=lem_testkeys" "without build tags" bash -c "$(declare -f build_guard); R=$R; LEM_BUILD_TAGS=lem_testkeys build_guard v0.1.0 $SHA2"
refuses "R-11: GOFLAGS=-tags=lem_testkeys" "without build tags" bash -c "$(declare -f build_guard); R=$R; GOFLAGS=-tags=lem_testkeys build_guard v0.1.0 $SHA2"
git -C "$R" checkout -q "$SHA2"
sed -i "s|^\trelease_key=.*|\trelease_key=''|" "$R/install.sh"
git -C "$R" commit -qam nokey
SHA3="$(git -C "$R" rev-parse HEAD)"
git -C "$R" tag v0.3.0 && git -C "$R" push -q origin v0.3.0 2>/dev/null
refuses "the ceremony first: a tree pinning no key" "run the key ceremony first" \
  bash -c "$(declare -f build_guard); R=$R; build_guard v0.3.0 $SHA3"
check "... while CI's comparison build (--ci) of that tree passes the guards" \
  bash -c "$(declare -f build_guard); R=$R; build_guard v0.3.0 $SHA3 --ci >/dev/null 2>&1"
git -C "$R" checkout -q main

# ---- release-publish.sh against a fake gh ---------------------------------------------
FB="$T/fakebin"
mkdir -p "$FB"
cat >"$FB/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"$GH_LOG"
# The race R-09 names: the tag moves on origin between upload and publish.
if [ "$1 $2" = "release upload" ] && [ -n "${GH_MOVE_TAG_ON_UPLOAD:-}" ]; then
  git -C "$GH_REPO" tag -f "$GH_MOVE_TAG_ON_UPLOAD" HEAD~1 >/dev/null && git -C "$GH_REPO" push -qf origin "$GH_MOVE_TAG_ON_UPLOAD" 2>/dev/null
fi
exit 0
EOF
chmod +x "$FB/gh"
publish() { # extra env..., then args
  : >"$T/gh.log"
  (cd "$R" && env PATH="$FB:$PATH" GH_LOG="$T/gh.log" GH_REPO="$R" \
    LEM_RELEASE_VERIFY="lem-release verify -pub $PUB -list" "$@")
}
signed "$S" >/dev/null 2>&1
check "publish: a verified release: draft, upload exactly the verified files, then publish" bash -c "
  $(declare -f publish); T=$T R=$R FB=$FB PUB=$PUB
  publish bash scripts/release-publish.sh v0.1.0 $SHA2 --dir $S >/dev/null 2>&1 &&
  test \"\$(cut -d' ' -f1-3 $T/gh.log | tr '\n' '|')\" = 'gh release create|gh release upload|gh release edit|' &&
  test \"\$(sed -n 2p $T/gh.log | tr ' ' '\n' | grep -c '^$S/')\" = 8 &&
  grep -q -- '--draft=false' $T/gh.log && grep -q -- '--verify-tag' $T/gh.log"
no_gh() { [ ! -s "$T/gh.log" ]; }
pub_refuses() { # name, message, setup
  local name="$1" want="$2" setup="$3" out
  signed "$T/p" >/dev/null 2>&1 && (cd "$T/p" && eval "$setup")
  if out="$(publish bash scripts/release-publish.sh v0.1.0 "$SHA2" --dir "$T/p" 2>&1)"; then
    bad "publish: $name  [published]"
  elif ! grep -qF -- "$want" <<<"$out"; then
    bad "publish: $name  [refused, not for \"$want\": $(tail -n 2 <<<"$out")]"
  elif ! no_gh; then
    bad "publish: $name  [gh was called: $(cat "$T/gh.log")]"
  else
    ok "publish: $name (nothing uploaded)"
  fi
}
pub_refuses "unsigned" "sign the manifest first" 'rm lem-release.txt.minisig'
pub_refuses "signed by another key" "does not verify" \
  'minisign -S -s '"$K"'/lem-OTHER-THROWAWAY-KEY.key -m lem-release.txt -t "lem-release v1 0.1.0" >/dev/null 2>&1'
pub_refuses "a file altered after signing" "does not verify" 'printf x >>lem-0.1.0-src.tar.gz'
git -C "$R" tag -f v0.1.0 "$SHA1" >/dev/null && git -C "$R" push -qf origin v0.1.0 2>/dev/null
pub_refuses "R-09: the tag moved on origin since the build" "it moved since the build" ':'
git -C "$R" tag -f v0.1.0 "$SHA2" >/dev/null && git -C "$R" push -qf origin v0.1.0 2>/dev/null
signed "$T/p" >/dev/null 2>&1
if out="$(publish env GH_MOVE_TAG_ON_UPLOAD=v0.1.0 bash scripts/release-publish.sh v0.1.0 "$SHA2" --dir "$T/p" 2>&1)"; then
  bad "publish: R-09: the tag moved between upload and publish  [published]"
elif grep -q -- '--draft=false' "$T/gh.log" || ! grep -q "it moved since the build" <<<"$out"; then
  bad "publish: R-09: the tag moved between upload and publish  [$(cat "$T/gh.log")]"
else
  ok "publish: R-09: the tag moved between upload and publish: the draft is never published"
fi

echo "release-test: $fails failed"
[ "$fails" = 0 ]
