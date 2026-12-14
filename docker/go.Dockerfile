# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The tests run from the finished image with no internet route; GOPROXY=off
# makes any module fetch then fail loudly.

# Node's binary alone: it needs only glibc and libstdc++, both in the Go
# image, which is bookworm too.
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS node

# With GOTOOLCHAIN=local, go.mod's go line must not name a newer Go than
# this. go-deps depends on no source file: CI pulls it prebuilt.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go-deps

COPY --from=node /usr/local/bin/node /usr/local/bin/node

# The tests run as an unprivileged user: root writes through any file mode
# and connects to any socket, so the permission tests skip under root.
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

USER lem
WORKDIR /src

# So the volume scripts/go-test.sh mounts here starts owned by the test user.
RUN mkdir -p /home/lem/.cache/go-build

COPY --chown=lem:lem go.mod go.sum ./
RUN go mod download && go mod verify

FROM go-deps
COPY --chown=lem:lem cmd ./cmd
COPY --chown=lem:lem internal ./internal
# Files outside the module that tests read.
COPY --chown=lem:lem protocol ./protocol
COPY --chown=lem:lem docs/protocol ./docs/protocol
COPY --chown=lem:lem install.sh ./install.sh
COPY --chown=lem:lem scripts/release/package.sh ./scripts/release/package.sh
COPY --chown=lem:lem deploy/bin/lem-render ./deploy/bin/lem-render
COPY --chown=lem:lem deploy/turn/coturn-entrypoint.sh ./deploy/turn/coturn-entrypoint.sh
COPY --chown=lem:lem lem-release.pub README.md ./

# No compiled output in the image: a build layer behind every source change
# would be rebuilt from cold and loaded into the daemon each time.

ENV GOPROXY=off

CMD ["sh", "-c", "go build ./... && go vet ./... && node --test \"internal/control/web/test/*.test.mjs\" && go test -race -count=1 ./internal/protocol/... ./internal/cp/... ./internal/engine/resources/... && go test -count=1 ./..."]
