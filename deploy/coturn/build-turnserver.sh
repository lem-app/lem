#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Builds coturn's turnserver with bandwidth-counters.patch, in a build stage
# of deploy/coturn/Dockerfile and e2e/images/Dockerfile. Everything else is
# the pinned image's: its source tag, build packages and flags
# (docker/coturn/debian/Dockerfile at docker/4.19.2-r0).
#
#   build-turnserver.sh PATCH OUT [amd64|arm64]     # for this processor, or the one named
set -eu
patch="$(realpath "$1")" out="$(realpath -m "$2")" arch="${3:-$(dpkg --print-architecture)}"
case "$arch" in
  amd64) cpu=x86_64 ;;
  arm64) cpu=aarch64 ;;
  *) echo "build-turnserver: no build for $arch" >&2; exit 1 ;;
esac

dpkg --add-architecture "$arch"
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates git binutils make pkg-config libcap2-bin \
  "gcc-$(echo "$cpu" | tr _ -)-linux-gnu" "libevent-dev:$arch" "libssl-dev:$arch" "libpq-dev:$arch" \
  "libmariadb-dev:$arch" "libsqlite3-dev:$arch" "libhiredis-dev:$arch" "libmongoc-dev:$arch" \
  "libmicrohttpd-dev:$arch" >/dev/null
export CC="$cpu-linux-gnu-gcc" ARCHIVERCMD="$cpu-linux-gnu-ar -r" \
  PKG_CONFIG_LIBDIR="/usr/lib/$cpu-linux-gnu/pkgconfig:/usr/share/pkgconfig"

git init -q /src
cd /src
git fetch -q --depth=1 https://github.com/coturn/coturn.git 32d62f3be6180bd9e870e5d5bb4c047075b4627c # the tag 4.19.2
git checkout -q FETCH_HEAD
git apply "$patch"
CFLAGS=-O3 ./configure --prefix=/usr --turndbdir=/var/lib/coturn --disable-rpath --sysconfdir=/etc/coturn >/dev/null
make -j"$(nproc)" bin/turnserver >/dev/null
install -m 0755 bin/turnserver "$out"
setcap CAP_NET_BIND_SERVICE=+ep "$out"
