# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# libghostty-vt, the module the engine keeps terminals in
# (internal/engine/resources/screen): where the vendored wasm module comes
# from, where the fidelity corpus (internal/vtfidelity) is recorded, and where
# the benchmark runs. Network only while this builds; every stage that
# compiles or measures does so with none.
#
#   scripts/vt-corpus.sh wasm     # the vendored module, fetched and verified again
#   scripts/vt-corpus.sh record   # the corpus, recorded again
#   scripts/vt-bench.sh           # the benchmark table

# The golang:1.27-bookworm digest docker/go.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS fetch
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends minisign xz-utils >/dev/null && \
    rm -rf /var/lib/apt/lists/*

# The release's SHA256SUMS is signed with the minisign key upstream's
# packaging guide publishes; the files are then held to the signed sums, and
# the module the repository vendors to the sum pinned here as well.
ARG VT=1.0.2
ARG VT_SIGNER=RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV
ARG VT_SMALL_SHA256=db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a
RUN set -e; mkdir -p /dl /src; cd /dl; base="https://release.files.ghostty.org/libghostty-vt/$VT"; \
    for f in SHA256SUMS SHA256SUMS.minisig libghostty-vt-$VT.tar.gz libghostty-vt-$VT-deps.tar.gz \
             ghostty-vt-$VT.wasm ghostty-vt-$VT-small.wasm; do curl -fsSLO "$base/$f"; done; \
    minisign -V -P "$VT_SIGNER" -m SHA256SUMS; \
    grep -E "  (libghostty-vt-$VT(-deps)?\.tar\.gz|ghostty-vt-$VT(-small)?\.wasm)$" SHA256SUMS >sums; \
    test "$(wc -l <sums)" = 4; sha256sum -c sums; \
    echo "$VT_SMALL_SHA256  ghostty-vt-$VT-small.wasm" | sha256sum -c -; \
    tar -xzf libghostty-vt-$VT.tar.gz -C /src && tar -xzf libghostty-vt-$VT-deps.tar.gz -C /src; \
    cp /src/libghostty-vt-$VT/LICENSE /dl/LICENSE

# The module is redistributed, so the notices of the code linked into it go
# with it. They are the files of the signed tarballs: upstream's list of
# linked projects names each package directory, and the build stops when the
# list names a linked project this does not know.
RUN set -e; src="/src/libghostty-vt-$VT"; deps="/src/libghostty-vt-$VT-deps"; out=/dl/licenses; \
    list="$src/deps/libghostty-vt-third-party.json"; \
    linked="$(python3 -c 'import json,sys; print(" ".join(sorted(p["name"] for p in json.load(open(sys.argv[1]))["third_party"] if p["use"]=="linked")))' "$list")"; \
    test "$linked" = "highway simdutf translate_c uucode wuffs" || { echo "linked into libghostty-vt: $linked" >&2; exit 1; }; \
    dir() { python3 -c 'import json,sys; print(next(p["hash"] for p in json.load(open(sys.argv[1]))["third_party"] if p["name"]==sys.argv[2]))' "$list" "$1"; }; \
    mkdir -p "$out/highway" "$out/simdutf" "$out/translate_c" "$out/uucode" "$out/wuffs"; \
    cp "$list" "$out/"; \
    cp "$deps/$(dir highway)/LICENSE" "$deps/$(dir highway)/LICENSE-BSD3" "$out/highway/"; \
    cp "$src/pkg/simdutf/vendor/LICENSE-APACHE" "$src/pkg/simdutf/vendor/LICENSE-MIT" "$out/simdutf/"; \
    cp "$deps/$(dir translate_c)/LICENSE" "$out/translate_c/"; \
    cp "$deps/$(dir uucode)/LICENSE.md" "$out/uucode/LICENSE"; \
    cp "$deps/$(dir wuffs)/LICENSE" "$deps/$(dir wuffs)/LICENSE-APACHE" "$deps/$(dir wuffs)/LICENSE-MIT" "$out/wuffs/"; \
    # uucode's package names the Unicode licence for the data it carries and \
    # does not hold its text; the same tarball's aro package does. \
    cp "$deps/$(dir aro)/LICENSE-UNICODE" "$out/uucode/LICENSE-UNICODE"; \
    grep -q "UNICODE LICENSE V3" "$out/uucode/LICENSE-UNICODE"; \
    find "$out" -type f | sort

# uucode's package also names the licence of the UTF-8 decoder it carries,
# and neither signed tarball holds that text. It comes from uucode's own
# repository, at the commit the signed list gives for the package, and is
# held to the sum recorded here.
ARG UUCODE_COMMIT=1fb73433bba5d93366c57f23ff2e9d7939746500
ARG UUCODE_UTF8_LICENSE_SHA256=de219cece932aad5a817bf763393d8d149d378a15d2ad5320e3331eac07626dd
RUN set -e; list="/src/libghostty-vt-$VT/deps/libghostty-vt-third-party.json"; out=/dl/licenses/uucode; \
    commit="$(python3 -c 'import json,sys; print(next(p["commit"] for p in json.load(open(sys.argv[1]))["third_party"] if p["name"]=="uucode"))' "$list")"; \
    test "$commit" = "$UUCODE_COMMIT" || { echo "the release pins uucode at $commit" >&2; exit 1; }; \
    grep -q "licenses/LICENSE_Bjoern_Hoehrmann" "$out/LICENSE"; \
    curl -fsSL -o "$out/LICENSE-UTF8-DECODER" "https://raw.githubusercontent.com/jacobsandlund/uucode/$UUCODE_COMMIT/licenses/LICENSE_Bjoern_Hoehrmann"; \
    sha256sum "$out/LICENSE-UTF8-DECODER"; \
    echo "$UUCODE_UTF8_LICENSE_SHA256  $out/LICENSE-UTF8-DECODER" | sha256sum -c -

# What `scripts/vt-corpus.sh wasm` copies out: the module, its licence, and
# the licences of what is linked into it.
FROM scratch AS wasm
ARG VT=1.0.2
COPY --from=fetch /dl/ghostty-vt-$VT-small.wasm /dl/LICENSE /
COPY --from=fetch /dl/licenses /licenses

# Where the corpus is recorded. The user, home and host name (the script's
# --hostname) are fixed, so a recording names nothing of the machine.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS record
RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends vim htop less >/dev/null && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --uid 10001 --create-home --home-dir /home/user user && \
    install -d -o user -g user /src
ENV GOTOOLCHAIN=local \
    GOFLAGS=-mod=readonly \
    GOCACHE=/home/user/.cache/go-build
USER user
WORKDIR /src
COPY --chown=user:user go.mod go.sum ./
RUN go mod download github.com/tetratelabs/wazero golang.org/x/sys
COPY --chown=user:user internal/vtfidelity ./internal/vtfidelity
# The package under test, and what it imports.
COPY --chown=user:user internal/engine/pty ./internal/engine/pty
COPY --chown=user:user internal/engine/resources/screen ./internal/engine/resources/screen
COPY --chown=user:user internal/engine/resources/internal ./internal/engine/resources/internal
# The recorder copies these into a new working directory for each session.
RUN mkdir -p /home/user/sessions /home/user/.config/htop /home/user/out && \
    cp internal/vtfidelity/sessions/*.sh internal/vtfidelity/sessions/sample.c /home/user/sessions/ && \
    chmod +x /home/user/sessions/*.sh && \
    cp internal/vtfidelity/sessions/htoprc /home/user/.config/htop/htoprc
ENV GOPROXY=off

# Where the benchmark runs. wasm2go translates no SIMD, and upstream
# publishes no module without it, so that one is built here from the signed
# source, by the Zig release upstream's build names, with no network.
FROM fetch AS bench
ARG ZIG=0.17.1
ARG ZIG_SIGNER=RWSGOq2NVecA2UPNdBUZykf1CCb147pkmdtYxgb3Ti+JO/wCYvhbAb/U
ARG ZIG_SHA256_X86_64=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a
ARG ZIG_SHA256_AARCH64=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795
RUN set -e; arch="$(uname -m)"; \
    case "$arch" in x86_64) sum="$ZIG_SHA256_X86_64" ;; aarch64) sum="$ZIG_SHA256_AARCH64" ;; *) echo "no Zig pinned for $arch" >&2; exit 1 ;; esac; \
    cd /tmp; f="zig-$arch-linux-$ZIG.tar.xz"; \
    curl -fsSLO "https://ziglang.org/download/$ZIG/$f"; curl -fsSLO "https://ziglang.org/download/$ZIG/$f.minisig"; \
    minisign -V -P "$ZIG_SIGNER" -m "$f"; \
    echo "$sum  $f" | sha256sum -c -; \
    mkdir /opt/zig && tar -xJf "$f" -C /opt/zig --strip-components=1 && rm "$f" "$f.minisig"
ARG VT=1.0.2
RUN --network=none set -e; cd "/src/libghostty-vt-$VT"; \
    ZIG_GLOBAL_CACHE_DIR=/tmp/zig-cache /opt/zig/zig build --system "/src/libghostty-vt-$VT-deps" \
      -Dtarget=wasm32-freestanding -Dcpu=generic -Doptimize=ReleaseSmall --prefix /tmp/generic; \
    cp /tmp/generic/bin/ghostty-vt.wasm "/dl/ghostty-vt-$VT-small-nosimd.wasm"; \
    rm -rf /tmp/zig-cache /tmp/generic .zig-cache; ls -l /dl

# wasm2go is a tool of this image alone: no module of the repository
# requires it. Held to the checksum the Go checksum database gives its tag.
ARG WASM2GO=v0.4.25
ARG WASM2GO_SUM=h1:F1fxrXGKTXoAE/GYK2TOP8V6wF/NQZKALaSjkd11RUI=
RUN set -e; mkdir /tmp/w && cd /tmp/w; \
    got="$(go mod download -json "github.com/ncruces/wasm2go@$WASM2GO" | sed -n 's/^\t"Sum": "\(.*\)",$/\1/p')"; \
    test "$got" = "$WASM2GO_SUM" || { echo "wasm2go $WASM2GO is $got, not $WASM2GO_SUM" >&2; exit 1; }; \
    GOBIN=/usr/local/bin go install "github.com/ncruces/wasm2go@$WASM2GO"; \
    go clean -cache -modcache; rm -rf /tmp/w; wasm2go -version

ENV GOTOOLCHAIN=local \
    GOFLAGS=-mod=readonly
WORKDIR /src/lem
COPY go.mod go.sum ./
RUN go mod download github.com/tetratelabs/wazero golang.org/x/sys
COPY internal/vtfidelity ./internal/vtfidelity
COPY internal/engine/pty ./internal/engine/pty
COPY internal/engine/resources/screen ./internal/engine/resources/screen
COPY internal/engine/resources/internal ./internal/engine/resources/internal
RUN --network=none wasm2go -unsafe -nanbox -pkg vtfidelity -tags vtw2g \
      -o internal/vtfidelity/w2g_generated_test.go "/dl/ghostty-vt-$VT-small-nosimd.wasm" && \
    ls -l internal/vtfidelity/w2g_generated_test.go
ENV GOPROXY=off \
    LEM_VT_BENCH=1 \
    LEM_VT_WASM_FAST=/dl/ghostty-vt-$VT.wasm \
    LEM_VT_WASM_NOSIMD=/dl/ghostty-vt-$VT-small-nosimd.wasm
