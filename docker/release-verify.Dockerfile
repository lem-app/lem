# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The publication gate (ADR-0005 §5.4): verifies a signed release directory
# with the production key set this commit pins, before scripts/release-
# publish.sh uploads anything, and exports the list of files to upload. A
# failing verification fails the build, and the publish stops.
#
# Build context (made by release-publish.sh): src/ (`git archive` of the
# commit) and release/ (the signed release directory). No image is kept.

FROM golang:1.25-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437 AS verify
ENV GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /src
COPY src/go.mod src/go.sum ./
RUN go mod download && go mod verify
COPY src/ ./
# Never tagged: -pinned is the production key set, and a test-key build
# refuses -pinned.
RUN go build -trimpath -o /usr/local/bin/lem-release ./internal/release/cmd/lem-release
COPY release/ /release/
RUN --network=none mkdir /out && lem-release verify -pinned -list /release >/out/publish.list

FROM scratch
COPY --from=verify /out/ /
