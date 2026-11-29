# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The release pipeline's tests (scripts/release-test.sh runs this image;
# the tests are scripts/test/release-test.sh): reproducibility (R-08),
# the ceremony's guards (R-09, R-11), the verification gate before
# publication with a THROWAWAY key generated in the container, and
# release-publish.sh against a fake `gh`. Never the production key, never
# a real release, no network when it runs.
#
# Build context: the repository root, narrowed by the .dockerignore beside
# this file. The network is used only while it builds (apt, go mod).

# golang:1.25-bookworm, the digest docker/release.Dockerfile pins, so the
# test builds with the release builder's toolchain, git and GNU tar.
FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends minisign >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home --home-dir /home/t t \
 && : >/etc/lem-release-builder && : >/etc/lem-release-test \
 && install -d -o 10001 -g 10001 /work
ENV GOTOOLCHAIN=local LEM_RELEASE_CONTAINER=1 LEM_RELEASE_TEST_CONTAINER=1
USER 10001:10001
WORKDIR /work/src
COPY --chown=10001:10001 go.mod go.sum ./
RUN go mod download && go mod verify
COPY --chown=10001:10001 . ./
RUN go mod vendor \
 && go build -mod=vendor -trimpath -o /work/lem-release ./internal/release/cmd/lem-release
ENV GOPROXY=off GOFLAGS=-mod=vendor PATH=/work:$PATH
CMD ["bash", "scripts/test/release-test.sh"]
