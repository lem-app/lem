# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Build-and-test image for the Go module at the repository root (the engine
# and control plane forked from BitBang). Used by scripts/go-test.sh, locally
# and in CI.
#
# Build context: the repository root. docker/go.Dockerfile.dockerignore keeps
# the context to the Go module only.
#
# The network is needed only while this image is built, to download modules.
# The tests then run from the finished image with no internet route
# (scripts/go-test.sh), and GOPROXY=off makes any attempt to fetch a module
# at that point fail loudly instead of reaching out.

# Node, only for its binary: the browser module internal/control/web/
# lem-protocol.js is tested with Node's built-in test runner against the same
# vector files as the Go code, and internal/protocol's TestGoAndJSAgree runs
# it. node:26-bookworm-slim (an LTS line), pinned by its multi-arch index
# digest; the binary needs only glibc and libstdc++, both in the Go image,
# which is bookworm too. No npm packages are installed.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS node

# golang:1.27-bookworm (Go 1.27.4), pinned by digest. With GOTOOLCHAIN=local,
# go.mod's go line must not name a newer Go than this. go-deps is everything
# that depends on no source file: CI pulls it prebuilt (scripts/lib/build.sh).
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go-deps

COPY --from=node /usr/local/bin/node /usr/local/bin/node

# tmux, so the tmux-backed share tests run instead of skipping (they need
# tmux >= 3.2; bookworm has 3.3a). The tests run as an unprivileged user:
# root writes through any file mode and connects to any socket, so the
# permission tests skip under root.
#
# With TMUX=<release> (scripts/go-test.sh with LEM_GO_TEST_TMUX, the Go
# workflow's newest-tmux and 3.2a jobs) tmux is built instead from that
# release's tarball, checked against the sha256 below: 3.8a, the newest
# supported, so the view guard's copy-mode rewraps run against a tmux whose
# read-only clients may use copy mode (3.7 and later; bookworm's 3.3a has
# none); 3.2a, the oldest (Ubuntu 22.04's).
ARG TMUX=
RUN set -e; apt-get update -qq; \
    if [ -z "$TMUX" ]; then \
      apt-get install -y -qq --no-install-recommends tmux >/dev/null; \
    else \
      case "$TMUX" in \
        3.2a) sum=551553a4f82beaa8dadc9256800bcc284d7c000081e47aa6ecbb6ff36eacd05f ;; \
        3.7a) sum=8ee44ce951182845fd57ad12dd6f27fb677b1afb900e2e84df4798112ed0dbf0 ;; \
        3.8) sum=e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e ;; \
        3.8a) sum=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9 ;; \
        *) echo "no checksum for tmux $TMUX" >&2; exit 1 ;; \
      esac; \
      apt-get install -y -qq --no-install-recommends libevent-dev libncurses-dev bison pkg-config >/dev/null; \
      curl -fsSL -o /tmp/tmux.tar.gz "https://github.com/tmux/tmux/releases/download/$TMUX/tmux-$TMUX.tar.gz"; \
      echo "$sum  /tmp/tmux.tar.gz" | sha256sum -c - >/dev/null; \
      mkdir /tmp/tmux && tar -xzf /tmp/tmux.tar.gz -C /tmp/tmux --strip-components=1; \
      (cd /tmp/tmux && ./configure --prefix=/usr/local >/dev/null && make -j"$(nproc)" >/dev/null && make install >/dev/null); \
      rm -rf /tmp/tmux /tmp/tmux.tar.gz; \
      test "$(tmux -V)" = "tmux $TMUX"; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    useradd --uid 10001 --create-home --home-dir /home/lem lem; \
    install -d -o lem -g lem /src

# Never download a different toolchain because of a go.mod `toolchain` line.
# LEM_REQUIRE_NODE turns TestGoAndJSAgree's skip-without-node into a failure.
ENV GOTOOLCHAIN=local \
    GOFLAGS=-mod=readonly \
    GOCACHE=/home/lem/.cache/go-build \
    LEM_REQUIRE_NODE=1

# Everything from here, the module cache and build cache included, belongs
# to the test user ($GOPATH, /go, is world-writable in the golang image).
USER lem
WORKDIR /src

# The build cache's directory, owned by the test user, so the volume
# scripts/go-test.sh mounts on it starts with that owner when it is new.
RUN mkdir -p /home/lem/.cache/go-build

# Module download first, as its own cacheable layer. `go mod verify` checks
# the downloaded modules against go.sum.
COPY --chown=lem:lem go.mod go.sum ./
RUN go mod download && go mod verify

FROM go-deps
COPY --chown=lem:lem cmd ./cmd
COPY --chown=lem:lem internal ./internal
# The shared protocol test vectors, read by the Go and the JavaScript tests.
COPY --chown=lem:lem protocol ./protocol
# The wire catalogue, which a test checks against the contract.
COPY --chown=lem:lem docs/protocol ./docs/protocol
# install.sh, whose pinned key a test compares with the binary's
# (internal/release, TestInstallScriptPinsTheProductionKey).
COPY --chown=lem:lem install.sh ./install.sh
# package.sh, whose DARWIN_IN_RELEASE switch a test ties to the compiled
# DarwinReleased (internal/release/cmd/lem-release, with install.sh;
# TestDarwinGateOwnersAgree).
COPY --chown=lem:lem scripts/release/package.sh ./scripts/release/package.sh
# lem-render, whose two plans blocks (LEM_PLANS free and unlimited) a test
# ties to lem-control's figures (internal/cp/entitlements, TestBundlePlans).
COPY --chown=lem:lem deploy/bin/lem-render ./deploy/bin/lem-render
# coturn's entrypoint, whose total-quota guard a test runs (internal/cp/turn,
# TestEntrypointTotalQuota).
COPY --chown=lem:lem deploy/turn/coturn-entrypoint.sh ./deploy/turn/coturn-entrypoint.sh
# lem-release.pub, the release key's public file, which the binary must pin
# alone, and README.md, which must show the same key (internal/release,
# TestProductionBuildPinsNoTestKey).
COPY --chown=lem:lem lem-release.pub README.md ./

# No compiled output in the image: a build here would put a layer of the
# build cache behind every source change, rebuilt from cold and loaded into
# the daemon each time. The tests build in the container, into the build
# cache scripts/go-test.sh mounts on $GOCACHE.

# From here on, nothing may come from the network.
ENV GOPROXY=off

CMD ["sh", "-c", "go build ./... && go vet ./... && node --test \"internal/control/web/test/*.test.mjs\" && go test -race -count=1 ./internal/protocol/... ./internal/cp/... ./internal/engine/resources/... && go test -count=1 ./..."]
