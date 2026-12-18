# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# A THROWAWAY key generated in the container: never the production key,
# never a real release, no network when it runs.

# The digest docker/release.Dockerfile pins, so the test builds with the
# release builder's toolchain, git and GNU tar.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends minisign jq >/dev/null \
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
