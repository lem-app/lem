#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# Builds the installer harness's TEST releases, in the builder stage of
# docker/installer-test.Dockerfile only. Every release is made by the real
# pipeline (scripts/release/package.sh) as a lem_testkeys build, whose lem
# and install.sh pin TEST key A only, and signed with real minisign using
# test key A (internal/release/testdata/minisign). Nothing here is a
# production key or a real release.
#
#   make-releases.sh SRC OUT [LEGACY_SRC [TMUX_SRC [RC_SRC [PROD_SRC]]]]
#
# OUT/<name>/ for:
#   v0.1.0, v0.2.0          ordinary releases
#   v0.3.0                  its lem-engine.service template differs
#   v0.4.0-crash            lem exits 1 at once
#   v0.4.1-shared           lem sets state.json's schema to the newest the
#                           tree reads (a share on disk) and exits 1
#   v0.5.0-format           declares `format state N+1`, N being the newest
#                           state schema the tree's own releases read (their
#                           `format statereads`, else `format state`); lem
#                           writes state.json in schema N+1 and exits 1
#   h-tampered              v0.1.0 with one byte of the tarball changed
#   h-wrong-key             v0.1.0's manifest signed by test key B
#   h-truncated             v0.1.0's manifest cut short (signature intact)
#   h-legacy                v0.1.0 signed with minisign's legacy Ed
#   h-comment               v0.1.0 with its trusted comment changed
#   h-no-arch               a signed release with no tarball for this arch
#   h-other-version         v0.2.0 served where v0.1.0 is asked for
#   h-candidate             v0.2.0's manifest naming 0.2.0-rc.1, signed (a
#                           candidate served where no version was asked for)
#   legacy-0.0.3            v0.1.3's source (LEGACY_SRC, its published
#                           source tarball) built by its own package.sh as
#                           0.0.3: its engine unit lem-agent.service, a
#                           grammar v1 manifest (removes the pre-v0.1.4
#                           names; delete after v0.2)
#   tmux-0.0.11             v0.1.11's source (TMUX_SRC, its published source
#                           tarball) built by its own package.sh as 0.0.11:
#                           the last release that keeps its terminals in
#                           tmux, a grammar v2 manifest, its own updater
#   rc-0.0.12               v0.2.0-rc.1's source (RC_SRC) built as 0.0.12:
#                           terminals in the holder, the tmux unit still
#                           shipped, a grammar v2 manifest
#   prod-0.0.13             v0.2.3's source (PROD_SRC) built as 0.0.13: the
#                           last engine before operations were sealed, which
#                           takes machine.update in the clear
# ---------------------------------------------------------------------------

set -euo pipefail
SRC="$1"
OUT="$2"
KEYS="$SRC/internal/release/testdata/minisign"
KEY_A="$(sed -n 2p "$KEYS/test-a.pub")"
EPOCH=1764374400
DATE=2025-11-29
export LEM_BUILD_TAGS=lem_testkeys LEM_TEST_INSTALL_KEY="$KEY_A"
mkdir -p "$OUT"
W="$(mktemp -d)"
host="$(go env GOHOSTARCH)"

sign() { # DIR VERSION [KEY]
  local key="${3:-$KEYS/test-a.key}"
  minisign -S -s "$key" -m "$1/lem-release.txt" -t "$(head -n 1 "$1/lem-release.txt") $2" >/dev/null
  minisign -S -s "$key" -m "$1/install.sh" -t "lem install.sh v1 $2" >/dev/null
}
release() { # VERSION NAME [source patch command]
  local v="$1" name="$2" s="$W/src-$2"
  cp -a "$SRC" "$s"
  if [ -n "${3:-}" ]; then (cd "$s" && eval "$3"); fi
  mkdir "$OUT/$name"
  bash "$s/scripts/release/package.sh" "$s" "$OUT/$name" "$v" \
    "$(printf '%040x' "$(printf '%s' "$v" | cksum | cut -d' ' -f1)")" "$DATE" "$EPOCH" >"$W/$name.log" 2>&1 ||
    { cat "$W/$name.log" >&2; exit 1; }
  # unreleased/: the darwin tarball a closed darwin gate keeps out of the
  # release (it is for the reproducibility comparison only).
  rm -rf "$OUT/$name/SHA256SUMS" "$OUT/$name/lem-$v-src.tar.gz" "$OUT/$name/unreleased"
  sign "$OUT/$name" "$v"
}
echo "==> test releases (lem_testkeys, signed by test key A)"
# The first alone: it compiles what the rest find in Go's cache. The rest at
# once: each packs a source tree of its own, most of it on one core.
release 0.1.0 v0.1.0
making=()
release 0.2.0 v0.2.0 &
making+=("$!")
release 0.3.0 v0.3.0 \
  'printf "%s\n" "# Installer harness: this release changed its engine unit." >>internal/units/lem-engine.service' &
making+=("$!")

# ---- the last release before the rename (the "legacy" cases) -----------------------
legacy() { # SRC
  mkdir "$W/legacy" "$OUT/legacy-0.0.3"
  tar -xzf "$1" -C "$W/legacy"
  lsrc="$(find "$W/legacy" -mindepth 1 -maxdepth 1 -type d)"
  bash "$lsrc/scripts/release/package.sh" "$lsrc" "$OUT/legacy-0.0.3" 0.0.3 "$(printf '%040x' 3)" "$DATE" "$EPOCH" \
    >"$W/legacy.log" 2>&1 || { cat "$W/legacy.log" >&2; exit 1; }
  rm -rf "$OUT/legacy-0.0.3/SHA256SUMS" "$OUT/legacy-0.0.3/lem-0.0.3-src.tar.gz" "$OUT/legacy-0.0.3/unreleased"
  head -n 1 "$OUT/legacy-0.0.3/lem-release.txt" | grep -qx 'lem-release v1' || { echo "the legacy release is not grammar v1" >&2; exit 1; }
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/lem-release.txt" -t "lem-release v1 0.0.3" >/dev/null
  minisign -S -s "$KEYS/test-a.key" -m "$OUT/legacy-0.0.3/install.sh" -t "lem install.sh v1 0.0.3" >/dev/null
}

# ---- the last release that kept its terminals in tmux (the "tmuxera" cases) -------------
tmuxera() { # SRC
  mkdir "$W/tmuxera" "$OUT/tmux-0.0.11"
  tar -xzf "$1" -C "$W/tmuxera"
  tsrc="$(find "$W/tmuxera" -mindepth 1 -maxdepth 1 -type d)"
  bash "$tsrc/scripts/release/package.sh" "$tsrc" "$OUT/tmux-0.0.11" 0.0.11 "$(printf '%040x' 11)" "$DATE" "$EPOCH" \
    >"$W/tmuxera.log" 2>&1 || { cat "$W/tmuxera.log" >&2; exit 1; }
  rm -rf "$OUT/tmux-0.0.11/SHA256SUMS" "$OUT/tmux-0.0.11/lem-0.0.11-src.tar.gz" "$OUT/tmux-0.0.11/unreleased"
  head -n 1 "$OUT/tmux-0.0.11/lem-release.txt" | grep -qx 'lem-release v2' || { echo "the tmux-era release is not grammar v2" >&2; exit 1; }
  sign "$OUT/tmux-0.0.11" 0.0.11
}

# ---- the first release with the holder, which still shipped the tmux unit ---------------
rc() { # SRC
  mkdir "$W/rc" "$OUT/rc-0.0.12"
  tar -xzf "$1" -C "$W/rc"
  rsrc="$(find "$W/rc" -mindepth 1 -maxdepth 1 -type d)"
  bash "$rsrc/scripts/release/package.sh" "$rsrc" "$OUT/rc-0.0.12" 0.0.12 "$(printf '%040x' 12)" "$DATE" "$EPOCH" \
    >"$W/rc.log" 2>&1 || { cat "$W/rc.log" >&2; exit 1; }
  rm -rf "$OUT/rc-0.0.12/SHA256SUMS" "$OUT/rc-0.0.12/lem-0.0.12-src.tar.gz" "$OUT/rc-0.0.12/unreleased"
  head -n 1 "$OUT/rc-0.0.12/lem-release.txt" | grep -qx 'lem-release v2' || { echo "the rc release is not grammar v2" >&2; exit 1; }
  sign "$OUT/rc-0.0.12" 0.0.12
}

# ---- the last release before operations were sealed --------------------------------------
prod() { # SRC
  mkdir "$W/prod" "$OUT/prod-0.0.13"
  tar -xzf "$1" -C "$W/prod"
  psrc="$(find "$W/prod" -mindepth 1 -maxdepth 1 -type d)"
  bash "$psrc/scripts/release/package.sh" "$psrc" "$OUT/prod-0.0.13" 0.0.13 "$(printf '%040x' 13)" "$DATE" "$EPOCH" \
    >"$W/prod.log" 2>&1 || { cat "$W/prod.log" >&2; exit 1; }
  rm -rf "$OUT/prod-0.0.13/SHA256SUMS" "$OUT/prod-0.0.13/lem-0.0.13-src.tar.gz" "$OUT/prod-0.0.13/unreleased"
  sign "$OUT/prod-0.0.13" 0.0.13
}

if [ -n "${3:-}" ]; then legacy "$3" & making+=("$!"); fi
if [ -n "${4:-}" ]; then tmuxera "$4" & making+=("$!"); fi
if [ -n "${5:-}" ]; then rc "$5" & making+=("$!"); fi
if [ -n "${6:-}" ]; then prod "$6" & making+=("$!"); fi
# Each by its own number: a bare wait would pass whatever they ended with.
for pid in "${making[@]}"; do wait "$pid"; done

# variant NAME VERSION MODE FORMAT-STATE FORMATS: a release whose lem is
# fakelem (mode MODE, writing state.json in schema FORMAT-STATE), packed
# like package.sh packs (same tar flags), with the manifest written by the
# pipeline's tool from the format lines FORMATS.
variant() {
  local name="$1" v="$2" mode="$3" fstate="$4" formats="$5" d="$OUT/$1" base="$OUT/v0.2.0"
  mkdir -p "$d"
  for arch in amd64 arm64; do
    local x="$W/x-$name-$arch"
    mkdir -p "$x"
    tar -xzf "$base/lem_0.2.0_linux_${arch}.tar.gz" -C "$x"
    (cd "$SRC" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -mod=vendor -trimpath \
      -ldflags "-s -w -X main.mode=$mode -X main.schema=$fstate" -o "$x/lem" ./e2e/installer/fakelem)
    chmod 0755 "$x/lem"
    (cd "$x" && find . -type f -printf '%P\n' | LC_ALL=C sort >"$W/list-$name-$arch")
    tar --format=gnu --mtime="@$EPOCH" --owner=0 --group=0 --numeric-owner --no-recursion \
      -C "$x" -T "$W/list-$name-$arch" -cf - | gzip -n -9 >"$d/lem_${v}_linux_${arch}.tar.gz"
  done
  cp "$base/install.sh" "$d/install.sh"
  printf '%s\n' "$formats" >"$W/formats-$name"
  "$W/lem-release" manifest -version "$v" -commit "$(printf '%040d' 4)" -date "$DATE" \
    -formats "$W/formats-$name" -units "$SRC/internal/units" \
    -dir "$d" -o "$d/lem-release.txt" install.sh "lem_${v}_linux_amd64.tar.gz" "lem_${v}_linux_arm64.tar.gz"
  sign "$d" "$v"
}
(cd "$SRC" && go build -mod=vendor -trimpath -o "$W/lem-release" ./internal/release/cmd/lem-release)
# The crash variant keeps the tree's format lines, so that updating to it
# is no format change; the format variant declares the state schema after
# the newest the tree's releases read (`format statereads`), so that the floor refuses a rollback from it.
tree_formats="$(grep '^format ' "$OUT/v0.2.0/lem-release.txt")"
state_format="$(sed -n 's/^format state \([0-9]*\)$/\1/p' <<<"$tree_formats")"
[ -n "$state_format" ] || { echo "v0.2.0's manifest declares no state format" >&2; exit 1; }
state_reads="$(sed -n 's/^format statereads \([0-9]*\)$/\1/p' <<<"$tree_formats")"
state_reads="$((${state_reads:-0} > state_format ? ${state_reads:-0} : state_format))"
variant v0.4.0-crash 0.4.0 crash "$state_format" "$tree_formats"
variant v0.4.1-shared 0.4.1 shared "$state_reads" "$tree_formats"
variant v0.5.0-format 0.5.0 format "$((state_reads + 1))" \
  "$(printf 'format enrollment 1\nformat install 1\nformat state %s' "$((state_reads + 1))")"

# ---- hostile downloads for install.sh ------------------------------------------------
hostile() { # NAME: a copy of v0.1.0 to spoil
  mkdir "$OUT/$1"
  cp -a "$OUT/v0.1.0/." "$OUT/$1/"
}
t="lem_0.1.0_linux_${host}.tar.gz"
hostile h-tampered
# One byte in the middle of the tarball: its size stays, its hash does not.
# The byte is inverted, not overwritten with a constant: a constant equal to
# the byte already there (one tarball in 256) would change nothing.
size="$(stat -c %s "$OUT/h-tampered/$t")"
mid="$((size / 2))"
byte="$(od -An -tu1 -j "$mid" -N1 "$OUT/h-tampered/$t" | tr -d ' ')"
# shellcheck disable=SC2059 # the format is the octal escape of the new byte
printf "\\$(printf '%03o' "$((byte ^ 255))")" | dd of="$OUT/h-tampered/$t" bs=1 seek="$mid" conv=notrunc 2>/dev/null
cmp -s "$OUT/v0.1.0/$t" "$OUT/h-tampered/$t" && { echo "tampering failed" >&2; exit 1; }
hostile h-wrong-key
minisign -S -s "$KEYS/test-b.key" -m "$OUT/h-wrong-key/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null
hostile h-truncated
head -c "$(($(stat -c %s "$OUT/h-truncated/lem-release.txt") - 30))" "$OUT/v0.1.0/lem-release.txt" >"$OUT/h-truncated/lem-release.txt"
hostile h-legacy
minisign -S -l -s "$KEYS/test-a.key" -m "$OUT/h-legacy/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null
hostile h-comment
sed -i '3s/.*/trusted comment: lem-release v3 9.9.9/' "$OUT/h-comment/lem-release.txt.minisig"
mkdir "$OUT/h-no-arch"
other=amd64
[ "$host" = amd64 ] && other=arm64
cp "$OUT/v0.1.0/install.sh" "$OUT/v0.1.0/lem_0.1.0_linux_${other}.tar.gz" "$OUT/h-no-arch/"
grep -v "lem_0.1.0_linux_${host}" "$OUT/v0.1.0/lem-release.txt" >"$OUT/h-no-arch/lem-release.txt"
minisign -S -s "$KEYS/test-a.key" -m "$OUT/h-no-arch/lem-release.txt" -t "lem-release v3 0.1.0" >/dev/null
mkdir "$OUT/h-other-version"
cp -a "$OUT/v0.2.0/." "$OUT/h-other-version/"
mkdir "$OUT/h-candidate"
sed '2s/^version 0\.2\.0$/version 0.2.0-rc.1/' "$OUT/v0.2.0/lem-release.txt" >"$OUT/h-candidate/lem-release.txt"
grep -qx 'version 0.2.0-rc.1' "$OUT/h-candidate/lem-release.txt" || { echo "h-candidate: the manifest's version line was not rewritten" >&2; exit 1; }
minisign -S -s "$KEYS/test-a.key" -m "$OUT/h-candidate/lem-release.txt" -t "lem-release v3 0.2.0-rc.1" >/dev/null

# The test copy of install.sh, pinning test key A (as every release above).
cp "$OUT/v0.1.0/install.sh" "$OUT/install.sh"
chmod -R a+rX "$OUT"
ls -l "$OUT"
