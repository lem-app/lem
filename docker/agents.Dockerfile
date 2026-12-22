# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The Go module with the coding agents Lem has adapters for, for scripts/agents-test.sh: the
# programs themselves, pinned by version and sha512 in docker/agents/pnpm-lock.yaml. Nothing
# of them is shipped.

FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS agents-deps
RUN npm install -g --silent pnpm@10.34.9
WORKDIR /opt/agents
COPY docker/agents/package.json docker/agents/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --silent

# docker/go.Dockerfile's image.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f
RUN useradd --uid 10001 --create-home --home-dir /home/lem lem \
 && install -d -o lem -g lem /src
COPY --from=agents-deps /opt/agents /opt/agents
# The program itself, as OpenCode's installers put it on a PATH: pnpm's own link is a shell script.
RUN ln -s /opt/agents/node_modules/@opencode/cli/bin/opencode.exe /usr/local/bin/opencode
ENV GOTOOLCHAIN=local \
    GOFLAGS=-mod=readonly \
    GOCACHE=/home/lem/.cache/go-build \
    LEM_REQUIRE_AGENTS=1 \
    PATH=/usr/local/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
USER lem
WORKDIR /src
RUN mkdir -p /home/lem/.cache/go-build
COPY --chown=lem:lem go.mod go.sum ./
RUN go mod download && go mod verify
COPY --chown=lem:lem cmd ./cmd
COPY --chown=lem:lem internal ./internal
ENV GOPROXY=off
