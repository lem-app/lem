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
# this file. The network is used only by apt and go mod download.

# golang:1.25-bookworm, the digest docker/release.Dockerfile pins.
FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437 AS releases
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && : >/etc/lem-release-builder
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY . ./
RUN go mod vendor
ENV GOPROXY=off GOFLAGS=-mod=vendor
RUN --network=none bash e2e/macos/make-releases.sh /src /out

FROM scratch
COPY --from=releases /out/ /
