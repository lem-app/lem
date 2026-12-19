# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# TEST releases for the macOS jobs, pinning and signed by TEST key A only.
# Nothing here is a production key or a real release.

# The digest docker/release.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS releases
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && : >/etc/lem-release-builder
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0
WORKDIR /src
# For e2e/macos/legacy-test.sh. Delete after v0.2.
ARG LEGACY_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.3/lem-0.1.3-src.tar.gz
ARG LEGACY_SRC_SHA256=4dec3b870b02397af8eaef2ea2a5414ddcce91a811736f53f897b37b8056303c
RUN curl -fsSL --proto '=https' -o /legacy-src.tar.gz "$LEGACY_SRC_URL" \
 && echo "$LEGACY_SRC_SHA256  /legacy-src.tar.gz" | sha256sum -c - >/dev/null
ARG TMUX_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.11/lem-0.1.11-src.tar.gz
ARG TMUX_SRC_SHA256=fee917fd1bdb1fb5b8e3514f2f7aadb491ae345a884662bff417a0ed5a625e98
RUN curl -fsSL --proto '=https' -o /tmux-src.tar.gz "$TMUX_SRC_URL" \
 && echo "$TMUX_SRC_SHA256  /tmux-src.tar.gz" | sha256sum -c - >/dev/null
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
RUN go mod vendor
ENV GOPROXY=off GOFLAGS=-mod=vendor
RUN --network=none bash e2e/macos/make-releases.sh /src /out /legacy-src.tar.gz /tmux-src.tar.gz

FROM scratch
COPY --from=releases /out/ /
