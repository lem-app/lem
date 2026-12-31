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
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS go-deps

COPY --from=node /usr/local/bin/node /usr/local/bin/node

# The tests run as an unprivileged user: root writes through any file mode
# and connects to any socket, so the permission tests skip under root.
RUN set -e; \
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
COPY --chown=lem:lem scripts/verify-served.sh ./scripts/verify-served.sh
COPY --chown=lem:lem deploy/bin/lem-render ./deploy/bin/lem-render
COPY --chown=lem:lem deploy/turn/coturn-entrypoint.sh ./deploy/turn/coturn-entrypoint.sh
COPY --chown=lem:lem deploy/coturn/turnserver.conf ./deploy/coturn/turnserver.conf
COPY --chown=lem:lem web/dashboard/src/runtime/connection.ts ./web/dashboard/src/runtime/connection.ts
COPY --chown=lem:lem lem-release.pub README.md ./

# No compiled output in the image: a build layer behind every source change
# would be rebuilt from cold and loaded into the daemon each time.

ENV GOPROXY=off

CMD ["sh", "-c", "go build ./... && go vet ./... && node --test \"internal/control/web/test/*.test.mjs\" && go test -race -count=1 ./internal/protocol/... ./internal/cp/... ./internal/engine/resources/... && go test -count=1 ./..."]
