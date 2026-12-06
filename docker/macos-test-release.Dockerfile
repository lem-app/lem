# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The macOS job's TEST releases (ADR-0008 P1.9), built by the real pipeline
# (scripts/release/package.sh) in the release builder's pinned Go image: a
# lem_testkeys build, whose lem and install.sh pin TEST key A only, with
# the darwin/arm64 tarball listed (LEM_TEST_DARWIN=1, refused for a release
# build), signed by test key A. Exported with --output type=local; no image
# is kept. Nothing here is a production key or a real release.
#
#   docker buildx build --builder lem --label org.lem.harness=macos-release \
#     --output type=local,dest=DIR --file docker/macos-test-release.Dockerfile .
#
# Build context: the repository root, narrowed by the .dockerignore beside
# this file. The network is used only by apt, go mod download and the
# download of v0.1.3's source.

# golang:1.27-bookworm, the digest docker/release.Dockerfile pins.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS releases
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && : >/etc/lem-release-builder
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0
WORKDIR /src
# v0.1.3's published source tarball (vendor/ included), pinned by its
# SHA-256, as docker/installer-test.Dockerfile fetches it: the release
# legacy-0.0.3 for e2e/macos/legacy-test.sh. Delete after v0.2.
ARG LEGACY_SRC_URL=https://github.com/lem-app/lem/releases/download/v0.1.3/lem-0.1.3-src.tar.gz
ARG LEGACY_SRC_SHA256=4dec3b870b02397af8eaef2ea2a5414ddcce91a811736f53f897b37b8056303c
RUN curl -fsSL --proto '=https' -o /legacy-src.tar.gz "$LEGACY_SRC_URL" \
 && echo "$LEGACY_SRC_SHA256  /legacy-src.tar.gz" | sha256sum -c - >/dev/null
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
RUN go mod vendor
ENV GOPROXY=off GOFLAGS=-mod=vendor
RUN --network=none bash e2e/macos/make-releases.sh /src /out /legacy-src.tar.gz

FROM scratch
COPY --from=releases /out/ /
