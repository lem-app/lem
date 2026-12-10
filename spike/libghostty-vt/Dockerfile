# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# THROWAWAY SPIKE (libghostty-vt in the engine). Not product code.
#
# The image only downloads: Zig, the signed libghostty-vt 1.0.2 source and
# dependency tarballs, the published wasm modules, and the Go modules. All
# compiling and measuring happens later in `docker run --network none`
# (spike/libghostty-vt/run.sh), so no build output lands in the build cache.
#
#   docker build --label org.lem.harness=spike -t lem-spike-ghostty:dev \
#     -f spike/libghostty-vt/Dockerfile spike/libghostty-vt

# The golang:1.27-bookworm digest docker/release.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34
RUN apt-get update && apt-get install -y --no-install-recommends \
      minisign xz-utils vim htop file binutils python3 bsdextrautils time pkg-config \
    && rm -rf /var/lib/apt/lists/*

ARG ZIG=0.17.1
ARG ZIG_SHA256_ARM64=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795
RUN set -e; arch="$(uname -m)"; test "$arch" = aarch64; \
    curl -fsSLo /tmp/zig.tar.xz "https://ziglang.org/download/$ZIG/zig-$arch-linux-$ZIG.tar.xz"; \
    echo "$ZIG_SHA256_ARM64  /tmp/zig.tar.xz" | sha256sum -c -; \
    mkdir /opt/zig && tar -xJf /tmp/zig.tar.xz -C /opt/zig --strip-components=1 && rm /tmp/zig.tar.xz
ENV PATH=/opt/zig:$PATH

# libghostty-vt 1.0.2, checked against the minisign key PACKAGING-LIBGHOSTTY.md
# publishes (the key that signs Ghostty releases).
ARG VT=1.0.2
RUN set -e; mkdir -p /dl && cd /dl; base="https://release.files.ghostty.org/libghostty-vt/$VT"; \
    for f in SHA256SUMS SHA256SUMS.minisig libghostty-vt-$VT.tar.gz libghostty-vt-$VT-deps.tar.gz \
             ghostty-vt-$VT.wasm ghostty-vt-$VT-small.wasm; do curl -fsSLO "$base/$f"; done; \
    minisign -V -P RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV -m SHA256SUMS; \
    grep -E "libghostty-vt-$VT(-deps)?\.tar\.gz|ghostty-vt-$VT(-small)?\.wasm" SHA256SUMS | sha256sum -c -; \
    mkdir /src && tar -xzf libghostty-vt-$VT.tar.gz -C /src && tar -xzf libghostty-vt-$VT-deps.tar.gz -C /src; \
    ls /src

# Go modules: wazero (pure Go) and go-libghostty at the last commit whose
# pinned Ghostty commit is not newer than vt-1.0.2.
COPY go /spike/go
WORKDIR /spike/go
RUN go get -tool github.com/ncruces/wasm2go@v0.4.25 && go mod tidy && go mod download && mkdir /mod && cp go.mod go.sum /mod/ && cat go.mod
ENV GOFLAGS=-mod=mod GOPROXY=off GOTOOLCHAIN=local

COPY . /spike
