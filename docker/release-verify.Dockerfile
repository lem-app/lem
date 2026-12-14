# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The publication gate: a failing verification fails the build, and
# scripts/release-publish.sh uploads nothing.

FROM golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS verify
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
