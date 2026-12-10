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
# THROWAWAY SPIKE driver, run inside lem-spike-ghostty:dev with no network.
# Logs go to stderr; a tar of results goes to stdout.
#
#   run.sh libs            build libghostty-vt for every target, twice for one
#   run.sh go < libs.tar   build the Go programs, record, compare, measure
set -euo pipefail
exec 3>&1 1>&2
VT=1.0.2
SRC=/src/libghostty-vt-$VT
DEPS=/src/libghostty-vt-$VT-deps
cp /mod/go.mod /mod/go.sum /spike/go/

zb() { # TARGET OPTIMIZE PREFIX [SRCDIR]
  local cache; cache="$(mktemp -d)"
  ( cd "${4:-$SRC}" && ZIG_GLOBAL_CACHE_DIR="$cache" zig build --system "$DEPS" \
      -Doptimize="$2" -Dcpu=baseline -Dtarget="$1" --prefix "$3" ) || { echo "zig build $1 FAILED"; return 1; }
  rm -rf "$cache"
}

case "$1" in
libs)
  mkdir -p /out/lib
  for t in aarch64-linux-musl x86_64-linux-musl aarch64-macos; do
    s=$(date +%s); zb "$t" ReleaseFast "/out/lib/$t" || true; echo "built $t in $(( $(date +%s) - s ))s"
  done
  # wasm32-freestanding: zig puts the module in bin/
  s=$(date +%s)
  ( cd "$SRC" && ZIG_GLOBAL_CACHE_DIR="$(mktemp -d)" zig build --system "$DEPS" -Dtarget=wasm32-freestanding \
      -Doptimize=ReleaseSmall --prefix /out/lib/wasm-small ) || echo "wasm small FAILED"
  ( cd "$SRC" && ZIG_GLOBAL_CACHE_DIR="$(mktemp -d)" zig build --system "$DEPS" -Dtarget=wasm32-freestanding \
      -Doptimize=ReleaseFast --prefix /out/lib/wasm-fast ) || echo "wasm fast FAILED"
  echo "built wasm in $(( $(date +%s) - s ))s"
  # Reproducibility: the same target again from a copy of the tree at another
  # path, with a fresh cache.
  cp -a "$SRC" /tmp/src2
  zb aarch64-linux-musl ReleaseFast /tmp/repro /tmp/src2 || true
  ( cd /tmp/src2 && ZIG_GLOBAL_CACHE_DIR="$(mktemp -d)" zig build --system "$DEPS" -Dtarget=wasm32-freestanding \
      -Doptimize=ReleaseSmall --prefix /tmp/repro-wasm ) || true
  {
    echo "== library files"; find /out/lib -type f \( -name '*.a' -o -name '*.so*' -o -name '*.dylib' -o -name '*.wasm' \) -exec ls -l {} \;
    echo "== reproducibility (second build at another path)"
    sha256sum /out/lib/aarch64-linux-musl/lib/libghostty-vt.a /tmp/repro/lib/libghostty-vt.a
    sha256sum /out/lib/wasm-small/bin/*.wasm /tmp/repro-wasm/bin/*.wasm
    echo "== published wasm (SHA256SUMS)"; grep wasm /dl/SHA256SUMS
    echo "== ours"; sha256sum /out/lib/wasm-*/bin/*.wasm
    echo "== static archive deps (undefined libc symbols, sample)"
    nm -u /out/lib/aarch64-linux-musl/lib/libghostty-vt.a 2>/dev/null | awk '{print $2}' | sort -u | grep -v '^ghostty' | head -60 | tr '\n' ' '; echo
    echo "== C++ runtime symbols in the archive?"; nm /out/lib/aarch64-linux-musl/lib/libghostty-vt.a 2>/dev/null | grep -c -i 'cxa\|__cxx' || true
  } | tee /out/libs-report.txt
  tar -C /out -cf - lib libs-report.txt >&3
  ;;

go)
  mkdir -p /out/res /out/bin
  tar -C /out -xf -
  cd /spike/go
  R=/out/res
  {
  echo "== go version"; go version; zig version
  # ---- (a) cgo route ------------------------------------------------------
  cgo_build() { # ZIGTARGET GOOS GOARCH OUT
    local zt="$1" ld="-s -w"
    [ "$2" = linux ] && ld="-s -w -linkmode external -extldflags -static"
    PKG_CONFIG_PATH="/out/lib/$zt/lib/pkgconfig" CGO_ENABLED=1 GOOS="$2" GOARCH="$3" \
      CC="zig cc -target $zt" CXX="zig c++ -target $zt" \
      go build -trimpath -buildvcs=false -ldflags "$ld" -o "$4" ./vtcgo
  }
  echo "== (a) cgo builds"
  specs=("aarch64-linux-musl linux arm64" "x86_64-linux-musl linux amd64" "aarch64-macos darwin arm64")
  [ -n "${QUICK:-}" ] && specs=("aarch64-linux-musl linux arm64")
  for spec in "${specs[@]}"; do
    set -- $spec
    if cgo_build "$1" "$2" "$3" "/out/bin/vtcgo-$2-$3" 2>"$R/cgo-$2-$3.err"; then
      echo "cgo $2/$3: OK $(stat -c %s /out/bin/vtcgo-$2-$3) B; $(file -b /out/bin/vtcgo-$2-$3 | cut -c1-100)"
    else
      echo "cgo $2/$3: FAILED"; tail -15 "$R/cgo-$2-$3.err"
    fi
  done
  if [ -n "${QUICK:-}" ]; then
    for p in vtwasm vtnone; do CGO_ENABLED=0 go build -trimpath -o "/out/bin/$p-linux-arm64" "./$p"; done
  else
  # Reproducibility: clean every cache, build again, compare.
  go clean -cache; rm -rf "$HOME/.cache/zig"
  for spec in "aarch64-linux-musl linux arm64" "x86_64-linux-musl linux amd64" "aarch64-macos darwin arm64"; do
    set -- $spec
    cgo_build "$1" "$2" "$3" "/tmp/vtcgo2-$2-$3" 2>/dev/null || continue
    echo "cgo repro $2/$3: $(sha256sum </out/bin/vtcgo-$2-$3 | cut -c1-16) vs $(sha256sum </tmp/vtcgo2-$2-$3 | cut -c1-16)"
  done
  # ---- (b) wasm route and the baseline (CGO_ENABLED=0) ---------------------
  echo "== (b) pure-Go builds (CGO_ENABLED=0)"
  for p in vtwasm vtnone; do for os_arch in linux/arm64 linux/amd64 darwin/arm64; do
    o="/out/bin/$p-${os_arch/\//-}"
    CGO_ENABLED=0 GOOS="${os_arch%/*}" GOARCH="${os_arch#*/}" go build -trimpath -buildvcs=false -ldflags "-s -w" -o "$o" "./$p"
    go clean -cache
    CGO_ENABLED=0 GOOS="${os_arch%/*}" GOARCH="${os_arch#*/}" go build -trimpath -buildvcs=false -ldflags "-s -w" -o /tmp/r2 "./$p"
    echo "$p $os_arch: $(stat -c %s "$o") B; repro $(cmp -s "$o" /tmp/r2 && echo identical || echo DIFFERS); $(file -b "$o" | cut -c1-80)"
  done; done
  echo "== (c) wasm2go: the wasm module translated to Go source"
  s=$(date +%s)
  # wasm2go has no SIMD: build the module without simd128 (-Dcpu=generic).
  [ -f /out/lib/wasm-generic/bin/ghostty-vt.wasm ] || ( cd "$SRC" && ZIG_GLOBAL_CACHE_DIR="$(mktemp -d)" zig build --system "$DEPS" -Dtarget=wasm32-freestanding \
      -Dcpu=generic -Doptimize=ReleaseSmall --prefix /out/lib/wasm-generic ) || echo "wasm generic FAILED"
  echo "wasm generic (no simd128) built in $(( $(date +%s) - s ))s: $(stat -c %s /out/lib/wasm-generic/bin/ghostty-vt.wasm) B"
  s=$(date +%s)
  if go tool wasm2go -unsafe -nanbox -pkg wasmvt -o vtw2g/wasmvt/vt.generated.go /out/lib/wasm-generic/bin/ghostty-vt.wasm; then
    echo "wasm2go translate: $(( $(date +%s) - s ))s, $(stat -c %s vtw2g/wasmvt/vt.generated.go) B of Go"
    for os_arch in linux/arm64 linux/amd64 darwin/arm64; do
      o="/out/bin/vtw2g-${os_arch/\//-}"; s=$(date +%s)
      if CGO_ENABLED=0 GOOS="${os_arch%/*}" GOARCH="${os_arch#*/}" go build -trimpath -buildvcs=false -ldflags "-s -w" -o "$o" ./vtw2g 2>/tmp/w2g.err; then
        echo "vtw2g $os_arch: $(stat -c %s "$o") B, compiled in $(( $(date +%s) - s ))s"
      else echo "vtw2g $os_arch: FAILED"; tail -5 /tmp/w2g.err; fi
    done
  else echo "wasm2go FAILED"; fi
  fi
  echo "== ldd of the linux/arm64 binaries"; { ldd /out/bin/vtcgo-linux-arm64 2>&1; ldd /out/bin/vtwasm-linux-arm64 2>&1; } | head -4 || true
  } 2>&1 | tee "$R/build-report.txt"

  set +e +o pipefail
  # ---- the recordings -------------------------------------------------------
  bash /spike/record.sh "$R/rec" >/dev/null 2>&1 || { echo "record failed"; }
  ls -l "$R/rec"
  CG=/out/bin/vtcgo-linux-arm64 WS=/out/bin/vtwasm-linux-arm64 CMP=/out/bin/vtnone-linux-arm64
  W=/out/lib/wasm-small/bin/ghostty-vt.wasm WF=/out/lib/wasm-fast/bin/ghostty-vt.wasm
  {
  echo "== wasm module"; $WS info "$W"; $WS info "$WF"
  echo "== snapshots (cgo)"
  for c in a b c; do
    $CG snap "$R/rec/$c.rec" 120 40 "$R/$c"
    $CMP cmp "$R/$c.orig.json" "$R/$c.ghostty.json"
    $CMP cmp "$R/$c.orig.json" "$R/$c.binary.json"
    $WS snap "$W" "$R/rec/$c.rec" 120 40 "$R/$c.wasm.vt"
    [ -x /out/bin/vtw2g-linux-arm64 ] && /out/bin/vtw2g-linux-arm64 snap "$R/rec/$c.rec" 120 40 "$R/$c.w2g.vt" && { cmp -s "$R/$c.w2g.vt" "$R/$c.wasm.vt" && echo "wasm2go snapshot of $c identical to wazero's" || echo "wasm2go snapshot of $c DIFFERS"; }
    if [ "$c" != b ]; then cmp -s "$R/$c.wasm.vt" "$R/$c.snap.vt" && echo "wasm snapshot of $c identical to cgo's" || echo "wasm snapshot of $c DIFFERS from cgo's"; fi
  done
  echo "== escape sequences outside text in the snapshots (head and tail)"
  for c in a b c; do
    echo "-- $c head:"; head -c 400 "$R/$c.snap.vt" | cat -v | head -c 400; echo
    echo "-- $c tail:"; tail -c 500 "$R/$c.snap.vt" | cat -v; echo
  done
  if [ -z "${QUICK:-}" ]; then
  # ---- cost ------------------------------------------------------------------
  echo "== throughput"
  for i in $(seq 40); do cat "$R/rec/a.rec"; done >/tmp/typical.bin
  yes | head -c 64M >/tmp/yes.bin
  find /usr/local/go/src -name '*.go' -print0 | xargs -0 cat | head -c 64M >/tmp/cat.bin
  awk 'BEGIN{for(i=1;i<=400000;i++){ printf "\033[3%dm%05d\033[0m \033[38;5;%dmline\033[0m \033[38;2;%d;%d;%dmtruecolor\033[0m \033[1mbold\033[0m %s\n", i%8, i, i%256, i%256, (i*7)%256, (i*13)%256, "plain text plain text"}}' >/tmp/sgr.bin
  ls -l /tmp/*.bin
  for f in typical yes cat sgr; do
    $CG bench /tmp/$f.bin 256
    [ -x /out/bin/vtw2g-linux-arm64 ] && /out/bin/vtw2g-linux-arm64 bench /tmp/$f.bin 128
    $WS bench "$W" /tmp/$f.bin 128
    $WS bench "$WF" /tmp/$f.bin 128
  done
  echo "== memory, 10,000 lines of scrollback at 120x40"
  $CG mem "$R/rec/a.rec" 1; $CG mem "$R/rec/a.rec" 20
  [ -x /out/bin/vtw2g-linux-arm64 ] && /out/bin/vtw2g-linux-arm64 mem "$R/rec/a.rec" 20
  $WS bench /out/lib/wasm-generic/bin/ghostty-vt.wasm /tmp/typical.bin 128 || true
  $WS mem "$W" "$R/rec/a.rec" 1; $WS mem "$W" "$R/rec/a.rec" 20; $WS mem "$W" "$R/rec/a.rec" 20 shared
  fi
  } 2>&1 | tee "$R/run-report.txt"
  tar -C /out -cf - res >&3
  ;;
esac
