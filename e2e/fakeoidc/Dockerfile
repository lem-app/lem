# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The fake OpenID Provider for the end-to-end harness (tests only): the
# in-process provider of internal/cp/oidctest, as a static binary. See
# README.md beside this file. Not yet part of e2e/compose.yaml.
#
# Build context: the repository root, narrowed by Dockerfile.dockerignore.
#   docker build -f e2e/fakeoidc/Dockerfile -t lem-e2e-fakeoidc:local .

# golang:1.25-bookworm, the same digest as docker/go.Dockerfile.
FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
ENV GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY internal ./internal
RUN go build -trimpath -o /out/fakeoidc ./internal/cp/oidctest/fakeoidc

FROM scratch
COPY --from=build /out/fakeoidc /fakeoidc
USER 10001:10001
EXPOSE 8090
ENTRYPOINT ["/fakeoidc"]
